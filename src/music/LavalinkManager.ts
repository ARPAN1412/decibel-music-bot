import { LavalinkManager, type LavalinkNode, type Player, type Track, type UnresolvedTrack } from "lavalink-client";
import { env, resolveLavalinkNodes } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { voteSkipManager } from "../utils/permissions.js";
import { createWarnEmbed } from "../utils/embeds.js";
import type { DecibelClient, TrackRequesterData } from "../types/bot.js";

/**
 * Scores a Lavalink node by live audio smoothness (lower score = smoother, zero-stutter audio).
 * Heavily penalizes overloaded public nodes (high CPU, many concurrent players, frame deficits/nulled).
 */
export function computeNodeLoadScore(node: LavalinkNode, priorityIndex = 0): number {
  const sysLoad = node.stats?.cpu?.systemLoad ?? 0.25;
  const lavaLoad = node.stats?.cpu?.lavalinkLoad ?? 0.1;
  const playing = node.stats?.playingPlayers ?? 0;
  const total = node.stats?.players ?? 0;
  const deficit = node.stats?.frameStats?.deficit ?? 0;
  const nulled = node.stats?.frameStats?.nulled ?? 0;

  return (
    sysLoad * 120 +
    lavaLoad * 180 +
    playing * 2.0 +
    total * 0.05 +
    (deficit > 0 ? 400 + deficit * 5 : 0) +
    (nulled > 0 ? 300 + nulled * 5 : 0) +
    priorityIndex * 8
  );
}

export function isNodeOverloaded(node: LavalinkNode | null | undefined): boolean {
  if (!node?.stats) return false;
  const sysLoad = node.stats.cpu?.systemLoad ?? 0;
  const lavaLoad = node.stats.cpu?.lavalinkLoad ?? 0;
  const deficit = node.stats.frameStats?.deficit ?? 0;
  const nulled = node.stats.frameStats?.nulled ?? 0;
  return sysLoad > 0.58 || lavaLoad > 0.30 || deficit > 10 || nulled > 10;
}

/**
 * Picks the smoothest, lowest-load truly ready Lavalink node (`connected && Boolean(node.info)`).
 * Automatically avoids overloaded nodes with high CPU or frame deficits so audio stays crystal clear!
 */
export function pickHealthyNode(client: DecibelClient, excludeNodeId?: string): LavalinkNode | null {
  const nodes = [...client.lavalink.nodeManager.nodes.values()];
  const ready = nodes
    .map((n, idx) => ({ node: n, idx }))
    .filter(({ node }) => node.connected && Boolean(node.info) && (!excludeNodeId || node.id !== excludeNodeId));

  if (ready.length === 0) return null;
  ready.sort((a, b) => computeNodeLoadScore(a.node, a.idx) - computeNodeLoadScore(b.node, b.idx));
  return ready[0].node;
}

