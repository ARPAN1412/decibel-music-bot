import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Player, SearchPlatform, SearchResult, Track, UnresolvedTrack } from "lavalink-client";
import { env, PATHS } from "../config/env.js";
import { isValidHttpUrl } from "../utils/format.js";
import { logger } from "../utils/logger.js";
import { MetadataScraper } from "./MetadataScraper.js";
import { isNodeOverloaded, pickHealthyNode } from "./LavalinkManager.js";
import type { StreamProxyServer } from "./StreamProxyServer.js";
import type { DecibelClient, TrackRequesterData } from "../types/bot.js";

const execFileAsync = promisify(execFile);

export type InputClassification =
  | "youtube"
  | "native_lavalink"
  | "lavasrc_mirror"
  | "direct_media"
  | "exotic_url"
  | "search";

const DIRECT_MEDIA_EXT = /\.(mp3|flac|wav|ogg|opus|m4a|aac|webm|mp4|mov|m3u8|pls|m3u)(\?.*)?$/i;

export function classifyInput(rawQuery: string): InputClassification {
  const query = rawQuery.trim();
  if (!isValidHttpUrl(query)) return "search";

  let host = "";
  let pathname = "";
  try {
    const parsed = new URL(query);
    host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    pathname = parsed.pathname.toLowerCase();
  } catch {
    return "search";
  }

  // YouTube (videos, shorts, music, playlists, mixes, live)
  if (
    host === "youtube.com" ||
    host.endsWith(".youtube.com") ||
    host === "youtu.be" ||
    host === "youtube-nocookie.com"
  ) {
    return "youtube";
  }

  // Native Lavalink built-in sources
  if (
    host === "soundcloud.com" ||
    host.endsWith(".soundcloud.com") ||
    host === "on.soundcloud.com" ||
    host === "bandcamp.com" ||
    host.endsWith(".bandcamp.com") ||
    host === "vimeo.com" ||
    host.endsWith(".vimeo.com") ||
    host === "twitch.tv" ||
    host.endsWith(".twitch.tv") ||
    host === "nicovideo.jp" ||
    host.endsWith(".nicovideo.jp")
  ) {
    return "native_lavalink";
  }

  // LavaSrc + Tier 2 Zero-Key Mirror platforms
  if (
    host === "open.spotify.com" ||
    host === "spotify.link" ||
    host === "music.apple.com" ||
    host === "deezer.com" ||
    host.endsWith(".deezer.com") ||
    host === "deezer.page.link" ||
    host === "tidal.com" ||
    host.endsWith(".tidal.com") ||
    host === "qobuz.com" ||
    host.endsWith(".qobuz.com") ||
    host === "jiosaavn.com" ||
    host.endsWith(".jiosaavn.com") ||
    host === "music.yandex.ru" ||
    host === "music.yandex.com" ||
    host === "shazam.com"
  ) {
    return "lavasrc_mirror";
  }

  // Direct audio/video files, Discord CDN attachments, or known radio streams
  if (
    DIRECT_MEDIA_EXT.test(pathname) ||
    host === "cdn.discordapp.com" ||
    host === "media.discordapp.net" ||
    host.includes("somafm.com") ||
    host.includes("nightride.fm") ||
    host.includes("icecast") ||
    host.includes("shoutcast")
  ) {
    return "direct_media";
  }

  // Everything else on the internet -> Tier 3 yt-dlp + FFmpeg loopback bridge (1,700+ sites!)
  return "exotic_url";
}

export interface UniversalResolveResult {
  loadType: "track" | "playlist" | "search" | "empty" | "error";
  tierUsed: 1 | 2 | 3;
  playlistName?: string;
  playlistUrl?: string;
  tracks: (Track | UnresolvedTrack)[];
  errorMessage?: string;
}

interface YtDlpJson {
  title?: string;
  uploader?: string;
  channel?: string;
  artist?: string;
  creator?: string;
  duration?: number;
  thumbnail?: string;
  webpage_url?: string;
  url?: string;
  extractor?: string;
  extractor_key?: string;
  is_live?: boolean;
  http_headers?: Record<string, string>;
  entries?: YtDlpJson[];
  _type?: string;
}

