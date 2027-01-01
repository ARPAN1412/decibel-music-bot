import { LavalinkManager, type LavalinkNode, type Player, type Track, type UnresolvedTrack } from "lavalink-client";
import { env, resolveLavalinkNodes } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { voteSkipManager } from "../utils/permissions.js";
import { createWarnEmbed } from "../utils/embeds.js";
import type { DecibelClient, TrackRequesterData } from "../types/bot.js";

/**
 * Tracks temporary HTTP 429 / transport cooldowns per Lavalink node so a rate-limited
 * shared-IP node is immediately bypassed for search & playback until its window resets.
 */
const nodeCooldownUntil = new Map<string, number>();

/** Nodes with tight per-IP search rate limits — never burn their quota on /play autocomplete. */
const AUTOCOMPLETE_AVOID_NODES = new Set<string>(["cloud-serenetia"]);

export function markNodeRateLimited(nodeId: string, cooldownMs = 180_000): void {
  const until = Date.now() + cooldownMs;
  const prev = nodeCooldownUntil.get(nodeId) ?? 0;
  if (until > prev) {
    nodeCooldownUntil.set(nodeId, until);
    logger.warn(
      "Lavalink",
      `Node "${nodeId}" marked rate-limited/degraded for ${Math.round(cooldownMs / 1000)}s — routing traffic to healthy backup nodes`
    );
  }
}

export function isNodeRateLimited(nodeId: string | null | undefined): boolean {
  if (!nodeId) return false;
  const until = nodeCooldownUntil.get(nodeId);
  if (!until) return false;
  if (Date.now() >= until) {
    nodeCooldownUntil.delete(nodeId);
    return false;
  }
  return true;
}

export function clearNodeRateLimit(nodeId: string): void {
  nodeCooldownUntil.delete(nodeId);
}

/**
 * Scores a Lavalink node by live audio smoothness & reliability (lower score = smoother, zero-stutter audio).
 * Heavily penalizes rate-limited nodes (HTTP 429) and overloaded public nodes (high CPU, many players, frame deficits).
 */
export function computeNodeLoadScore(node: LavalinkNode, priorityIndex = 0): number {
  const sysLoad = node.stats?.cpu?.systemLoad ?? 0.25;
  const lavaLoad = node.stats?.cpu?.lavalinkLoad ?? 0.1;
  const playing = node.stats?.playingPlayers ?? 0;
  const total = node.stats?.players ?? 0;
  const deficit = node.stats?.frameStats?.deficit ?? 0;
  const nulled = node.stats?.frameStats?.nulled ?? 0;
  const rateLimitPenalty = isNodeRateLimited(node.id) ? 5000 : 0;
  const overloadPenalty = sysLoad > 0.58 || lavaLoad > 0.30 ? 300 : 0;

  return (
    rateLimitPenalty +
    overloadPenalty +
    sysLoad * 120 +
    lavaLoad * 180 +
    playing * 1.8 +
    total * 0.04 +
    (deficit > 0 ? 400 + deficit * 5 : 0) +
    (nulled > 0 ? 300 + nulled * 5 : 0) +
    priorityIndex * 25
  );
}

export function isNodeOverloaded(node: LavalinkNode | null | undefined): boolean {
  if (!node) return false;
  if (isNodeRateLimited(node.id)) return true;
  if (!node.stats) return false;
  const sysLoad = node.stats.cpu?.systemLoad ?? 0;
  const lavaLoad = node.stats.cpu?.lavalinkLoad ?? 0;
  const deficit = node.stats.frameStats?.deficit ?? 0;
  const nulled = node.stats.frameStats?.nulled ?? 0;
  return sysLoad > 0.58 || lavaLoad > 0.30 || deficit > 10 || nulled > 10;
}

export function isNodeVoiceReady(node: LavalinkNode | null | undefined): node is LavalinkNode {
  return Boolean(node && node.connected && node.info && node.sessionId);
}

/**
 * Returns ALL truly ready Lavalink nodes (`connected && info && sessionId`) sorted best-first.
 */