export function createLavalinkManager(client: DecibelClient): LavalinkManager {
  const nodes = resolveLavalinkNodes();
  logger.info(
    "Lavalink",
    `Configuring ${nodes.length} Lavalink node(s) (${env.isRemoteLavalink ? "Cloud Remote Multi-Node DAVE" : "Local Portable E:\\\\"}): ${nodes.map((n) => n.id).join(", ")}`
  );

  const manager = new LavalinkManager({
    nodes,
    sendToShard: (guildId, payload) => {
      const guild = client.guilds.cache.get(guildId);
      if (guild) guild.shard.send(payload);
    },
    client: {
      id: env.DISCORD_CLIENT_ID || "0",
      username: "DecibelMusicBot",
    },
    autoSkip: true,
    autoMove: true,
    autoSkipOnResolveError: true,
    catchLifeCycleRejections: true,
    emitNewSongsOnly: false,
    playerOptions: {
      applyVolumeAsFilter: false,
      clientBasedPositionUpdateInterval: 2000,
      defaultSearchPlatform: "ytmsearch",
      volumeDecrementer: 1.0,
      useUnresolvedData: true,
      minAutoPlayMs: 5_000,
      enforceSponsorBlockRequestForEventEnablement: false,
      onDisconnect: {
        autoReconnect: true,
        autoReconnectOnlyWithTracks: false,
        destroyPlayer: false, // Critical for True 24/7 mode!
      },
      onEmptyQueue: {
        destroyAfterMs: undefined, // Managed cleanly by Stay247Manager
        autoPlayFunction: async (player, lastPlayedTrack) => {
          await handleAutoplay(client, player, lastPlayedTrack);
        },
      },
    },
    queueOptions: {
      maxPreviousTracks: 50,
    },
  });

  // ===================== NODE EVENTS =====================

  manager.nodeManager.on("connect", (node) => {
    logger.info("Lavalink", `Node "${node.id}" connected (${node.options.host}:${node.options.port})`);
    // Restore 24/7 channels as soon as node is connected and Discord is ready
    if (client.isReady()) {
      client.stay247.restoreAllOnStartup().catch((e) => logger.error("Stay247", "Startup restore error", e));
    }
  });

  manager.nodeManager.on("reconnecting", (node) => {
    logger.warn("Lavalink", `Node "${node.id}" reconnecting...`);
  });

  manager.nodeManager.on("reconnectinprogress", (node) => {
    logger.info("Lavalink", `Node "${node.id}" reconnect in progress...`);
  });

  manager.nodeManager.on("disconnect", (node, reason) => {
    logger.warn("Lavalink", `Node "${node.id}" disconnected`, reason);
  });

  manager.nodeManager.on("error", (node, error) => {
    logger.error("Lavalink", `Node "${node.id}" error`, error);
  });

  manager.nodeManager.on("resumed", (node, payload, players) => {
    logger.info("Lavalink", `Node "${node.id}" session resumed (${Array.isArray(players) ? players.length : 0} players)`);
    client.stay247.handleNodeReconnect().catch(() => {});
  });

  // ===================== PLAYER EVENTS =====================

  manager.on("trackStart", async (player, track) => {
    if (!track) return;
    voteSkipManager.clear(player.guildId);

    const req = track.requester as TrackRequesterData | undefined;
    const customUri = (track.userData as Record<string, unknown> | undefined)?.originalUri as string | undefined;
    const customSource = (track.userData as Record<string, unknown> | undefined)?.displaySource as string | undefined;

    // Record history in SQLite
    try {
      client.db.recordHistory({
        guildId: player.guildId,
        title: track.info.title || "Unknown",
        author: track.info.author || "Unknown",
        uri: customUri || track.info.uri || "",
        durationMs: track.info.duration || 0,
        sourceName: customSource || track.info.sourceName || "unknown",
        requestedBy: req?.username || "Autoplay",
      });
    } catch (err) {
      logger.debug("History", "Failed saving play history", err);
    }

    // Apply SponsorBlock categories for YouTube tracks if enabled in guild settings
    try {
      const settings = client.db.getGuildSettings(player.guildId);
      if (settings.sponsorBlockEnabled && settings.sponsorBlockSegments.length > 0) {
        const isYt = (track.info.sourceName || "").toLowerCase().includes("youtube");
        if (isYt) {
          await player.setSponsorBlock(settings.sponsorBlockSegments).catch(() => {});
        }
      }
    } catch {
      // Ignore if SponsorBlock plugin not active
    }

    await client.controller.onTrackStart(player, track);
  });

  manager.on("trackError", async (player, track, payload) => {
    const errMsg =
      payload?.exception?.message ||
      (payload as unknown as { message?: string } | undefined)?.message ||
      "Unknown playback error";
    logger.warn("Lavalink", `Track error in guild ${player.guildId}: ${track?.info?.title} — ${errMsg}`);

    // Automatic Tier-3 yt-dlp Failover! If a YouTube or native link fails to stream via Lavalink,
    // transparently retry it through our portable yt-dlp + loopback FFmpeg bridge!
    const userData = (track?.userData as Record<string, unknown> | undefined) || {};
    const trackUri = track?.info?.uri;
    const originalUri = userData.originalUri as string | undefined;
    // IMPORTANT: Prefer the playable track.info.uri (e.g. YouTube URL from a Spotify mirror) over DRM sites like open.spotify.com!
    const playableUri =
      trackUri && /^https?:\/\//i.test(trackUri) && !trackUri.includes("127.0.0.1")
        ? trackUri
        : originalUri && /^https?:\/\//i.test(originalUri) && !/open\.spotify\.com|music\.apple\.com/i.test(originalUri)
          ? originalUri
          : undefined;
    const alreadyRetried = Boolean(userData.viaStreamProxy || userData.ytdlpRetried || userData.cloudFailover);

    // 1. Local PC mode: automatic Tier-3 yt-dlp + FFmpeg stream proxy failover
    if (env.hasLocalStreamBinaries && track && playableUri && !alreadyRetried) {
      logger.info("Lavalink", `Attempting Tier-3 yt-dlp failover for failed track: ${track.info.title} (${playableUri})`);
      const req = (track.requester as TrackRequesterData | undefined) || {
        id: client.user?.id || "0",
        username: "Auto-Failover",
      };
      const retryRes = await client.resolver.resolveViaYtDlp(player, playableUri, req);
      if (retryRes.tracks.length > 0) {
        const fallbackTrack = retryRes.tracks[0];
        if (track.info.title) fallbackTrack.info.title = track.info.title;
        if (track.info.author) fallbackTrack.info.author = track.info.author;
        if (track.info.artworkUrl) fallbackTrack.info.artworkUrl = track.info.artworkUrl;
        fallbackTrack.userData = {
          ...(fallbackTrack.userData || {}),
          ...(originalUri ? { originalUri } : {}),
          ...(userData.displaySource ? { displaySource: String(userData.displaySource) } : {}),
          ytdlpRetried: "1",
        };
        await player.queue.add(fallbackTrack, 0);
        if (!player.playing) {
          await Promise.resolve(player.play()).catch((e: unknown) => logger.error("Lavalink", "Failover play() error", e));
        }
        return;
      }
    }

    // 2. Cloud / Pella mode: try migrating to a cleaner healthy node first, then Deezer/SoundCloud/JioSaavn failover!
    if (env.isRemoteLavalink && track?.info?.title && !alreadyRetried) {
      const req = (track.requester as TrackRequesterData | undefined) || {
        id: client.user?.id || "0",
        username: "Auto-Failover",
      };

      // Stage 2A: If another healthy node is available, switch to it and retry the exact URL!
      const altNode = pickHealthyNode(client, player.node?.id);
      if (altNode && playableUri) {
        try {
          logger.info("Lavalink", `Switching guild ${player.guildId} from ${player.node?.id} to cleaner node ${altNode.id} to retry "${track.info.title}"`);
          await player.changeNode(altNode, false);
          const altRes = await player.search({ query: playableUri }, req, false);
          const altTrack = altRes?.tracks?.[0];
          if (altTrack && altTrack.encoded) {
            altTrack.userData = {
              ...(altTrack.userData || {}),
              ...(originalUri ? { originalUri } : {}),
              ...(userData.displaySource ? { displaySource: String(userData.displaySource) } : {}),
              cloudFailover: "1",
            };
            await player.queue.add(altTrack, 0);
            if (!player.playing) {
              await Promise.resolve(player.play()).catch((e: unknown) =>
                logger.error("Lavalink", "Alt-node failover play() error", e)
              );
            }
            return;
          }
        } catch (e) {
          logger.debug("Lavalink", `Alt-node retry on ${altNode.id} failed`, e);
        }
      }

      // Stage 2B: Non-YouTube direct source failover (Deezer -> SoundCloud -> JioSaavn)
      const cleanAuthor =
        track.info.author && !/unknown|topic|vevo/i.test(track.info.author) ? track.info.author : "";
      const cleanTitle = track.info.title
        .replace(/\((?:official|music|lyric|audio|video|hd|hq|4k)[^)]*\)/gi, "")
        .replace(/\[(?:official|music|lyric|audio|video|hd|hq|4k)[^\]]*\]/gi, "")
        .trim();
      const searchQ = cleanAuthor ? `${cleanTitle} ${cleanAuthor}`.trim() : cleanTitle;

      const enabledSources = player.node?.info?.sourceManagers || [];
      const fallbackSources: Array<"dzsearch" | "scsearch" | "jssearch"> = [];
      if (enabledSources.includes("deezer")) fallbackSources.push("dzsearch");
      if (enabledSources.includes("soundcloud")) fallbackSources.push("scsearch");
      if (enabledSources.includes("jiosaavn")) fallbackSources.push("jssearch");

      logger.info("Lavalink", `Attempting Cloud Multi-Source failover (${fallbackSources.join(" -> ")}) for "${searchQ}"`);
      for (const src of fallbackSources) {
        try {
          const res = await player.search({ query: searchQ, source: src }, req, false);
          const match = res?.tracks?.[0];
          if (match && match.encoded) {
            match.userData = {
              ...(match.userData || {}),
              ...(originalUri ? { originalUri } : {}),
              ...(userData.displaySource ? { displaySource: String(userData.displaySource) } : {}),
              cloudFailover: "1",
            };
            await player.queue.add(match, 0);
            if (!player.playing) {
              await Promise.resolve(player.play()).catch((e: unknown) =>
                logger.error("Lavalink", "Cloud failover play() error", e)
              );
            }
            logger.info("Lavalink", `Cloud failover succeeded via ${src}: "${match.info.title}"`);
            return;
          }
        } catch (e) {
          logger.debug("Lavalink", `Cloud failover source ${src} failed`, e);
        }
      }
    }

    // Notify channel briefly if not recoverable
    if (player.textChannelId) {
      try {
        const ch = await client.channels.fetch(player.textChannelId);
        if (ch && ch.isTextBased() && "send" in ch) {
          const msg = await (ch as any).send({
            embeds: [
              createWarnEmbed(
                `Skipped **${track?.info?.title || "track"}** because playback failed: \`${errMsg.slice(0, 140)}\``
              ),
            ],
          });
          setTimeout(() => msg.delete().catch(() => {}), 10_000).unref();
        }
      } catch {
        // ignore
      }
    }
  });

  manager.on("trackStuck", async (player, track, payload) => {
    logger.warn("Lavalink", `Track stuck in guild ${player.guildId} on ${player.node?.id}: ${track?.info?.title} (${payload.thresholdMs}ms)`);
    // Auto-recover from audio stalls by moving to a cleaner, lower-CPU node right at the current position!
    const cleaner = pickHealthyNode(client, player.node?.id);
    if (cleaner && player.queue.current) {
      try {
        logger.info("Lavalink", `Auto-migrating stuck player ${player.guildId} -> ${cleaner.id}`);
        await player.changeNode(cleaner, false);
      } catch (err) {
        logger.debug("Lavalink", "Auto-migrate on trackStuck failed", err);
      }
    }
  });

  manager.on("queueEnd", async (player) => {
    voteSkipManager.clear(player.guildId);
    await client.stay247.handleQueueEnd(player);
  });

  manager.on("playerPaused", async (player) => {
    await client.controller.refresh(player.guildId);
  });

  manager.on("playerResumed", async (player) => {
    await client.controller.refresh(player.guildId);
  });

  manager.on("playerSocketClosed", (player, payload) => {
    logger.debug("Lavalink", `Voice socket closed in guild ${player.guildId}: code=${payload.code} reason=${payload.reason}`);
    if (payload.code === 4017) {
      logger.error(
        "Lavalink",
        "Voice close code 4017 (DAVE E2EE rejected)! Verify Lavalink v4.3.0+ is running with libdave native library."
      );
    }
  });

  manager.on("playerDestroy", async (player, reason) => {
    logger.debug("Lavalink", `Player destroyed in guild ${player.guildId} (reason=${reason})`);
    voteSkipManager.clear(player.guildId);
    await client.controller.onPlayerDestroy(player.guildId);

    // If 24/7 mode is enabled and player was unexpectedly destroyed (not by disabling 24/7), immediately restore!
    const cfg = client.db.get247Config(player.guildId);
    if (cfg?.enabled && cfg.autoRejoin && reason !== "247_disabled") {
      setTimeout(() => {
        client.stay247.ensureConnected(cfg, `player_destroyed_${reason || "unknown"}`).catch(() => {});
      }, 2000).unref();
    }
  });

  return manager;
}

