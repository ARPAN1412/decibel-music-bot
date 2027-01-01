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
 * Heavily penalizes rate-limited/timed-out nodes (HTTP 429/503) and overloaded public nodes.
 * Handles Rust Marian nodes that report lavalinkLoad=0 so secondary nodes don't steal traffic from Cratehost.
 */
export function computeNodeLoadScore(node: LavalinkNode, priorityIndex = 0): number {
  const sysLoad = node.stats?.cpu?.systemLoad ?? 0.25;
  const rawLavaLoad = node.stats?.cpu?.lavalinkLoad ?? 0.1;
  const playing = node.stats?.playingPlayers ?? 0;
  const total = node.stats?.players ?? 0;
  const deficit = node.stats?.frameStats?.deficit ?? 0;
  const nulled = node.stats?.frameStats?.nulled ?? 0;
  // Marian/Rust nodes often report lavalinkLoad=0 even with 50+ playing streams; estimate fair load
  const effectiveLavaLoad = rawLavaLoad === 0 && playing > 3 ? Math.max(sysLoad * 0.65, 0.15) : rawLavaLoad;
  const rateLimitPenalty = isNodeRateLimited(node.id) ? 5000 : 0;
  const overloadPenalty = sysLoad > 0.68 || effectiveLavaLoad > 0.40 ? 350 : 0;

  return (
    rateLimitPenalty +
    overloadPenalty +
    sysLoad * 120 +
    effectiveLavaLoad * 180 +
    playing * 1.8 +
    total * 0.04 +
    (deficit > 0 ? 400 + deficit * 5 : 0) +
    (nulled > 0 ? 300 + nulled * 5 : 0) +
    priorityIndex * 95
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
  return sysLoad > 0.68 || lavaLoad > 0.40 || deficit > 15 || nulled > 15;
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
 * Safely & non-blockingly switches a player to a cleaner/working Lavalink node.
 * Unlike lavalink-client's built-in changeNode(), this NEVER blocks for 20s awaiting DELETE
 * on a timed-out/503 old node and never sends incompatible encoded track blobs across plugins!
 */
export async function switchPlayerNodeSafe(player: Player, targetNode: LavalinkNode): Promise<boolean> {
  if (!isNodeVoiceReady(targetNode)) return false;
  if (player.node?.id === targetNode.id) return true;

  const oldNode = player.node;

  // 1. Clean up old node asynchronously with a strict 1.5s cap (never block on a hung/503 node!)
  if (oldNode && oldNode.connected) {
    await Promise.race([
      oldNode.destroyPlayer(player.guildId).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 1500)),
    ]);
  }

  // 2. Attach player directly to the new healthy node
  player.node = targetNode;

  // 3. Re-sync Discord voice credentials onto the new node cleanly without kicking the bot from VC
  const voice = player.voice;
  if (voice?.endpoint && voice?.sessionId && voice?.token) {
    try {
      await targetNode.updatePlayer({
        guildId: player.guildId,
        noReplace: true,
        playerOptions: {
          voice: {
            token: voice.token,
            endpoint: voice.endpoint,
            sessionId: voice.sessionId,
            ...(voice.channelId ? { channelId: voice.channelId } : {}),
          } as any,
        },
      });
      return true;
    } catch (err) {
      logger.warn("Lavalink", `Voice sync to ${targetNode.id} failed; retrying via player.connect()`, err);
    }
  }

  try {
    await player.connect();
    return true;
  } catch (err) {
    logger.warn("Lavalink", `player.connect() on ${targetNode.id} failed`, err);
    return false;
  }
}

/**
 * Freshly resolves a track directly on a specific Lavalink/NodeLink node so its `encoded` payload is 100%
 * native to that node's plugins. Supports `excludeIds` & `skipDirectUrl` so a broken video/stream ID
 * that failed at 0s is NEVER re-played in a loop — it automatically picks a different working video/source!
 */
