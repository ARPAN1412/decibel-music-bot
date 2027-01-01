import { ChannelType, PermissionFlagsBits, type TextBasedChannel, type VoiceBasedChannel, type VoiceState } from "discord.js";
import type { Player } from "lavalink-client";
import { RADIO_STATIONS } from "../config/constants.js";
import type { Idle247Mode, Stay247Config } from "../database/db.js";
import { createWarnEmbed } from "../utils/embeds.js";
import { logger } from "../utils/logger.js";
import { countHumanListeners } from "../utils/permissions.js";
import { enqueueMusic } from "./UniversalResolver.js";
import { isNodeVoiceReady, pickHealthyNode, switchPlayerNodeSafe } from "./LavalinkManager.js";
import type { DecibelClient } from "../types/bot.js";

export interface Stay247RuntimeStats {
  connectedSince: number | null;
  reconnectCount: number;
  lastReconnectAt: number | null;
  pausedByEmptyChannel: boolean;
  backoffAttempt: number;
  suspendedReason: string | null;
}

const BACKOFF_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

/**
 * True 24/7 Permanent Voice Channel Engine.
 * Guarantees the bot NEVER leaves a 24/7-enabled voice channel:
 * - Survives queue end, /stop, empty VC, disconnects/kicks, Discord voice-region drops,
 *   Lavalink restarts, and full bot reboots.
 */
export class Stay247Manager {
  private watchdogTimer: NodeJS.Timeout | null = null;
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly runtimeStats = new Map<string, Stay247RuntimeStats>();
  private readonly joiningLocks = new Set<string>();
  private booted = false;

  constructor(private readonly client: DecibelClient) {}

  private ensureStats(guildId: string): Stay247RuntimeStats {
    let stats = this.runtimeStats.get(guildId);
    if (!stats) {
      stats = {
        connectedSince: null,
        reconnectCount: 0,
        lastReconnectAt: null,
        pausedByEmptyChannel: false,
        backoffAttempt: 0,
        suspendedReason: null,
      };
      this.runtimeStats.set(guildId, stats);
    }
    return stats;
  }

  getRuntimeStats(guildId: string): Stay247RuntimeStats {
    return this.ensureStats(guildId);
  }

  isEnabled(guildId: string): boolean {
    return Boolean(this.client.db.get247Config(guildId)?.enabled);
  }