export function getHealthyNodesOrderedFromManager(
  manager: LavalinkManager,
  opts?: { excludeNodeId?: string; preferredNodeId?: string; forAutocomplete?: boolean }
): LavalinkNode[] {
  const nodes = [...manager.nodeManager.nodes.values()];
  const ready = nodes
    .map((node, idx) => ({ node, idx }))
    .filter(
      ({ node }) =>
        isNodeVoiceReady(node) &&
        (!opts?.excludeNodeId || node.id !== opts.excludeNodeId)
    );

  if (ready.length === 0) return [];

  ready.sort((a, b) => {
    // For autocomplete, strongly avoid nodes with strict per-IP 429 rate limits (like cloud-serenetia)
    if (opts?.forAutocomplete) {
      const aAvoid = AUTOCOMPLETE_AVOID_NODES.has(a.node.id) ? 1 : 0;
      const bAvoid = AUTOCOMPLETE_AVOID_NODES.has(b.node.id) ? 1 : 0;
      if (aAvoid !== bAvoid) return aAvoid - bAvoid;
    }
    return computeNodeLoadScore(a.node, a.idx) - computeNodeLoadScore(b.node, b.idx);
  });

  // If a preferred node (e.g. current player's node) is healthy, not rate-limited, and not overloaded, try it first
  if (opts?.preferredNodeId && !opts.forAutocomplete) {
    const prefIdx = ready.findIndex(
      ({ node }) =>
        node.id === opts.preferredNodeId && !isNodeRateLimited(node.id) && !isNodeOverloaded(node)
    );
    if (prefIdx > 0) {
      const [pref] = ready.splice(prefIdx, 1);
      ready.unshift(pref);
    }
  }

  return ready.map((r) => r.node);
}

/**
 * Picks the smoothest, lowest-load truly ready Lavalink node (`connected && Boolean(node.info)`).
 * Automatically avoids rate-limited (429) and overloaded nodes so searches & audio stay rock-solid!
 */
export function pickHealthyNode(
  client: DecibelClient,
  excludeNodeId?: string,
  opts?: { forAutocomplete?: boolean }
): LavalinkNode | null {
  const ordered = getHealthyNodesOrderedFromManager(client.lavalink, {
    excludeNodeId,
    forAutocomplete: opts?.forAutocomplete,
  });
  return ordered[0] ?? null;
}

/**
 * Safely switches a player to a cleaner/working Lavalink node without throwing if voice data isn't ready yet.
 */
