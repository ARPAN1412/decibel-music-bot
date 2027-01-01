import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { LavalinkNode, Player, SearchPlatform, SearchResult, Track, UnresolvedTrack } from "lavalink-client";
import { env, PATHS } from "../config/env.js";
import { isValidHttpUrl } from "../utils/format.js";
import { logger } from "../utils/logger.js";
import { MetadataScraper } from "./MetadataScraper.js";
import {
  getHealthyNodesOrderedFromManager,
  isNodeOverloaded,
  isNodeRateLimited,
  isNodeVoiceReady,
  isSlowYoutubeSearchNode,
  markNodeRateLimited,
  pickHealthyNode,
  resolveTrackFreshOnNode,
  switchPlayerNodeSafe,
} from "./LavalinkManager.js";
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
const VALID_LOAD_TYPES = new Set(["track", "playlist", "search", "empty", "error"]);

/**
 * Cleans user input: trims whitespace, strips Discord `<url>` embed-suppression brackets,
 * and converts `spotify:track:ID` URIs into standard HTTPS URLs.
 */
export function normalizeQueryInput(rawQuery: string): string {
  let q = rawQuery.trim();
  if (q.startsWith("<") && q.endsWith(">") && q.length > 2) {
    const inner = q.slice(1, -1).trim();
    if (/^https?:\/\//i.test(inner)) {
      q = inner;
    }
  }
  const spUri = q.match(/^spotify:(track|album|playlist|artist):([A-Za-z0-9]+)$/i);
  if (spUri) {
    q = `https://open.spotify.com/${spUri[1].toLowerCase()}/${spUri[2]}`;
  }
  return q;
}