  /**
   * Starts periodic 30s health watchdog + triggers initial boot restoration.
   */
  startWatchdog(): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      this.runWatchdogSweep().catch((err) => logger.error("Stay247", "Watchdog sweep error", err));
    }, 30_000);
    this.watchdogTimer.unref();
  }

  stop(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
  }

  /**
   * Called once both Discord Gateway and Lavalink Node are ready.
   * Restores all 24/7 voice sessions from SQLite in rate-limit-safe 1.2s batches.
   */
  async restoreAllOnStartup(): Promise<void> {
    if (this.booted) return;
    if (!this.client.isReady() || !this.hasUsableLavalinkNode()) return;
    this.booted = true;

    this.startWatchdog();
    const configs = this.client.db.getAllEnabled247Configs();
    if (configs.length === 0) {
      logger.info("Stay247", "No persisted 24/7 voice sessions to restore.");
      return;
    }

    logger.info("Stay247", `Restoring ${configs.length} persisted 24/7 voice session(s)...`);
    for (const cfg of configs) {
      try {
        await this.ensureConnected(cfg, "startup");
      } catch (err) {
        logger.warn("Stay247", `Failed initial 24/7 restore for guild ${cfg.guildId}`, err);
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  async handleNodeReconnect(): Promise<void> {
    const configs = this.client.db.getAllEnabled247Configs();
    if (configs.length === 0) return;

    logger.info("Stay247", `Lavalink reconnected — verifying ${configs.length} 24/7 session(s)...`);
    for (const cfg of configs) {
      this.ensureStats(cfg.guildId).suspendedReason = null;
      await this.ensureConnected(cfg, "node_reconnect").catch((err) =>
        logger.warn("Stay247", `Node reconnect restore failed for guild ${cfg.guildId}`, err)
      );
      await new Promise((r) => setTimeout(r, 800));
    }
  }

  async enable(params: {
    guildId: string;
    voiceChannelId: string;
    textChannelId: string | null;
    idleMode?: Idle247Mode;
    radioStation?: string;
    lockChannel?: boolean;
    pauseWhenEmpty?: boolean;
    autoRejoin?: boolean;
    updatedBy: string;
  }): Promise<Stay247Config> {
    const existing = this.client.db.get247Config(params.guildId);
    const cfg: Stay247Config = {
      guildId: params.guildId,
      enabled: true,
      voiceChannelId: params.voiceChannelId,
      textChannelId: params.textChannelId ?? existing?.textChannelId ?? null,
      idleMode: params.idleMode ?? existing?.idleMode ?? "silent",
      radioStation: params.radioStation ?? existing?.radioStation ?? "lofi",
      pauseWhenEmpty: params.pauseWhenEmpty ?? existing?.pauseWhenEmpty ?? false,
      lockChannel: params.lockChannel ?? existing?.lockChannel ?? true,
      autoRejoin: params.autoRejoin ?? existing?.autoRejoin ?? true,
      updatedBy: params.updatedBy,
      updatedAt: Date.now(),
    };

    this.client.db.upsert247Config(cfg);

    // Clear any pending idle disconnect timer
    const idleTimer = this.client.idleTimers.get(params.guildId);
    if (idleTimer) {
      clearTimeout(idleTimer);
      this.client.idleTimers.delete(params.guildId);
    }

    const stats = this.ensureStats(params.guildId);
    stats.suspendedReason = null;
    stats.backoffAttempt = 0;

    await this.ensureConnected(cfg, "manual_enable");

    const player = this.client.lavalink.getPlayer(params.guildId);
    if (player && cfg.idleMode === "autoplay") {
      player.setData("autoplay", true);
    }
    if (player && !player.playing && !player.paused) {
      await this.applyIdleMode(player, cfg);
    }
    await this.client.controller.refresh(params.guildId);

    return cfg;
  }

  async disable(guildId: string, updatedBy: string, disconnectIfIdle = true): Promise<void> {
    this.client.db.disable247(guildId, updatedBy);
    this.clearRetry(guildId);
    this.runtimeStats.delete(guildId);

    const player = this.client.lavalink.getPlayer(guildId);
    if (player) {
      if (disconnectIfIdle && !player.playing && !player.paused) {
        await player.destroy("247_disabled");
      } else {
        await this.client.controller.refresh(guildId);
      }
    }
  }

  async updateConfig(
    guildId: string,
    patch: Partial<Pick<Stay247Config, "idleMode" | "radioStation" | "pauseWhenEmpty" | "lockChannel" | "autoRejoin" | "voiceChannelId" | "textChannelId">>,
    updatedBy: string
  ): Promise<Stay247Config | null> {
    const existing = this.client.db.get247Config(guildId);
    if (!existing) return null;

    const next: Stay247Config = {
      ...existing,
      ...patch,
      updatedBy,
      updatedAt: Date.now(),
    };
    this.client.db.upsert247Config(next);

    const player = this.client.lavalink.getPlayer(guildId);
    if (player && next.enabled) {
      if (next.idleMode === "autoplay") {
        player.setData("autoplay", true);
      }
      if (!player.playing && !player.paused) {
        await this.applyIdleMode(player, next);
      }
      await this.client.controller.refresh(guildId);
    }

    return next;
  }

  /**
   * Called whenever a guild's queue finishes or /stop is executed.
   */
  async handleQueueEnd(player: Player): Promise<void> {
    const cfg = this.client.db.get247Config(player.guildId);
    if (cfg?.enabled) {
      logger.debug("Stay247", `Queue ended in 24/7 guild ${player.guildId} — keeping VC alive (${cfg.idleMode})`);
      await this.applyIdleMode(player, cfg);
      await this.client.controller.refresh(player.guildId);
      return;
    }

    // Standard non-24/7 behavior: schedule clean idle disconnect
    this.scheduleIdleDisconnect(player.guildId);
    await this.client.controller.refresh(player.guildId);
  }

  scheduleIdleDisconnect(guildId: string): void {
    if (this.isEnabled(guildId)) return;

    const existing = this.client.idleTimers.get(guildId);
    if (existing) clearTimeout(existing);

    const settings = this.client.db.getGuildSettings(guildId);
    const delayMs = Math.max(15, settings.idleDisconnectSeconds) * 1000;

    const timer = setTimeout(async () => {
      this.client.idleTimers.delete(guildId);
      if (this.isEnabled(guildId)) return;

      const player = this.client.lavalink.getPlayer(guildId);
      if (!player) return;
      if (player.playing || player.queue.tracks.length > 0) return;

      logger.info("IdleTimer", `Disconnecting idle player in guild ${guildId}`);
      await player.destroy("idle_timeout").catch(() => {});
    }, delayMs);

    timer.unref();
    this.client.idleTimers.set(guildId, timer);
  }

  /**
   * Handles Discord VoiceStateUpdate events for both the bot and human listeners.
   */
  async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): Promise<void> {
    const guildId = newState.guild.id;
    const botId = this.client.user?.id;
    if (!botId) return;

    const cfg = this.client.db.get247Config(guildId);
    const player = this.client.lavalink.getPlayer(guildId);

    // Case 1: The bot itself changed voice state
    if (newState.id === botId) {
      // Bot was disconnected/kicked from voice!
      if (oldState.channelId && !newState.channelId) {
        if (cfg?.enabled && cfg.autoRejoin) {
          logger.warn("Stay247", `Bot disconnected from VC in 24/7 guild ${guildId}; scheduling auto-rejoin`);
          this.scheduleReconnect(cfg, "kicked_or_disconnected");
        }
        return;
      }

      // Bot was moved to another voice channel
      if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
        if (cfg?.enabled) {
          if (cfg.lockChannel && newState.channelId !== cfg.voiceChannelId) {
            logger.info("Stay247", `Channel lock active in ${guildId}; snapping back to VC ${cfg.voiceChannelId}`);
            this.scheduleReconnect(cfg, "channel_lock_snapback", 1500);
          } else if (!cfg.lockChannel) {
            // Follow moderator move & persist new VC
            this.client.db.upsert247Config({
              ...cfg,
              voiceChannelId: newState.channelId,
              updatedAt: Date.now(),
            });
            if (player) player.voiceChannelId = newState.channelId;
            await this.client.controller.refresh(guildId);
          }
        }
        return;
      }

      // Bot joined a channel -> record connected timestamp & handle Stage unsuppress
      if (newState.channelId) {
        const stats = this.ensureStats(guildId);
        if (!stats.connectedSince) stats.connectedSince = Date.now();
        stats.backoffAttempt = 0;
        await this.ensureStageSpeakable(guildId, newState.channelId);
      }
      return;
    }

    // Case 2: A human joined or left the bot's voice channel
    if (newState.member?.user.bot) return;
    const botVcId = newState.guild.members.me?.voice.channelId || player?.voiceChannelId;
    if (!botVcId) return;

    const affectedBotChannel = oldState.channelId === botVcId || newState.channelId === botVcId;
    if (!affectedBotChannel) return;

    const vc = newState.guild.channels.cache.get(botVcId) as VoiceBasedChannel | undefined;
    if (!vc || !vc.isVoiceBased()) return;

    const humans = countHumanListeners(vc);

    if (humans === 0) {
      if (cfg?.enabled) {
        // TRUE 24/7: NEVER disconnect when VC is empty!
        if (cfg.pauseWhenEmpty && player && player.playing && !player.paused) {
          await player.pause().catch(() => {});
          this.ensureStats(guildId).pausedByEmptyChannel = true;
          await this.client.controller.refresh(guildId);
          logger.debug("Stay247", `VC empty in 24/7 guild ${guildId}: paused audio in-place (staying connected)`);
        }
      } else if (player) {
        // Non-24/7: pause & schedule idle disconnect
        if (player.playing && !player.paused) {
          await player.pause().catch(() => {});
          this.ensureStats(guildId).pausedByEmptyChannel = true;
        }
        this.scheduleIdleDisconnect(guildId);
      }
    } else if (humans > 0) {
      // Someone joined! Cancel idle timer & auto-resume if auto-paused
      const idleTimer = this.client.idleTimers.get(guildId);
      if (idleTimer) {
        clearTimeout(idleTimer);
        this.client.idleTimers.delete(guildId);
      }
      const stats = this.ensureStats(guildId);
      if (stats.pausedByEmptyChannel && player && player.paused) {
        stats.pausedByEmptyChannel = false;
        await player.resume().catch(() => {});
        await this.client.controller.refresh(guildId);
        logger.debug("Stay247", `Human rejoined VC in guild ${guildId}: auto-resumed playback`);
      }
    }
  }

  /**
   * Periodic 30-second health sweep verifying every 24/7 guild is still seated in its VC.
   */
  private async runWatchdogSweep(): Promise<void> {
    if (!this.client.isReady() || !this.hasUsableLavalinkNode()) return;

    const configs = this.client.db.getAllEnabled247Configs();
    for (const cfg of configs) {
      if (!cfg.autoRejoin) continue;
      const stats = this.ensureStats(cfg.guildId);
      if (stats.suspendedReason) continue;

      const guild = this.client.guilds.cache.get(cfg.guildId);
      if (!guild) continue;

      const meVcId = guild.members.me?.voice.channelId;
      const player = this.client.lavalink.getPlayer(cfg.guildId);

      // Never disrupt an actively playing song unless Discord actually disconnected/moved the bot!
      const inTargetVc = Boolean(meVcId && (!cfg.lockChannel || meVcId === cfg.voiceChannelId));
      const nodeHealthy = Boolean(player && isNodeVoiceReady(player.node));

      // NOTE: Do NOT check `!player.connected` when Discord already shows the bot seated in the target VC —
      // some Lavalink nodes (e.g. Rust Marian) leave player.connected=false while idle, which caused 30s rejoin loops!
      const needsRejoin = !inTargetVc || !player || !nodeHealthy;

      if (needsRejoin && !this.retryTimers.has(cfg.guildId)) {
        logger.info("Stay247", `Watchdog detected dropped VC/node in guild ${cfg.guildId} (inTargetVc=${inTargetVc}, nodeHealthy=${nodeHealthy}); rejoining...`);
        await this.ensureConnected(cfg, "watchdog").catch((err) => {
          logger.warn("Stay247", `Watchdog rejoin failed for ${cfg.guildId}`, err);
          this.scheduleReconnect(cfg, "watchdog_retry");
        });
      }
    }
  }

  private scheduleReconnect(cfg: Stay247Config, reason: string, overrideDelayMs?: number): void {
    this.clearRetry(cfg.guildId);
    const stats = this.ensureStats(cfg.guildId);
    const delay =
      overrideDelayMs ?? BACKOFF_DELAYS_MS[Math.min(stats.backoffAttempt, BACKOFF_DELAYS_MS.length - 1)];

    const timer = setTimeout(async () => {
      this.retryTimers.delete(cfg.guildId);
      const latest = this.client.db.get247Config(cfg.guildId);
      if (!latest?.enabled || !latest.autoRejoin) return;

      try {
        await this.ensureConnected(latest, reason);
      } catch (err) {
        stats.backoffAttempt = Math.min(stats.backoffAttempt + 1, BACKOFF_DELAYS_MS.length - 1);
        logger.warn("Stay247", `Reconnect attempt #${stats.backoffAttempt} failed for ${cfg.guildId}`, err);
        this.scheduleReconnect(latest, `${reason}_retry`);
      }
    }, delay);

    timer.unref();
    this.retryTimers.set(cfg.guildId, timer);
  }

  private clearRetry(guildId: string): void {
    const existing = this.retryTimers.get(guildId);
    if (existing) {
      clearTimeout(existing);
      this.retryTimers.delete(guildId);
    }
  }

  async ensureConnected(cfg: Stay247Config, reason: string): Promise<Player | null> {
    if (this.joiningLocks.has(cfg.guildId)) return this.client.lavalink.getPlayer(cfg.guildId) ?? null;
    this.joiningLocks.add(cfg.guildId);

    try {
      if (!this.hasUsableLavalinkNode()) {
        throw new Error("No connected Lavalink node available yet.");
      }

      const guild = this.client.guilds.cache.get(cfg.guildId);
      if (!guild) {
        await this.suspendWithNotice(cfg, "Bot is no longer in this server.");
        return null;
      }

      const channel =
        guild.channels.cache.get(cfg.voiceChannelId) ??
        (await guild.channels.fetch(cfg.voiceChannelId).catch(() => null));

      if (!channel || !channel.isVoiceBased()) {
        await this.suspendWithNotice(cfg, "The configured 24/7 voice channel was deleted or is no longer accessible.");
        return null;
      }

      const me = guild.members.me;
      if (me) {
        const perms = channel.permissionsFor(me);
        if (!perms?.has(PermissionFlagsBits.ViewChannel) || !perms?.has(PermissionFlagsBits.Connect)) {
          await this.suspendWithNotice(
            cfg,
            `I lost **View Channel / Connect** permissions for <#${cfg.voiceChannelId}>. Grant permission and run \`/247 on\` again.`
          );
          return null;
        }
      }

      const healthyNode = pickHealthyNode(this.client);
      if (!healthyNode) {
        throw new Error("No ready Lavalink node available yet.");
      }

      const settings = this.client.db.getGuildSettings(cfg.guildId);
      let player = this.client.lavalink.getPlayer(cfg.guildId);

      if (!player) {
        player = this.client.lavalink.createPlayer({
          guildId: cfg.guildId,
          voiceChannelId: cfg.voiceChannelId,
          textChannelId: cfg.textChannelId ?? undefined,
          node: healthyNode,
          selfDeaf: true,
          selfMute: false,
          volume: settings.defaultVolume,
          instaUpdateFiltersFix: false,
        });
      } else {
        if (!isNodeVoiceReady(player.node)) {
          await switchPlayerNodeSafe(player, healthyNode);
        }
        if (player.voiceChannelId !== cfg.voiceChannelId) {
          await player.changeVoiceState({ voiceChannelId: cfg.voiceChannelId, selfDeaf: true });
        }
        if (cfg.textChannelId && !player.textChannelId) {
          player.textChannelId = cfg.textChannelId;
        }
      }

      if (!player.connected || guild.members.me?.voice.channelId !== cfg.voiceChannelId) {
        await player.connect();
      }

      await this.ensureStageSpeakable(cfg.guildId, cfg.voiceChannelId);

      const stats = this.ensureStats(cfg.guildId);
      if (reason !== "manual_enable") {
        stats.reconnectCount += 1;
        stats.lastReconnectAt = Date.now();
      }
      if (!stats.connectedSince) stats.connectedSince = Date.now();
      stats.backoffAttempt = 0;
      stats.suspendedReason = null;

      logger.info("Stay247", `Connected & locked 24/7 VC ${cfg.voiceChannelId} in guild ${cfg.guildId} (${reason})`);

      // If a track was actively playing OR tracks are waiting in the queue after an unexpected VC drop, resume/start immediately!
      if (
        (reason === "kicked_or_disconnected" || reason === "watchdog" || reason === "node_reconnect") &&
        !player.playing &&
        !player.paused
      ) {
        if (player.queue.current) {
          const cur = player.queue.current;
          const resumePos = !cur.info.isStream && cur.info.isSeekable ? Math.max(0, player.position || 0) : 0;
          logger.info("Stay247", `Resuming interrupted track "${cur.info.title}" at ${Math.round(resumePos / 1000)}s after ${reason}`);
          await Promise.resolve(
            player.play({ clientTrack: cur, ...(resumePos > 0 ? { position: resumePos } : {}), noReplace: false })
          ).catch((err: unknown) => logger.warn("Stay247", "Failed resuming interrupted track after rejoin", err));
        } else if (player.queue.tracks.length > 0) {
          logger.info("Stay247", `Starting ${player.queue.tracks.length} queued track(s) after ${reason}`);
          await Promise.resolve(player.play()).catch((err: unknown) =>
            logger.warn("Stay247", "Failed starting queued tracks after rejoin", err)
          );
        }
      }

      // On startup/reconnect, if idle radio mode is configured and nothing is playing, resume radio
      if ((reason === "startup" || reason === "node_reconnect") && !player.playing && !player.paused) {
        await this.applyIdleMode(player, cfg);
      }
      await this.client.controller.refresh(cfg.guildId);

      return player;
    } finally {
      this.joiningLocks.delete(cfg.guildId);
    }
  }

  async ensureStageSpeakable(guildId: string, voiceChannelId: string): Promise<void> {
    try {
      const guild = this.client.guilds.cache.get(guildId);
      const ch = guild?.channels.cache.get(voiceChannelId);
      if (ch?.type === ChannelType.GuildStageVoice) {
        const me = guild?.members.me;
        if (me?.voice.suppress) {
          await me.voice.setSuppressed(false).catch(() => me.voice.setRequestToSpeak(true).catch(() => {}));
        }
      }
    } catch {
      // Non-fatal
    }
  }

  private async applyIdleMode(player: Player, cfg: Stay247Config): Promise<void> {
    if (cfg.idleMode === "autoplay") {
      player.setData("autoplay", true);
      return;
    }

    if (cfg.idleMode === "radio") {
      const station =
        RADIO_STATIONS.find((s) => s.id === cfg.radioStation) ||
        RADIO_STATIONS[0];
      const streamUrl = /^https?:\/\//i.test(cfg.radioStation) ? cfg.radioStation : station.url;
      const stationLabel = /^https?:\/\//i.test(cfg.radioStation) ? "Custom 24/7 Radio" : station.name;

      // Avoid infinite loop if radio itself just errored within 10s
      const lastRadioAttempt = player.getData<number>("last247RadioAttempt") || 0;
      if (Date.now() - lastRadioAttempt < 12_000) return;
      player.setData("last247RadioAttempt", Date.now());

      await enqueueMusic(this.client, {
        guildId: cfg.guildId,
        voiceChannelId: cfg.voiceChannelId,
        textChannelId: cfg.textChannelId || player.textChannelId || "",
        query: streamUrl,
        requester: {
          id: this.client.user?.id || "0",
          username: stationLabel,
          isRadio: true,
        },
      }).catch((err) => logger.warn("Stay247", `24/7 radio fallback failed in ${cfg.guildId}`, err));
    }
  }

  private async suspendWithNotice(cfg: Stay247Config, reason: string): Promise<void> {
    const stats = this.ensureStats(cfg.guildId);
    if (stats.suspendedReason === reason) return;
    stats.suspendedReason = reason;
    this.clearRetry(cfg.guildId);
    logger.warn("Stay247", `Suspended 24/7 auto-rejoin for guild ${cfg.guildId}: ${reason}`);

    if (!cfg.textChannelId) return;
    try {
      const ch = await this.client.channels.fetch(cfg.textChannelId);
      if (ch && ch.isTextBased() && "send" in ch) {
        await (ch as TextBasedChannel & { send: Function }).send({
          embeds: [createWarnEmbed(`**24/7 Mode Paused:** ${reason}`, "24/7 Voice Watchdog")],
        });
      }
    } catch {
      // Ignore if text channel is also inaccessible
    }
  }

  private hasUsableLavalinkNode(): boolean {
    return Boolean(pickHealthyNode(this.client));
  }
}