export class UniversalResolver {
  private readonly scraper = new MetadataScraper();

  constructor(private readonly streamProxy: StreamProxyServer) {}

  async resolve(
    player: Player,
    rawQuery: string,
    requester: TrackRequesterData,
    preferredSource?: SearchPlatform
  ): Promise<UniversalResolveResult> {
    const query = rawQuery.trim();
    if (!query) {
      return { loadType: "empty", tierUsed: 1, tracks: [] };
    }

    const kind = classifyInput(query);
    logger.debug("UniversalResolver", `Resolving [${kind}]: ${query}`);

    // Plain text search -> Tier 1 Lavalink search
    if (kind === "search") {
      return await this.resolveViaLavalink(player, query, requester, preferredSource || "ytmsearch");
    }

    // Exotic URLs (TikTok, IG, X, Reddit, Bilibili, Mixcloud, etc.)
    if (kind === "exotic_url") {
      // On cloud/Wispbyte multi-node Lavalink, remote nodes natively support TikTok/Reddit/Bilibili/Mixcloud/GDrive/etc.!
      if (!env.hasLocalStreamBinaries) {
        return await this.resolveViaLavalink(player, query, requester);
      }
      const ytdlpRes = await this.resolveViaYtDlp(player, query, requester);
      if (ytdlpRes.tracks.length > 0) return ytdlpRes;
      // Fallback: try raw Lavalink HTTP in case it's an extensionless direct icecast radio URL
      const httpRes = await this.resolveViaLavalink(player, query, requester);
      if (httpRes.tracks.length > 0) return httpRes;
      return ytdlpRes;
    }

    // LavaSrc platforms (Spotify, Apple Music, Deezer, Tidal, etc.)
    if (kind === "lavasrc_mirror") {
      const tier1 = await this.resolveViaLavalink(player, query, requester);
      if (tier1.tracks.length > 0) return tier1;

      logger.info("UniversalResolver", `Tier 1 LavaSrc empty for ${query}; trying Tier 2 Zero-Key Mirror`);
      const tier2 = await this.resolveViaZeroKeyMirror(player, query, requester);
      if (tier2.tracks.length > 0) return tier2;

      if (!env.hasLocalStreamBinaries) return tier2;
      return await this.resolveViaYtDlp(player, query, requester);
    }

    // YouTube, Native Lavalink (SoundCloud/Bandcamp/Twitch/Vimeo), and Direct Media -> Tier 1 first
    const tier1 = await this.resolveViaLavalink(player, query, requester);
    if (tier1.tracks.length > 0) return tier1;

    if (!env.hasLocalStreamBinaries) return tier1;

    // Automatic Tier 3 failover if YouTube or Native Lavalink fails on a specific link (local mode)!
    logger.warn("UniversalResolver", `Tier 1 failed for [${kind}] ${query}; failing over to Tier 3 yt-dlp`);
    return await this.resolveViaYtDlp(player, query, requester);
  }