export function classifyInput(rawQuery: string): InputClassification {
  const query = normalizeQueryInput(rawQuery);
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
    host === "spoti.fi" ||
    host === "link.tospotify.com" ||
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
  resolvedNodeId?: string;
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
    const query = normalizeQueryInput(rawQuery);
    if (!query) {
      return { loadType: "empty", tierUsed: 1, tracks: [] };
    }

    const kind = classifyInput(query);
    logger.debug("UniversalResolver", `Resolving [${kind}]: ${query}`);

    // Plain text search -> Fast Multi-Node + Multi-Source Tier 1 search!
    // NOTE: On cloud-nodelink, ytsearch/ytmsearch stalls 7-15s, while cloud-cratehost ytsearch takes ~735ms
    // and cloud-nodelink loads direct YouTube URLs in ~250ms & streams 48kHz in ~460ms!
    if (kind === "search") {
      const searchOrder: SearchPlatform[] = [];
      for (const s of [preferredSource || "ytsearch", "ytsearch", "ytmsearch", "scsearch", "dzsearch"] as SearchPlatform[]) {
        if (!searchOrder.includes(s)) searchOrder.push(s);
      }
      const res = await this.resolveAcrossNodes(player, query, requester, searchOrder);
      return await this.fastHydrateOnActiveNode(player, res, requester);
    }

    // Exotic URLs (TikTok, IG, X, Reddit, Bilibili, Mixcloud, etc.)
    if (kind === "exotic_url") {
      if (!env.hasLocalStreamBinaries) {
        return await this.resolveAcrossNodes(player, query, requester);
      }
      const ytdlpRes = await this.resolveViaYtDlp(player, query, requester);
      if (ytdlpRes.tracks.length > 0) return ytdlpRes;
      const httpRes = await this.resolveAcrossNodes(player, query, requester);
      if (httpRes.tracks.length > 0) return httpRes;
      return ytdlpRes;
    }

    // LavaSrc / Mirrored platforms (Spotify, Apple Music, Deezer, Tidal, JioSaavn, etc.)
    if (kind === "lavasrc_mirror") {
      const tier1 = await this.resolveAcrossNodes(player, query, requester);
      if (tier1.tracks.length > 0) {
        // CRITICAL SPEED & RELIABILITY FIX:
        // Virtual `src=spotify`/`applemusic`/`deezer`/`tidal` tracks stall 10-16s inside NodeLink/Cratehost
        // during playback start (or fail with "No playable alternative found").
        // Immediately resolve track #1 to a REAL direct YouTube/SoundCloud audio stream (~1.1s total!)
        // and turn remaining mirrored playlist tracks into clean lazy search tracks!
        return await this.materializeMirroredResult(player, tier1, requester);
      }

      logger.info("UniversalResolver", `Tier 1 LavaSrc failed/empty across nodes for ${query}; trying Tier 2 Zero-Key Mirror`);
      const tier2 = await this.resolveViaZeroKeyMirror(player, query, requester);
      if (tier2.tracks.length > 0) return tier2;

      if (!env.hasLocalStreamBinaries) return tier2.errorMessage ? tier2 : tier1;
      return await this.resolveViaYtDlp(player, query, requester);
    }

    // YouTube, Native Lavalink (SoundCloud/Bandcamp/Twitch/Vimeo), and Direct Media -> Multi-Node Tier 1 first
    const tier1 = await this.resolveAcrossNodes(player, query, requester);
    if (tier1.tracks.length > 0) return tier1;

    // Zero-fail Cloud/Local oEmbed mirror fallback if direct YouTube or SoundCloud URL failed on every node!
    if (kind === "youtube" || (kind === "native_lavalink" && query.toLowerCase().includes("soundcloud.com"))) {
      logger.info("UniversalResolver", `Direct [${kind}] URL failed across nodes for ${query}; trying oEmbed mirror fallback`);
      const oembedRes = await this.resolveViaOEmbedMirror(
        player,
        query,
        kind === "youtube" ? "youtube" : "soundcloud",
        requester
      );
      if (oembedRes.tracks.length > 0) return oembedRes;
    }

    if (!env.hasLocalStreamBinaries) return tier1;

    // Automatic Tier 3 failover if YouTube or Native Lavalink fails on a specific link (local mode)!
    logger.warn("UniversalResolver", `Tier 1 failed for [${kind}] ${query}; failing over to Tier 3 yt-dlp`);
    return await this.resolveViaYtDlp(player, query, requester);
  }

  private getCandidateNodes(player: Player): LavalinkNode[] {
    const ordered = getHealthyNodesOrderedFromManager(player.LavalinkManager, {
      preferredNodeId: player.node?.id,
    });
    if (ordered.length > 0) return ordered;
    return player.node?.connected ? [player.node] : [];
  }

  private nodeSupportsSearchPlatform(node: LavalinkNode, source: SearchPlatform): boolean {
    const managers = node.info?.sourceManagers;
    if (!managers || managers.length === 0) return true;
    const s = String(source).toLowerCase();
    if (s === "ytmsearch" || s === "ytsearch") return managers.includes("youtube");
    if (s === "scsearch") return managers.includes("soundcloud");
    if (s === "dzsearch") return managers.includes("deezer");
    if (s === "spsearch") return managers.includes("spotify");
    if (s === "jssearch") return managers.includes("jiosaavn");
    if (s === "amsearch") return managers.includes("applemusic");
    return true;
  }

  private async resolveOnSingleNode(
    node: LavalinkNode,
    query: string,
    requester: TrackRequesterData,
    source?: SearchPlatform
  ): Promise<UniversalResolveResult & { transportError?: boolean }> {
    try {
      const res = (await node.search(
        source ? { query, source } : { query },
        requester,
        false
      )) as SearchResult;

      // CRITICAL: lavalink-client does NOT throw on HTTP 429 / 502 / 503 — it returns { loadType: undefined, tracks: [] }!
      if (!res || !VALID_LOAD_TYPES.has(String(res.loadType))) {
        markNodeRateLimited(node.id, 180_000);
        logger.warn(
          "UniversalResolver",
          `Node "${node.id}" returned invalid/rate-limited loadType (${String(res?.loadType)}) for "${query.slice(0, 80)}"`
        );
        return {
          loadType: "error",
          tierUsed: 1,
          tracks: [],
          errorMessage: `Node ${node.id} rate-limited or returned invalid response`,
          transportError: true,
        };
      }

      if (res.loadType === "empty" || res.loadType === "error" || !res.tracks?.length) {
        return {
          loadType: res.loadType === "error" ? "error" : "empty",
          tierUsed: 1,
          tracks: [],
          errorMessage: res.exception?.message,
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
        resolvedNodeId: node.id,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTransport = /429|too many|unexpected token|json|timeout|aborted|fetch failed|not connected|socket|econnreset/i.test(msg);
      if (isTransport) {
        markNodeRateLimited(node.id, 180_000);
      }
      logger.warn("UniversalResolver", `Node "${node.id}" search threw (${source || "url"}) for "${query.slice(0, 80)}": ${msg}`);
      return {
        loadType: "error",
        tierUsed: 1,
        tracks: [],
        errorMessage: msg,
        transportError: isTransport,
      };
    }
  }

  /**
   * Resolves a query or URL automatically failing over across ALL healthy connected Lavalink nodes
   * (and fallback search platforms for text queries), so a single 429-rate-limited or source-limited
   * node NEVER breaks /play!
   */
  private async resolveAcrossNodes(
    player: Player,
    query: string,
    requester: TrackRequesterData,
    sources?: SearchPlatform[]
  ): Promise<UniversalResolveResult> {
    const nodes = this.getCandidateNodes(player);
    if (nodes.length === 0) {
      return {
        loadType: "error",
        tierUsed: 1,
        tracks: [],
        errorMessage: "No connected Lavalink nodes available.",
      };
    }

    let lastResult: UniversalResolveResult = { loadType: "empty", tierUsed: 1, tracks: [] };
    const failedTransportNodes = new Set<string>();

    // Text search: order nodes so fast-YT-search nodes (Cratehost ~735ms) run ytsearch/ytmsearch BEFORE
    // slow-YT-search nodes (NodeLink ~8s), while NodeLink runs scsearch (~327ms) FIRST!
    if (sources && sources.length > 0) {
      for (const src of sources) {
        const isYtSearch = src === "ytsearch" || src === "ytmsearch";
        const orderedForSource = isYtSearch
          ? [...nodes].sort((a, b) => Number(isSlowYoutubeSearchNode(a.id)) - Number(isSlowYoutubeSearchNode(b.id)))
          : nodes;

        for (const node of orderedForSource) {
          if (failedTransportNodes.has(node.id)) continue;
          if (!this.nodeSupportsSearchPlatform(node, src)) continue;

          const res = await this.resolveOnSingleNode(node, query, requester, src);
          if (res.tracks.length > 0) return res;
          if (res.transportError) failedTransportNodes.add(node.id);
          if (res.errorMessage && !lastResult.errorMessage) lastResult = res;
        }
      }

      logger.warn(
        "UniversalResolver",
        `All nodes/sources exhausted for text search "${query.slice(0, 80)}" (tried ${nodes.map((n) => n.id).join(", ")})`
      );
      return lastResult;
    }

    // Direct URL: try every healthy node in priority order (e.g. Cratehost -> Serenetia -> Vinster)
    for (const node of nodes) {
      const res = await this.resolveOnSingleNode(node, query, requester);
      if (res.tracks.length > 0) return res;
      if (res.errorMessage && !lastResult.errorMessage) lastResult = res;
    }

    logger.warn(
      "UniversalResolver",
      `All nodes returned empty/error for URL "${query.slice(0, 100)}" (tried ${nodes.map((n) => n.id).join(", ")})`
    );
    return lastResult;
  }

  /**
   * When a search ran on a fast search node (e.g. Cratehost ~735ms) while the active player is on
   * our ultra-fast primary streaming node (e.g. NodeLink), hydrate the winning YouTube URL natively
   * onto `player.node` (~200-350ms) so playback starts instantly with ZERO node switching!
   */
  private async fastHydrateOnActiveNode(
    player: Player,
    res: UniversalResolveResult,
    requester: TrackRequesterData
  ): Promise<UniversalResolveResult> {
    if (
      res.tracks.length === 0 ||
      !player.node ||
      !isNodeVoiceReady(player.node) ||
      isNodeRateLimited(player.node.id) ||
      res.resolvedNodeId === player.node.id
    ) {
      return res;
    }

    const first = res.tracks[0];
    const uri = first?.info?.uri;
    if (!uri || !/^https?:\/\/(?:www\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(uri)) {
      return res;
    }

    const hydrated = await this.resolveOnSingleNode(player.node, uri, requester);
    if (hydrated.tracks.length > 0) {
      const hTrack = hydrated.tracks[0];
      if (first.info.title) hTrack.info.title = first.info.title;
      if (first.info.author) hTrack.info.author = first.info.author;
      if (first.info.artworkUrl) hTrack.info.artworkUrl = first.info.artworkUrl;
      return {
        ...res,
        tracks: [hTrack, ...res.tracks.slice(1)],
        resolvedNodeId: player.node.id,
      };
    }

    return res;
  }

  /**
   * Materializes lazy mirrored tracks (Spotify/Apple Music/Deezer/Tidal) into direct playable YouTube/SoundCloud
   * audio tracks so playback starts in ~1.1s instead of stalling 10-16s inside NodeLink/Cratehost's internal mirror!
   */
  private async materializeMirroredResult(
    player: Player,
    res: UniversalResolveResult,
    requester: TrackRequesterData
  ): Promise<UniversalResolveResult> {
    const first = res.tracks[0];
    if (!first) return res;
    const src = (first.info?.sourceName || "").toLowerCase();
    const isLazyMirrored = /^(spotify|applemusic|deezer|tidal|amazonmusic|qobuz)$/.test(src);
    if (!isLazyMirrored) return res;

    const mirroredFirst = await this.searchMirrorTrack(
      player,
      first.info.title || "",
      first.info.author || "",
      requester,
      {
        originalUri: first.info.uri || undefined,
        displaySource: src,
        artworkUrl: first.info.artworkUrl ?? null,
        durationMs: first.info.duration,
      }
    );

    if (!mirroredFirst) return res;

    const finalTracks: (Track | UnresolvedTrack)[] = [mirroredFirst];

    // For playlists (e.g. 50-track Spotify playlist), convert remaining mirrored tracks to fast lazy tracks
    // so each song resolves cleanly via Cratehost ytsearch + NodeLink direct URL right before it plays!
    if (res.loadType === "playlist" && res.tracks.length > 1) {
      for (let i = 1; i < res.tracks.length; i++) {
        const item = res.tracks[i];
        finalTracks.push(
          this.createLazySearchTrack(player, {
            title: item.info.title || "Unknown Track",
            author: item.info.author || "Unknown Artist",
            durationMs: item.info.duration || 0,
            artworkUrl: item.info.artworkUrl ?? null,
            originalUri: item.info.uri || undefined,
            displaySource: src,
            isrc: item.info.isrc ?? null,
            requester,
          })
        );
      }
    }

    return {
      ...res,
      tracks: finalTracks,
      resolvedNodeId:
        ((mirroredFirst.userData as Record<string, unknown> | undefined)?.resolvedNodeId as string | undefined) ||
        player.node?.id ||
        res.resolvedNodeId,
    };
  }

  /**
   * Zero-key oEmbed mirror fallback for YouTube or SoundCloud links when direct URL loading fails on all remote nodes.
   */
  private async resolveViaOEmbedMirror(
    player: Player,
    url: string,
    platform: "youtube" | "soundcloud",
    requester: TrackRequesterData
  ): Promise<UniversalResolveResult> {
    try {
      const endpoint =
        platform === "youtube"
          ? `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`
          : `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(url)}`;
      const res = await fetch(endpoint, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) return { loadType: "empty", tierUsed: 2, tracks: [] };
      const data = (await res.json()) as { title?: string; author_name?: string; thumbnail_url?: string };
      if (!data.title) return { loadType: "empty", tierUsed: 2, tracks: [] };

      const mirrored = await this.searchMirrorTrack(player, data.title, data.author_name || "", requester, {
        originalUri: url,
        displaySource: platform,
        artworkUrl: data.thumbnail_url ?? null,
      });
      if (!mirrored) return { loadType: "empty", tierUsed: 2, tracks: [] };

      return {
        loadType: "track",
        tierUsed: 2,
        tracks: [mirrored],
        resolvedNodeId: (mirrored.userData as Record<string, unknown> | undefined)?.resolvedNodeId as string | undefined,
      };
    } catch (err) {
      logger.debug("UniversalResolver", `oEmbed fallback failed for ${url}`, err);
      return { loadType: "empty", tierUsed: 2, tracks: [] };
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
      resolvedNodeId: (tracks[0]?.userData as Record<string, unknown> | undefined)?.resolvedNodeId as string | undefined,
    };
  }

  /**
   * Searches across ALL healthy Lavalink nodes and fallback engines (ytmsearch -> ytsearch -> dzsearch -> scsearch)
   * for a mirrored track while preserving original platform metadata.
   */
  async searchMirrorTrack(
    player: Player,
    title: string,
    author: string,
    requester: TrackRequesterData,
    meta: { originalUri?: string; displaySource?: string; artworkUrl?: string | null; durationMs?: number }
  ): Promise<Track | null> {
    const cleanAuthor =
      author && !/^(spotify|applemusic|deezer|tidal|shazam|unknown|unknown artist)$/i.test(author.trim())
        ? author.trim()
        : "";
    const searchQuery = cleanAuthor ? `${title} ${cleanAuthor}`.trim() : title.trim();

    const res = await this.resolveAcrossNodes(player, searchQuery, requester, [
      "ytsearch",
      "ytmsearch",
      "scsearch",
      "dzsearch",
    ]);
    const hydrated = await this.fastHydrateOnActiveNode(player, res, requester);
    const match = hydrated.tracks[0];
    if (match && "encoded" in match && match.encoded) {
      match.info.title = title || match.info.title;
      if (cleanAuthor) match.info.author = cleanAuthor;
      if (meta.artworkUrl) match.info.artworkUrl = meta.artworkUrl;
      match.userData = {
        ...(match.userData || {}),
        ...(meta.originalUri ? { originalUri: meta.originalUri } : {}),
        ...(meta.displaySource ? { displaySource: meta.displaySource } : {}),
        ...(hydrated.resolvedNodeId ? { resolvedNodeId: hydrated.resolvedNodeId } : {}),
      };
      return match as Track;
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
    // Migrate immediately if current node is unready (missing sessionId/info), rate-limited (429), OR overloaded (when idle)!
    const nodeBroken = !isNodeVoiceReady(player.node);
    const idleOnBadNode =
      !player.playing &&
      !player.paused &&
      (isNodeRateLimited(player.node?.id) || isNodeOverloaded(player.node)) &&
      healthyNode.id !== player.node?.id;
    if (nodeBroken || idleOnBadNode) {
      logger.info("UniversalResolver", `Switching player ${opts.guildId} from ${player.node?.id} -> cleaner node ${healthyNode.id}`);
      await switchPlayerNodeSafe(player, healthyNode);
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
    logger.warn(
      "UniversalResolver",
      `No tracks resolved in guild ${opts.guildId} for "${opts.query.slice(0, 100)}"${res.errorMessage ? ` | ${res.errorMessage}` : ""}`
    );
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

  // If a different healthy node resolved the track (e.g. Cratehost -> Serenetia/Vinster for SoundCloud/Radio or 429 failover)
  // and the player is idle, align the player to that exact node so encoded tracks & plugins match 100%!
  if (res.resolvedNodeId && res.resolvedNodeId !== player.node?.id && !player.playing && !player.paused) {
    const resolvedNode = client.lavalink.nodeManager.nodes.get(res.resolvedNodeId);
    if (isNodeVoiceReady(resolvedNode)) {
      logger.info(
        "UniversalResolver",
        `Aligning idle player ${opts.guildId} from ${player.node?.id} -> ${resolvedNode.id} to match resolved track`
      );
      await switchPlayerNodeSafe(player, resolvedNode);
    }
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
  // Start immediately if player is idle OR if queue.current is empty (prevents stale player.playing=true from trapping queued songs!)
  const shouldStartImmediately = (!player.playing && !player.paused) || !player.queue.current;
  try {
    if (replacingStandbyRadio) {
      await player.skip(0, false);
      startedImmediately = true;
    } else if (shouldStartImmediately) {
      await player.play();
      startedImmediately = true;
    } else {
      await client.controller.refresh(opts.guildId);
    }
  } catch (err) {
    const failedNodeId = player.node?.id || "unknown";
    const errText = err instanceof Error ? err.message : String(err);
    logger.warn(
      "UniversalResolver",
      `Initial playback start failed on ${failedNodeId} in guild ${opts.guildId} (${errText}); attempting automatic node failover...`
    );
    if (player.node?.id) {
      markNodeRateLimited(player.node.id, 180_000);
    }

    // Automatic playback-start recovery: migrate non-blockingly to a healthy backup node (or reconnect),
    // re-resolve track #1 natively on that node, and start playback immediately so the user NEVER sees a timeout error!
    const recoveryNodes = [
      ...getHealthyNodesOrderedFromManager(client.lavalink, { excludeNodeId: player.node?.id }),
      ...(isNodeVoiceReady(player.node) ? [player.node] : []),
    ];

    let recovered = false;
    const firstCandidate = toAdd[0];
    for (const targetNode of recoveryNodes) {
      try {
        if (targetNode.id !== player.node?.id) {
          await switchPlayerNodeSafe(player, targetNode);
        } else {
          await player.connect().catch(() => {});
        }
        const freshFirst = firstCandidate
          ? await resolveTrackFreshOnNode(targetNode, firstCandidate, opts.requester, {
              allNodes: getHealthyNodesOrderedFromManager(client.lavalink),
            })
          : null;
        if (freshFirst) {
          if (firstCandidate.info?.title) freshFirst.info.title = firstCandidate.info.title;
          if (firstCandidate.info?.author) freshFirst.info.author = firstCandidate.info.author;
          if (firstCandidate.info?.artworkUrl) freshFirst.info.artworkUrl = firstCandidate.info.artworkUrl;
          // Remove the stale duplicate from the head of the queue if player.play() hadn't shifted it yet
          if (player.queue.tracks[0]?.info?.title === firstCandidate.info?.title) {
            await player.queue.splice(0, 1).catch(() => {});
          }
          await player.play({ clientTrack: freshFirst, noReplace: false });
          toAdd[0] = freshFirst;
          startedImmediately = true;
          recovered = true;
          logger.info("UniversalResolver", `Playback start recovered automatically on ${targetNode.id} for "${freshFirst.info.title}"`);
          break;
        }
      } catch (retryErr) {
        logger.warn("UniversalResolver", `Playback failover attempt failed on ${targetNode.id}`, retryErr);
        markNodeRateLimited(targetNode.id, 180_000);
      }
    }

    if (!recovered) {
      logger.error("UniversalResolver", `Failed starting playback in guild ${opts.guildId} after failover`, err);
      return {
        ok: false,
        message: `Found the track metadata, but playback could not start: \`${errText.slice(0, 160)}\``,
        result: res,
        player,
      };
    }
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