async function handleAutoplay(client: DecibelClient, player: Player, lastTrack: Track | null): Promise<void> {
  const stay247 = client.db.get247Config(player.guildId);
  const autoplayEnabled =
    Boolean(player.getData<boolean>("autoplay")) ||
    Boolean(stay247?.enabled && stay247.idleMode === "autoplay");

  if (!autoplayEnabled || !lastTrack) return;

  // Never trigger autoplay off a live 24/7 radio stream
  const lastReq = lastTrack.requester as TrackRequesterData | undefined;
  if (lastReq?.isRadio) return;

  try {
    const recentIds = new Set<string>([
      lastTrack.info.identifier,
      ...player.queue.previous.slice(0, 20).map((t) => t.info.identifier),
    ]);
    const recentTitles = new Set<string>(
      [lastTrack.info.title, ...player.queue.previous.slice(0, 15).map((t) => t.info.title)]
        .filter(Boolean)
        .map((t) => t.toLowerCase())
    );

    const requester: TrackRequesterData = {
      id: client.user?.id || "0",
      username: "Autoplay",
      isAutoplay: true,
    };

    let candidates: (Track | UnresolvedTrack)[] = [];

    // Strategy 1: If YouTube video ID is available, fetch YouTube's official Radio Mix!
    const isYt = (lastTrack.info.sourceName || "").toLowerCase().includes("youtube");
    if (isYt && lastTrack.info.identifier && lastTrack.info.identifier.length === 11) {
      const mixUrl = `https://www.youtube.com/watch?v=${lastTrack.info.identifier}&list=RD${lastTrack.info.identifier}`;
      const mixRes = await player.search({ query: mixUrl }, requester, false).catch(() => null);
      if (mixRes?.tracks?.length) {
        candidates = mixRes.tracks;
      }
    }

    // Strategy 2: Search YouTube Music for related artist/track
    if (candidates.length === 0) {
      const seed = `${lastTrack.info.author} ${lastTrack.info.title}`.replace(/\(.*?\)|\[.*?\]/g, "").trim();
      const searchRes = await player
        .search({ query: seed, source: "ytmsearch" }, requester, false)
        .catch(() => null);
      if (searchRes?.tracks?.length) {
        candidates = searchRes.tracks;
      }
    }

    const picked = candidates.find(
      (t) =>
        t.info.identifier &&
        !recentIds.has(t.info.identifier) &&
        !recentTitles.has((t.info.title || "").toLowerCase()) &&
        !t.info.isStream
    );

    if (picked) {
      await player.queue.add(picked);
      logger.debug("Autoplay", `Queued related track "${picked.info.title}" in guild ${player.guildId}`);
    }
  } catch (err) {
    logger.warn("Autoplay", `Autoplay failed in guild ${player.guildId}`, err);
  }
}