  private async resolveViaLavalink(
    player: Player,
    query: string,
    requester: TrackRequesterData,
    source?: SearchPlatform
  ): Promise<UniversalResolveResult> {
    try {
      const res = (await player.search(
        source ? { query, source } : { query },
        requester,
        false
      )) as SearchResult;

      if (!res || res.loadType === "empty" || res.loadType === "error" || !res.tracks?.length) {
        return {
          loadType: res?.loadType === "error" ? "error" : "empty",
          tierUsed: 1,
          tracks: [],
          errorMessage: res?.exception?.message,
        };
      }

      return {
        loadType:
          res.loadType === "playlist"
            ? "playlist"
            : res.loadType === "search"
              ? "search"
              : "track",
        tierUsed: 1,
        playlistName: res.playlist?.name,
        playlistUrl: res.playlist?.uri || (isValidHttpUrl(query) ? query : undefined),
        tracks: res.tracks,
      };
    } catch (err) {
      logger.debug("UniversalResolver", `Lavalink search error for ${query}`, err);
      return {
        loadType: "error",
        tierUsed: 1,
        tracks: [],
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async resolveViaZeroKeyMirror(
    player: Player,
    url: string,
    requester: TrackRequesterData
  ): Promise<UniversalResolveResult> {
    const scraped = await this.scraper.resolve(url);
    if (!scraped || scraped.tracks.length === 0) {
      return { loadType: "empty", tierUsed: 2, tracks: [] };
    }

    const tracks: (Track | UnresolvedTrack)[] = [];

    for (let i = 0; i < scraped.tracks.length; i++) {
      const item = scraped.tracks[i];
      // Resolve the first track immediately so playback starts reliably with a real encoded Track
      if (i === 0) {
        const resolvedFirst = await this.searchMirrorTrack(player, item.title, item.author, requester, {
          originalUri: item.uri,
          displaySource: item.sourceName,
          artworkUrl: item.artworkUrl ?? null,
          durationMs: item.durationMs,
        });
        if (resolvedFirst) {
          tracks.push(resolvedFirst);
        }
        continue;
      }

      // Queue remaining playlist tracks lazily via safe YouTube Music / YouTube search (NOT spotify URI!)
      tracks.push(
        this.createLazySearchTrack(player, {
          title: item.title,
          author: item.author,
          durationMs: item.durationMs ?? 0,
          artworkUrl: item.artworkUrl ?? null,
          originalUri: item.uri,
          displaySource: item.sourceName,
          isrc: item.isrc ?? null,
          requester,
        })
      );
    }

    if (tracks.length === 0) {
      return {
        loadType: "empty",
        tierUsed: 2,
        tracks: [],
        errorMessage: "Could not find a playable mirror match for this track.",
      };
    }

    return {
      loadType: scraped.type === "playlist" ? "playlist" : "track",
      tierUsed: 2,
      playlistName: scraped.playlistName,
      playlistUrl: scraped.playlistUrl || url,
      tracks,
    };
  }

  /**
   * Searches YouTube Music (with YouTube fallback) for a mirrored track and preserves original platform metadata.
   */
  async searchMirrorTrack(
    player: Player,
    title: string,
    author: string,
    requester: TrackRequesterData,
    meta: { originalUri?: string; displaySource?: string; artworkUrl?: string | null; durationMs?: number }
  ): Promise<Track | null> {
    const cleanAuthor = author && author.toLowerCase() !== "spotify" && author.toLowerCase() !== "applemusic" ? author : "";
    const searchQuery = cleanAuthor ? `${title} ${cleanAuthor}`.trim() : title.trim();

    for (const source of ["ytmsearch", "ytsearch"] as SearchPlatform[]) {
      try {
        const res = (await player.search({ query: searchQuery, source }, requester, false)) as SearchResult;
        const match = res?.tracks?.[0];
        if (match && match.encoded) {
          match.info.title = title || match.info.title;
          if (cleanAuthor) match.info.author = cleanAuthor;
          if (meta.artworkUrl) match.info.artworkUrl = meta.artworkUrl;
          match.userData = {
            ...(match.userData || {}),
            ...(meta.originalUri ? { originalUri: meta.originalUri } : {}),
            ...(meta.displaySource ? { displaySource: meta.displaySource } : {}),
          };
          return match;
        }
      } catch (err) {
        logger.debug("UniversalResolver", `Mirror search failed on ${source} for "${searchQuery}"`, err);
      }
    }
    return null;
  }

  /**
   * Creates a lavalink-client UnresolvedTrack whose `uri` and `sourceName` will NEVER trigger
   * disabled-source validation errors (e.g., spotify/applemusic/deezer/tiktok without plugin keys).
   */
  createLazySearchTrack(
    player: Player,
    opts: {
      title: string;
      author: string;
      durationMs?: number;
      artworkUrl?: string | null;
      originalUri?: string;
      displaySource?: string;
      isrc?: string | null;
      requester: TrackRequesterData;
      useYtDlpForOriginalUri?: boolean;
    }
  ): UnresolvedTrack {
    const utils = player.LavalinkManager.utils;
    // Omit uri and set sourceName to youtube so lavalink-client searches ytmsearch/youtube cleanly!
    const unresolved = utils.buildUnresolvedTrack(
      {
        title: opts.title,
        author: opts.author,
        duration: opts.durationMs ?? 0,
        artworkUrl: opts.artworkUrl ?? null,
        isrc: opts.isrc ?? null,
        sourceName: "youtube",
      },
      opts.requester
    );
    unresolved.userData = {
      ...(unresolved.userData || {}),
      ...(opts.originalUri ? { originalUri: opts.originalUri } : {}),
      ...(opts.displaySource ? { displaySource: opts.displaySource } : {}),
    };

    const originalResolve = unresolved.resolve.bind(unresolved);
    unresolved.resolve = async (p: Player) => {
      // If this lazy track came from an exotic URL (e.g. TikTok/Bilibili playlist or saved exotic URL), resolve via yt-dlp first
      if (opts.useYtDlpForOriginalUri && opts.originalUri) {
        const ytRes = await this.resolveViaYtDlp(p, opts.originalUri, opts.requester);
        const resolved = ytRes.tracks[0];
        if (resolved && "encoded" in resolved && resolved.encoded) {
          Object.assign(unresolved, resolved);
          return;
        }
      }

      const mirrored = await this.searchMirrorTrack(p, opts.title, opts.author, opts.requester, {
        originalUri: opts.originalUri,
        displaySource: opts.displaySource,
        artworkUrl: opts.artworkUrl,
        durationMs: opts.durationMs,
      });
      if (mirrored) {
        Object.assign(unresolved, mirrored);
        // Ensure lavalink-client recognizes this mutated object as a resolved Track
        const trackSym = Object.getOwnPropertySymbols(mirrored).find((s) => String(s).includes("Track"));
        const unresolvedSym = Object.getOwnPropertySymbols(unresolved).find((s) => String(s).includes("Unresolved"));
        if (unresolvedSym) {
          try {
            delete (unresolved as unknown as Record<symbol, unknown>)[unresolvedSym];
          } catch {
            // ignore non-configurable
          }
        }
        if (trackSym) {
          Object.defineProperty(unresolved, trackSym, { configurable: true, value: true });
        }
        return;
      }

      await originalResolve(p);
    };

    return unresolved;
  }

  async resolveViaYtDlp(
    player: Player,
    url: string,
    requester: TrackRequesterData
  ): Promise<UniversalResolveResult> {
    try {
      const { stdout } = await execFileAsync(
        PATHS.ytdlpExe,
        [
          "--dump-single-json",
          "--no-warnings",
          "--flat-playlist",
          "--playlist-end",
          "25",
          "--cache-dir",
          PATHS.cacheYtdlp,
          "--js-runtimes",
          "node",
          "-f",
          "bestaudio/best",
          url,
        ],
        {
          timeout: env.YTDLP_TIMEOUT_MS,
          maxBuffer: 12 * 1024 * 1024,
          windowsHide: true,
          env: {
            ...process.env,
            TEMP: PATHS.tmpDir,
            TMP: PATHS.tmpDir,
            XDG_CACHE_HOME: PATHS.cacheDir,
          },
        }
      );

      const meta = JSON.parse(stdout) as YtDlpJson;
      const tracks: Track[] = [];

      // Playlist returned by yt-dlp
      if (meta._type === "playlist" && Array.isArray(meta.entries) && meta.entries.length > 0) {
        const playlistTracks: (Track | UnresolvedTrack)[] = [];

        for (let i = 0; i < Math.min(25, meta.entries.length); i++) {
          const entry = meta.entries[i];
          const entryUrl = entry.webpage_url || entry.url;
          if (!entryUrl) continue;

          if (i === 0) {
            const firstSingle = await this.resolveViaYtDlp(player, entryUrl, requester);
            if (firstSingle.tracks[0]) {
              playlistTracks.push(firstSingle.tracks[0]);
              continue;
            }
          }

          playlistTracks.push(
            this.createLazySearchTrack(player, {
              title: entry.title || "Universal Track",
              author: entry.uploader || entry.channel || entry.artist || meta.uploader || "Unknown",
              durationMs: Math.round((entry.duration || 0) * 1000),
              artworkUrl: entry.thumbnail || meta.thumbnail || null,
              originalUri: entryUrl,
              displaySource: (entry.extractor_key || meta.extractor_key || "Universal Link").toLowerCase(),
              requester,
              useYtDlpForOriginalUri: true,
            })
          );
        }

        return {
          loadType: "playlist",
          tierUsed: 3,
          playlistName: meta.title || "Universal Playlist",
          playlistUrl: meta.webpage_url || url,
          tracks: playlistTracks,
        };
      }

      // Single media item -> register on local loopback FFmpeg StreamProxy -> load into Lavalink!
      const title = meta.title || "Universal Media";
      const author = meta.artist || meta.creator || meta.uploader || meta.channel || meta.extractor_key || "Unknown";
      const durationMs = meta.is_live ? 0 : Math.round((meta.duration || 0) * 1000);
      const artworkUrl = meta.thumbnail || null;
      const sourceName = (meta.extractor_key || meta.extractor || "yt-dlp").toLowerCase();
      const originalUrl = meta.webpage_url || url;

      const proxyUrl = this.streamProxy.register({
        mediaUrl: meta.url && /^https?:\/\//i.test(meta.url) ? meta.url : undefined,
        originalUrl,
        preferYtDlpPipe: true,
        httpHeaders: meta.http_headers,
        title,
        author,
        durationMs,
        artworkUrl,
        sourceName,
        isLive: Boolean(meta.is_live),
      });

      const loaded = (await player.search({ query: proxyUrl }, requester, false)) as SearchResult;
      if (!loaded || !loaded.tracks?.length) {
        return {
          loadType: "error",
          tierUsed: 3,
          tracks: [],
          errorMessage: "Lavalink could not attach to the local FFmpeg proxy stream.",
        };
      }

      const track = loaded.tracks[0];
      // Decorate Lavalink HTTP track with real metadata from yt-dlp
      track.info.title = title;
      track.info.author = author;
      if (durationMs > 0) track.info.duration = durationMs;
      track.info.artworkUrl = artworkUrl;
      track.info.isStream = Boolean(meta.is_live);
      track.userData = {
        ...(track.userData || {}),
        originalUri: originalUrl,
        displaySource: sourceName,
        viaStreamProxy: "1",
      };
      tracks.push(track);

      return {
        loadType: "track",
        tierUsed: 3,
        tracks,
      };
    } catch (err) {
      logger.warn("UniversalResolver", `Tier 3 yt-dlp extraction failed for ${url}`, err);
      return {
        loadType: "error",
        tierUsed: 3,
        tracks: [],
        errorMessage: err instanceof Error ? err.message : "Could not extract playable audio from link.",
      };
    }
  }
}

export interface EnqueueOptions {
  guildId: string;
  voiceChannelId: string;
  textChannelId: string;
  query: string;
  requester: TrackRequesterData;
  playNext?: boolean;
  preferredSource?: SearchPlatform;
}

export interface EnqueueOutcome {
  ok: boolean;
  message: string;
  result?: UniversalResolveResult;
  player?: Player;
  addedCount?: number;
  firstTrack?: Track | UnresolvedTrack;
  startedImmediately?: boolean;
}

/**
 * Unified enqueue pipeline shared by /play, /playnext, /playfile, /radio,
 * the Add Track modal, and the Music Request Channel.
 */
export async function enqueueMusic(client: DecibelClient, opts: EnqueueOptions): Promise<EnqueueOutcome> {
  const settings = client.db.getGuildSettings(opts.guildId);
  const stay247 = client.db.get247Config(opts.guildId);

  const healthyNode = pickHealthyNode(client);
  if (!healthyNode) {
    return {
      ok: false,
      message: "Audio engine is still connecting to Lavalink nodes — please try again in a few seconds!",
    };
  }

  let player = client.lavalink.getPlayer(opts.guildId);
  if (!player) {
    player = client.lavalink.createPlayer({
      guildId: opts.guildId,
      voiceChannelId: opts.voiceChannelId,
      textChannelId: opts.textChannelId,
      node: healthyNode,
      selfDeaf: true,
      selfMute: false,
      volume: settings.defaultVolume,
      instaUpdateFiltersFix: false,
    });
    if (settings.autoplayDefault) {
      player.setData("autoplay", true);
    }
  } else {
    player.textChannelId = opts.textChannelId;
    // Migrate immediately if current node is unready OR overloaded (when idle)!
    const nodeBroken = !player.node?.connected || !player.node?.info;
    const idleOnBusyNode = !player.playing && !player.paused && isNodeOverloaded(player.node) && healthyNode.id !== player.node?.id;
    if (nodeBroken || idleOnBusyNode) {
      logger.info("UniversalResolver", `Switching player ${opts.guildId} from ${player.node?.id} -> cleaner node ${healthyNode.id}`);
      await player.changeNode(healthyNode, false).catch(() => {
        player!.node = healthyNode;
      });
    }
  }

  // Cancel any pending non-24/7 idle disconnect timer
  const existingTimer = client.idleTimers.get(opts.guildId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    client.idleTimers.delete(opts.guildId);
  }

  if (!player.connected) {
    await player.connect();
    await client.stay247.ensureStageSpeakable(opts.guildId, opts.voiceChannelId);
  }

  const res = await client.resolver.resolve(player, opts.query, opts.requester, opts.preferredSource);

  if (res.tracks.length === 0) {
    // Don't leave if 24/7 mode is active or already playing!
    if (!player.playing && !player.paused && !stay247?.enabled) {
      client.stay247.scheduleIdleDisconnect(opts.guildId);
    }
    return {
      ok: false,
      message: res.errorMessage
        ? `Could not load audio: \`${res.errorMessage.slice(0, 180)}\``
        : "No playable audio tracks were found for that link or query.",
      result: res,
      player,
    };
  }

  // Enforce max queue size
  const remainingSlots = Math.max(0, settings.maxQueueSize - player.queue.tracks.length);
  if (remainingSlots <= 0) {
    return {
      ok: false,
      message: `The queue is full (max **${settings.maxQueueSize}** tracks). Remove some tracks or increase the limit in \`/settings\`.`,
      player,
    };
  }

  let toAdd: (Track | UnresolvedTrack)[] =
    res.loadType === "playlist" ? res.tracks.slice(0, remainingSlots) : [res.tracks[0]];

  // Optional duplicate prevention
  if (settings.dedupeQueue) {
    const existingUris = new Set<string>();
    if (player.queue.current?.info.uri) existingUris.add(player.queue.current.info.uri);
    for (const t of player.queue.tracks) {
      if (t.info.uri) existingUris.add(t.info.uri);
    }
    toAdd = toAdd.filter((t) => !t.info.uri || !existingUris.has(t.info.uri));
    if (toAdd.length === 0) {
      return {
        ok: false,
        message: "That track is already in the queue (duplicate prevention is enabled in `/settings`).",
        player,
      };
    }
  }

  // If 24/7 radio standby was playing and a user manually requests music, seamlessly yield from radio!
  const currentReq = player.queue.current?.requester as TrackRequesterData | undefined;
  const replacingStandbyRadio = Boolean(currentReq?.isRadio && !opts.requester.isRadio);

  if (opts.playNext || replacingStandbyRadio) {
    await player.queue.add(toAdd, 0);
  } else {
    await player.queue.add(toAdd);
  }

  let startedImmediately = false;
  try {
    if (replacingStandbyRadio) {
      await player.skip(0, false);
      startedImmediately = true;
    } else if (!player.playing && !player.paused) {
      await player.play();
      startedImmediately = true;
    } else {
      await client.controller.refresh(opts.guildId);
    }
  } catch (err) {
    logger.error("UniversalResolver", `Failed starting playback in guild ${opts.guildId}`, err);
    return {
      ok: false,
      message: `Found the track metadata, but playback could not start: \`${err instanceof Error ? err.message.slice(0, 160) : String(err)}\``,
      result: res,
      player,
    };
  }

  return {
    ok: true,
    message:
      res.loadType === "playlist"
        ? `Queued **${toAdd.length}** tracks from **${res.playlistName || "Playlist"}**`
        : `Queued **${toAdd[0].info.title}**`,
    result: res,
    player,
    addedCount: toAdd.length,
    firstTrack: toAdd[0],
    startedImmediately,
  };
}