export async function resolveTrackFreshOnNode(
  node: LavalinkNode,
  track: Track | UnresolvedTrack,
  requester: TrackRequesterData,
  opts?: { excludeIds?: Set<string>; skipDirectUrl?: boolean; preferAltYoutube?: boolean }
): Promise<Track | null> {
  if (!isNodeVoiceReady(node)) return null;
  const userData = (track.userData as Record<string, unknown> | undefined) || {};
  const originalUri = userData.originalUri as string | undefined;
  const trackUri = track.info?.uri;
  const excludeIds = opts?.excludeIds;

  const isExcluded = (candidate: Track | UnresolvedTrack | undefined): boolean => {
    if (!candidate || !excludeIds || excludeIds.size === 0) return false;
    const id = candidate.info?.identifier;
    const uri = candidate.info?.uri;
    return Boolean((id && excludeIds.has(id)) || (uri && excludeIds.has(uri)));
  };

  // 1. Try direct URL first (ONLY when migrating to a different node or refreshing a mid-song drop — NEVER re-play a 0s-broken URL on the same node!)
  if (!opts?.skipDirectUrl) {
    const urlsToTry = [
      ...new Set(
        [trackUri, originalUri].filter(
          (u): u is string => Boolean(u && /^https?:\/\//i.test(u) && !u.includes("127.0.0.1"))
        )
      ),
    ];
    for (const url of urlsToTry) {
      if (excludeIds?.has(url)) continue;
      try {
        const res = await node.search({ query: url }, requester, false);
        if (!res || !res.loadType) {
          markNodeRateLimited(node.id, 180_000);
          return null;
        }
        const match = (res.tracks || []).find((t) => "encoded" in t && Boolean(t.encoded) && !isExcluded(t));
        if (match && "encoded" in match && match.encoded) {
          return match as Track;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/429|503|timeout|aborted|fetch failed/i.test(msg)) {
          markNodeRateLimited(node.id, 180_000);
          return null;
        }
      }
    }
  }

  // 2. Search by clean title + artist across supported sources, picking the FIRST non-excluded playable match!
  const rawTitle = track.info?.title || "";
  if (!rawTitle) return null;
  const cleanAuthor =
    track.info?.author && !/unknown|topic|vevo|spotify|applemusic/i.test(track.info.author) ? track.info.author : "";
  const cleanTitle = rawTitle
    .replace(/\((?:official|music|lyric|audio|video|hd|hq|4k)[^)]*\)/gi, "")
    .replace(/\[(?:official|music|lyric|audio|video|hd|hq|4k)[^\]]*\]/gi, "")
    .trim();
  const searchQ = cleanAuthor ? `${cleanTitle} ${cleanAuthor}`.trim() : cleanTitle;
  const enabledSources = node.info?.sourceManagers || [];

  // When a ytmsearch Topic track or Spotify mirror failed at 0s, prefer standard `ytsearch` (Official Video) FIRST!
  const searchOrder: ReadonlyArray<"ytsearch" | "ytmsearch" | "dzsearch" | "scsearch" | "jssearch"> = opts?.preferAltYoutube
    ? ["ytsearch", "ytmsearch", "dzsearch", "scsearch", "jssearch"]
    : ["ytmsearch", "ytsearch", "dzsearch", "scsearch", "jssearch"];

  for (const src of searchOrder) {
    if ((src === "ytmsearch" || src === "ytsearch") && enabledSources.length > 0 && !enabledSources.includes("youtube")) continue;
    if (src === "dzsearch" && enabledSources.length > 0 && !enabledSources.includes("deezer")) continue;
    if (src === "scsearch" && enabledSources.length > 0 && !enabledSources.includes("soundcloud")) continue;
    if (src === "jssearch" && enabledSources.length > 0 && !enabledSources.includes("jiosaavn")) continue;
    try {
      const res = await node.search({ query: searchQ, source: src }, requester, false);
      if (!res || !res.loadType) {
        markNodeRateLimited(node.id, 180_000);
        return null;
      }
      const match = (res.tracks || []).find((t) => "encoded" in t && Boolean(t.encoded) && !isExcluded(t));
      if (match && "encoded" in match && match.encoded) {
        return match as Track;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/429|503|timeout|aborted|fetch failed/i.test(msg)) {
        markNodeRateLimited(node.id, 180_000);
        return null;
      }
    }
  }

  return null;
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
    logger.warn(
      "Lavalink",
      `Track error in guild ${player.guildId} on ${player.node?.id}: ${track?.info?.title} [src=${track?.info?.sourceName} id=${track?.info?.identifier}] — ${errMsg}`
    );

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

    // 2. Cloud / Render mode:
    //    - If failed mid-song (>5s), refresh stream on same clean node first, then failover to alternate node at exact timestamp!
    //    - If failed at 0s, NEVER replay the exact same broken track ID on the same node: try alternate node first,
    //      or search for a DIFFERENT working video/source ID (skipDirectUrl + excludeIds)!
    const retryCount = Number(userData.cloudFailoverCount || (userData.cloudFailover ? 1 : 0));
    if (env.isRemoteLavalink && track?.info?.title && retryCount < 3) {
      const req = (track.requester as TrackRequesterData | undefined) || {
        id: client.user?.id || "0",
        username: "Auto-Failover",
      };
      const resumePos =
        !track.info.isStream && track.info.isSeekable && (player.position || 0) > 5_000
          ? Math.max(0, player.position - 1500)
          : 0;

      const failedIds = new Set<string>(
        String(userData.failedIds || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      );
      if (track.info.identifier) failedIds.add(track.info.identifier);
      if (track.info.uri) failedIds.add(track.info.uri);

      const altNodes = getHealthyNodesOrderedFromManager(client.lavalink, { excludeNodeId: player.node?.id });
      const candidateNodes: LavalinkNode[] =
        resumePos > 0 && isNodeVoiceReady(player.node) && !isNodeRateLimited(player.node.id) && retryCount === 0
          ? [player.node, ...altNodes]
          : [...altNodes, ...(isNodeVoiceReady(player.node) ? [player.node] : [])];

      for (const candidateNode of candidateNodes) {
        const sameNodeAtZero = candidateNode.id === player.node?.id && resumePos === 0;
        const fresh = await resolveTrackFreshOnNode(candidateNode, track, req, {
          excludeIds: sameNodeAtZero ? failedIds : undefined,
          skipDirectUrl: sameNodeAtZero,
          preferAltYoutube: sameNodeAtZero || retryCount > 0,
        });
        if (!fresh) continue;

        if (candidateNode.id !== player.node?.id) {
          logger.info(
            "Lavalink",
            `Switching guild ${player.guildId} from ${player.node?.id} -> ${candidateNode.id} to play "${track.info.title}" at ${Math.round(resumePos / 1000)}s`
          );
          await switchPlayerNodeSafe(player, candidateNode);
        } else {
          logger.info(
            "Lavalink",
            `Switching stream on ${candidateNode.id} for "${track.info.title}" -> [src=${fresh.info.sourceName} id=${fresh.info.identifier}] at ${Math.round(resumePos / 1000)}s`
          );
        }

        if (track.info.title) fresh.info.title = track.info.title;
        if (track.info.author) fresh.info.author = track.info.author;
        if (track.info.artworkUrl) fresh.info.artworkUrl = track.info.artworkUrl;
        fresh.userData = {
          ...(fresh.userData || {}),
          ...(originalUri ? { originalUri } : {}),
          ...(userData.displaySource ? { displaySource: String(userData.displaySource) } : {}),
          cloudFailover: "1",
          cloudFailoverCount: String(retryCount + 1),
          failedIds: [...failedIds].slice(-8).join(","),
        };

        try {
          await player.play({
            clientTrack: fresh,
            ...(resumePos > 0 ? { position: resumePos } : {}),
            noReplace: false,
          });
          logger.info(
            "Lavalink",
            `Auto-recovered "${fresh.info.title}" on ${candidateNode.id} [src=${fresh.info.sourceName} id=${fresh.info.identifier}] (pos=${Math.round(resumePos / 1000)}s)`
          );
          return;
        } catch (playErr) {
          logger.warn("Lavalink", `Recovery play() failed on ${candidateNode.id}`, playErr);
          markNodeRateLimited(candidateNode.id, 180_000);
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
    const stuckTrack = track || player.queue.current;
    const stuckNodeId = player.node?.id || "unknown";
    const resumePos =
      stuckTrack && !stuckTrack.info?.isStream && stuckTrack.info?.isSeekable && (player.position || 0) > 3_000
        ? Math.max(0, player.position - 1500)
        : 0;
    logger.warn(
      "Lavalink",
      `Track stuck in guild ${player.guildId} on ${stuckNodeId}: ${stuckTrack?.info?.title} (${payload.thresholdMs}ms at ${Math.round(resumePos / 1000)}s)`
    );

    if (!stuckTrack) return;
    const userData = (stuckTrack.userData as Record<string, unknown> | undefined) || {};
    const stuckCount = Number(userData.stuckRecoveredCount || 0);
    if (stuckCount >= 2) return;

    if (player.node?.id) {
      markNodeRateLimited(player.node.id, 120_000);
    }

    const req = (stuckTrack.requester as TrackRequesterData | undefined) || {
      id: client.user?.id || "0",
      username: "Auto-Recovery",
    };

    // Prefer an alternate healthy node first, falling back to refreshing on the current node
    const candidates = [
      ...getHealthyNodesOrderedFromManager(client.lavalink, { excludeNodeId: player.node?.id }),
      ...(isNodeVoiceReady(player.node) ? [player.node] : []),
    ];

    for (const targetNode of candidates) {
      const fresh = await resolveTrackFreshOnNode(targetNode, stuckTrack, req);
      if (!fresh) continue;

      if (targetNode.id !== player.node?.id) {
        logger.info("Lavalink", `Auto-migrating stuck player ${player.guildId} ${stuckNodeId} -> ${targetNode.id} (pos=${Math.round(resumePos / 1000)}s)`);
        await switchPlayerNodeSafe(player, targetNode);
      }

      if (stuckTrack.info?.title) fresh.info.title = stuckTrack.info.title;
      if (stuckTrack.info?.author) fresh.info.author = stuckTrack.info.author;
      if (stuckTrack.info?.artworkUrl) fresh.info.artworkUrl = stuckTrack.info.artworkUrl;
      fresh.userData = {
        ...(fresh.userData || {}),
        ...(userData.originalUri ? { originalUri: String(userData.originalUri) } : {}),
        ...(userData.displaySource ? { displaySource: String(userData.displaySource) } : {}),
        stuckRecoveredCount: String(stuckCount + 1),
      };

      try {
        await player.play({
          clientTrack: fresh,
          ...(resumePos > 0 ? { position: resumePos } : {}),
          noReplace: false,
        });
        logger.info("Lavalink", `Resumed stuck track "${fresh.info.title}" smoothly on ${targetNode.id} at ${Math.round(resumePos / 1000)}s`);
        return;
      } catch (err) {
        logger.warn("Lavalink", `trackStuck recovery play() failed on ${targetNode.id}`, err);
        markNodeRateLimited(targetNode.id, 180_000);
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
    const level = payload.code === 1000 || payload.code === 4014 ? "debug" : "warn";
    logger[level]("Lavalink", `Voice socket closed in guild ${player.guildId} on ${player.node?.id}: code=${payload.code} reason=${payload.reason}`);
    if (payload.code === 4017) {
      logger.error(
        "Lavalink",
        "Voice close code 4017 (DAVE E2EE rejected)! Verify Lavalink v4.3.0+ is running with libdave native library."
      );
    }
    // If Discord unexpectedly dropped the voice socket mid-song (4006/4009/4015/1006), verify/resume playback shortly!
    if ([1006, 4006, 4009, 4015].includes(payload.code) && player.queue.current && !player.paused) {
      const current = player.queue.current;
      const resumePos = !current.info.isStream && current.info.isSeekable ? Math.max(0, player.position || 0) : 0;
      setTimeout(async () => {
        try {
          const livePlayer = client.lavalink.getPlayer(player.guildId);
          if (!livePlayer || livePlayer.playing || livePlayer.paused) return;
          if (livePlayer.queue.current?.info.identifier !== current.info.identifier) return;
          logger.info("Lavalink", `Resuming track "${current.info.title}" after voice socket close (${payload.code}) at ${Math.round(resumePos / 1000)}s`);
          await livePlayer.connect().catch(() => {});
          await livePlayer.play({
            clientTrack: current,
            ...(resumePos > 0 ? { position: resumePos } : {}),
            noReplace: false,
          }).catch(() => {});
        } catch {
          // ignore
        }
      }, 2500).unref();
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