export async function switchPlayerNodeSafe(player: Player, targetNode: LavalinkNode): Promise<boolean> {
  if (!isNodeVoiceReady(targetNode)) return false;
  if (player.node?.id === targetNode.id) return true;

  const hasVoiceData = Boolean(player.voice?.endpoint && player.voice?.sessionId && player.voice?.token);
  if (!hasVoiceData || !player.connected) {
    player.node = targetNode;
    return true;
  }

  try {
    await player.changeNode(targetNode, false);
    return true;
  } catch (err) {
    logger.warn("Lavalink", `changeNode(${player.node?.id} -> ${targetNode.id}) failed; falling back to direct node swap`, err);
    try {
      player.node = targetNode;
      await player.connect();
      return true;
    } catch {
      return false;
    }
  }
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

  let startupRestoreScheduled = false;
  manager.nodeManager.on("connect", (node) => {
    logger.info("Lavalink", `Node "${node.id}" connected (${node.options.host}:${node.options.port})`);
    // Wait briefly so primary nodes (cloud-cratehost / cloud-serenetia) finish their sessionId handshake
    // before Stay247 selects a node on startup!
    if (client.isReady() && !startupRestoreScheduled) {
      startupRestoreScheduled = true;
      setTimeout(() => {
        client.stay247.restoreAllOnStartup().catch((e) => logger.error("Stay247", "Startup restore error", e));
      }, 4500).unref();
    }
  });

  manager.nodeManager.on("reconnecting", (node) => {
    logger.debug("Lavalink", `Node "${node.id}" reconnecting...`);
  });

  manager.nodeManager.on("reconnectinprogress", (node) => {
    logger.debug("Lavalink", `Node "${node.id}" reconnect in progress...`);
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

    // 2. Cloud / Kerit mode: probe cleaner alternate nodes first (before switching!), then multi-node/multi-source failover!
    if (env.isRemoteLavalink && track?.info?.title && !alreadyRetried) {
      const req = (track.requester as TrackRequesterData | undefined) || {
        id: client.user?.id || "0",
        username: "Auto-Failover",
      };

      const altNodes = getHealthyNodesOrderedFromManager(client.lavalink, { excludeNodeId: player.node?.id });

      // Stage 2A: Try loading the exact URL on an alternate healthy node first
      const retryUrl = playableUri || (originalUri && /^https?:\/\//i.test(originalUri) ? originalUri : undefined);
      if (retryUrl && altNodes.length > 0) {
        for (const altNode of altNodes) {
          try {
            const altRes = await altNode.search({ query: retryUrl }, req, false);
            if (!altRes || !altRes.loadType) {
              markNodeRateLimited(altNode.id, 180_000);
              continue;
            }
            const altTrack = altRes.tracks?.[0];
            if (altTrack && altTrack.encoded) {
              logger.info(
                "Lavalink",
                `Switching guild ${player.guildId} from ${player.node?.id} -> ${altNode.id} to replay "${track.info.title}"`
              );
              await switchPlayerNodeSafe(player, altNode);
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
            logger.debug("Lavalink", `Alt-node URL retry on ${altNode.id} failed`, e);
          }
        }
      }

      // Stage 2B: Multi-Node + Multi-Source failover (ytmsearch -> ytsearch -> dzsearch -> scsearch -> jssearch)
      const cleanAuthor =
        track.info.author && !/unknown|topic|vevo|spotify|applemusic/i.test(track.info.author) ? track.info.author : "";
      const cleanTitle = track.info.title
        .replace(/\((?:official|music|lyric|audio|video|hd|hq|4k)[^)]*\)/gi, "")
        .replace(/\[(?:official|music|lyric|audio|video|hd|hq|4k)[^\]]*\]/gi, "")
        .trim();
      const searchQ = cleanAuthor ? `${cleanTitle} ${cleanAuthor}`.trim() : cleanTitle;
      const failedSource = (track.info.sourceName || "").toLowerCase();

      const candidateNodes = [...altNodes, ...(player.node?.connected ? [player.node] : [])];
      const searchPlatforms: Array<"ytmsearch" | "ytsearch" | "dzsearch" | "scsearch" | "jssearch"> =
        failedSource.includes("youtube")
          ? ["dzsearch", "scsearch", "jssearch", "ytmsearch", "ytsearch"]
          : ["ytmsearch", "ytsearch", "dzsearch", "scsearch", "jssearch"];

      logger.info("Lavalink", `Attempting Cloud Multi-Node/Multi-Source failover for "${searchQ}"`);
      for (const candidateNode of candidateNodes) {
        if (isNodeRateLimited(candidateNode.id)) continue;
        const enabledSources = candidateNode.info?.sourceManagers || [];
        for (const src of searchPlatforms) {
          // Don't retry the exact same failing YouTube source on the exact same node
          if (candidateNode.id === player.node?.id && failedSource.includes("youtube") && (src === "ytmsearch" || src === "ytsearch")) {
            continue;
          }
          if (src === "dzsearch" && enabledSources.length > 0 && !enabledSources.includes("deezer")) continue;
          if (src === "scsearch" && enabledSources.length > 0 && !enabledSources.includes("soundcloud")) continue;
          if (src === "jssearch" && enabledSources.length > 0 && !enabledSources.includes("jiosaavn")) continue;
          try {
            const res = await candidateNode.search({ query: searchQ, source: src }, req, false);
            if (!res || !res.loadType) {
              markNodeRateLimited(candidateNode.id, 180_000);
              break;
            }
            const match = res.tracks?.[0];
            if (match && match.encoded) {
              if (candidateNode.id !== player.node?.id) {
                await switchPlayerNodeSafe(player, candidateNode);
              }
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
              logger.info("Lavalink", `Cloud failover succeeded on ${candidateNode.id} via ${src}: "${match.info.title}"`);
              return;
            }
          } catch (e) {
            logger.debug("Lavalink", `Cloud failover ${candidateNode.id}/${src} failed`, e);
          }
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
      logger.info("Lavalink", `Auto-migrating stuck player ${player.guildId} -> ${cleaner.id}`);
      await switchPlayerNodeSafe(player, cleaner);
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
