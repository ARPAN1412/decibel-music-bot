import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
  type Message,
  type MessageEditOptions,
  type TextBasedChannel,
} from "discord.js";
import type { Player, Track } from "lavalink-client";
import { COLORS, EMOJI } from "../config/constants.js";
import {
  detectSourceBadge,
  formatDuration,
  renderProgressBar,
  truncate,
} from "../utils/format.js";
import { formatTrackLink, getRequesterMention } from "../utils/embeds.js";
import { FILTER_PRESETS, getActiveFilterSummary } from "./FilterPresets.js";
import { logger } from "../utils/logger.js";
import type { DecibelClient } from "../types/bot.js";

export interface ControllerPayload {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[];
}

export const CTRL_ID = {
  PREV: "ctrl:prev",
  PLAY_PAUSE: "ctrl:playpause",
  SKIP: "ctrl:skip",
  STOP: "ctrl:stop",
  SHUFFLE: "ctrl:shuffle",
  LOOP: "ctrl:loop",
  VOL_DOWN: "ctrl:voldown",
  VOL_UP: "ctrl:volup",
  AUTOPLAY: "ctrl:autoplay",
  QUEUE: "ctrl:queue",
  REWIND: "ctrl:rewind",
  FORWARD: "ctrl:forward",
  LYRICS: "ctrl:lyrics",
  SAVE: "ctrl:save",
  ADD_MODAL: "ctrl:addmodal",
  FILTER_SELECT: "ctrl:filter",
} as const;

export class ControllerManager {
  /** Non-request-channel live controller messages: guildId -> { channelId, messageId } */
  private readonly activeMessages = new Map<string, { channelId: string; messageId: string }>();
  /** Periodic live timestamp refresh timers per guild */
  private readonly refreshTimers = new Map<string, NodeJS.Timeout>();
  /** In-flight refresh locks */
  private readonly refreshing = new Set<string>();

  constructor(private readonly client: DecibelClient) {}

  /**
   * Builds the full interactive Music Controller (Now Playing OR 24/7 Standby / Request Idle).
   */
  buildControllerPayload(guildId: string, player?: Player | null): ControllerPayload {
    const stay247 = this.client.db.get247Config(guildId);
    const current = player?.queue.current ?? null;

    if (!player || !current) {
      return this.buildIdlePayload(guildId, player ?? null, stay247);
    }

    const customSource = (current.userData as Record<string, unknown> | undefined)?.displaySource as string | undefined;
    const customUri = (current.userData as Record<string, unknown> | undefined)?.originalUri as string | undefined;
    const badge = detectSourceBadge(customSource || current.info.sourceName, customUri || current.info.uri);

    const pos = player.position || 0;
    const dur = current.info.duration || 0;
    const isStream = Boolean(current.info.isStream);
    const bar = renderProgressBar(pos, dur, isStream, 16);
    const timeLabel = isStream
      ? `\`${EMOJI.LIVE} LIVE STREAM\``
      : `\`${formatDuration(pos)}\` ${bar} \`${formatDuration(dur)}\``;

    const statusHeader = player.paused ? `${EMOJI.PAUSE} Paused` : `${EMOJI.MUSIC} Now Playing`;
    const stayBadge = stay247?.enabled ? ` • ${EMOJI.STAY_247} 24/7 Locked` : "";

    const loopLabel =
      player.repeatMode === "track"
        ? `${EMOJI.LOOP_TRACK} Track`
        : player.repeatMode === "queue"
          ? `${EMOJI.LOOP_QUEUE} Queue`
          : `${EMOJI.LOOP_OFF} Off`;

    const autoplayOn =
      Boolean(player.getData<boolean>("autoplay")) ||
      Boolean(stay247?.enabled && stay247.idleMode === "autoplay");

    const filterSummary = getActiveFilterSummary(player);
    const queueCount = player.queue.tracks.length;
    const nextTrack = player.queue.tracks[0];
    const upNextText = nextTrack
      ? `${truncate(nextTrack.info.title || "Unknown", 55)} (\`${formatDuration(nextTrack.info.duration, nextTrack.info.isStream)}\`)`
      : autoplayOn
        ? "Autoplay will queue a related track"
        : stay247?.enabled
          ? `24/7 ${stay247.idleMode === "radio" ? "Radio fallback" : "Standby"}`
          : "Queue empty";

    const embed = new EmbedBuilder()
      .setColor(player.paused ? COLORS.WARN : badge.color)
      .setAuthor({
        name: `${statusHeader} — ${badge.name}${stayBadge}`,
      })
      .setTitle(truncate(current.info.title || "Unknown Track", 240))
      .setURL(customUri && /^https?:\/\//i.test(customUri) ? customUri : current.info.uri && /^https?:\/\//i.test(current.info.uri) ? current.info.uri : null)
      .setDescription(`${timeLabel}\n\n**Artist:** ${truncate(current.info.author || "Unknown", 60)}\n**Requested by:** ${getRequesterMention(current)}`)
      .addFields(
        { name: "Volume", value: `\`${player.volume}%\``, inline: true },
        { name: "Loop", value: loopLabel, inline: true },
        { name: "Autoplay", value: autoplayOn ? "`ON`" : "`OFF`", inline: true },
        { name: "Audio Filter", value: `\`${truncate(filterSummary, 40)}\``, inline: true },
        { name: "Queue", value: `\`${queueCount} track${queueCount === 1 ? "" : "s"}\``, inline: true },
        {
          name: "Voice Channel",
          value: player.voiceChannelId ? `<#${player.voiceChannelId}>` : "`Disconnected`",
          inline: true,
        },
        { name: "Up Next", value: upNextText, inline: false }
      )
      .setFooter({
        text: `Decibel Music Controller • Supports YouTube, Spotify, SoundCloud, Apple Music, TikTok, X, Radio & 1,700+ sites`,
      })
      .setTimestamp();

    const artwork = current.info.artworkUrl || current.pluginInfo?.artworkUrl;
    if (artwork && /^https?:\/\//i.test(artwork)) {
      embed.setThumbnail(artwork);
    }

    const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(CTRL_ID.PREV)
        .setEmoji(EMOJI.PREV)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(player.queue.previous.length === 0),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.PLAY_PAUSE)
        .setEmoji(player.paused ? EMOJI.PLAY : EMOJI.PAUSE)
        .setLabel(player.paused ? "Resume" : "Pause")
        .setStyle(player.paused ? ButtonStyle.Success : ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.SKIP)
        .setEmoji(EMOJI.SKIP)
        .setLabel("Skip")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.STOP)
        .setEmoji(EMOJI.STOP)
        .setLabel(stay247?.enabled ? "Stop (Stay 24/7)" : "Stop")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.SHUFFLE)
        .setEmoji(EMOJI.SHUFFLE)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(queueCount < 2)
    );

    const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(CTRL_ID.LOOP)
        .setEmoji(
          player.repeatMode === "track"
            ? EMOJI.LOOP_TRACK
            : player.repeatMode === "queue"
              ? EMOJI.LOOP_QUEUE
              : EMOJI.LOOP_OFF
        )
        .setLabel(
          player.repeatMode === "track"
            ? "Loop: Track"
            : player.repeatMode === "queue"
              ? "Loop: Queue"
              : "Loop: Off"
        )
        .setStyle(player.repeatMode === "off" ? ButtonStyle.Secondary : ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.VOL_DOWN)
        .setEmoji(EMOJI.VOL_DOWN)
        .setLabel("-10%")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.VOL_UP)
        .setEmoji(EMOJI.VOL_UP)
        .setLabel("+10%")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.AUTOPLAY)
        .setEmoji(EMOJI.AUTOPLAY)
        .setLabel(autoplayOn ? "Autoplay: ON" : "Autoplay")
        .setStyle(autoplayOn ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.QUEUE)
        .setEmoji(EMOJI.QUEUE)
        .setLabel(`Queue (${queueCount})`)
        .setStyle(ButtonStyle.Secondary)
    );

    const row3 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(CTRL_ID.REWIND)
        .setEmoji(EMOJI.REWIND)
        .setLabel("-15s")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(isStream || !current.info.isSeekable),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.FORWARD)
        .setEmoji(EMOJI.FORWARD)
        .setLabel("+15s")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(isStream || !current.info.isSeekable),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.LYRICS)
        .setEmoji(EMOJI.LYRICS)
        .setLabel("Lyrics")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.SAVE)
        .setEmoji(EMOJI.HEART)
        .setLabel("Save")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.ADD_MODAL)
        .setEmoji(EMOJI.ADD)
        .setLabel("Add Track")
        .setStyle(ButtonStyle.Primary)
    );

    const filterMenu = new StringSelectMenuBuilder()
      .setCustomId(CTRL_ID.FILTER_SELECT)
      .setPlaceholder(`${EMOJI.FILTER} Audio Filter Preset: ${truncate(filterSummary, 50)}`)
      .addOptions(
        FILTER_PRESETS.slice(0, 25).map((preset) => ({
          label: preset.label,
          value: preset.id,
          description: truncate(preset.description, 95),
          emoji: preset.emoji,
        }))
      );

    const row4 = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(filterMenu);

    return {
      embeds: [embed],
      components: [row1, row2, row3, row4],
    };
  }

  private buildIdlePayload(
    guildId: string,
    player: Player | null,
    stay247: ReturnType<DecibelClient["db"]["get247Config"]>
  ): ControllerPayload {
    const is247 = Boolean(stay247?.enabled);
    const vcMention = player?.voiceChannelId
      ? `<#${player.voiceChannelId}>`
      : stay247?.voiceChannelId
        ? `<#${stay247.voiceChannelId}>`
        : "Not connected";

    const embed = new EmbedBuilder()
      .setColor(is247 ? COLORS.STANDBY_247 : COLORS.PRIMARY)
      .setAuthor({
        name: is247
          ? `${EMOJI.STAY_247} Decibel Music — 24/7 Permanent Voice Standby`
          : `${EMOJI.MUSIC} Decibel Music Controller — Ready`,
      })
      .setTitle("No track currently playing")
      .setDescription(
        is247
          ? `Connected 24/7 in ${vcMention} (**Idle Mode:** \`${stay247!.idleMode}\`).\nClick **➕ Add Track**, use \`/play\`, or drop any link (YouTube, Spotify, SoundCloud, Apple Music, TikTok, Instagram, X, Radio, or audio files)!`
          : `Join a voice channel and use \`/play\`, click **➕ Add Track**, or drop any link / song name in the Music Request Channel!\nSupports **YouTube, Spotify, SoundCloud, Apple Music, Deezer, Bandcamp, Twitch, TikTok, Instagram, X, Direct Radio, and 1,700+ sites**.`
      )
      .addFields(
        { name: "24/7 Mode", value: is247 ? `${EMOJI.STAY_247} Active (${vcMention})` : "`OFF` (`/247 on`)", inline: true },
        { name: "Voice State", value: player?.connected ? "`Connected`" : "`Standby`", inline: true }
      )
      .setFooter({ text: "Decibel Music Bot • DAVE E2EE Ready" })
      .setTimestamp();

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(CTRL_ID.ADD_MODAL)
        .setEmoji(EMOJI.ADD)
        .setLabel("Add Track / Link")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(CTRL_ID.QUEUE)
        .setEmoji(EMOJI.QUEUE)
        .setLabel("Queue")
        .setStyle(ButtonStyle.Secondary)
    );

    return { embeds: [embed], components: [row] };
  }

  /**
   * Builds an interactive paginated Queue view.
   */
  buildQueueView(player: Player, requestedPage = 1): {
    embed: EmbedBuilder;
    components: ActionRowBuilder<ButtonBuilder>[];
  } {
    const perPage = 10;
    const totalTracks = player.queue.tracks.length;
    const totalPages = Math.max(1, Math.ceil(totalTracks / perPage));
    const page = Math.min(totalPages, Math.max(1, requestedPage));
    const start = (page - 1) * perPage;
    const slice = player.queue.tracks.slice(start, start + perPage);

    const current = player.queue.current;
    const totalMs = player.queue.utils.totalDuration() + (current?.info.duration || 0);

    const lines = slice.map((t, idx) => {
      const pos = start + idx + 1;
      const dur = formatDuration(t.info.duration, t.info.isStream);
      return `\`${String(pos).padStart(2, "0")}.\` ${formatTrackLink(t, 52)} — \`${dur}\` • ${getRequesterMention(t)}`;
    });

    const embed = new EmbedBuilder()
      .setColor(COLORS.PRIMARY)
      .setTitle(`${EMOJI.QUEUE} Music Queue — Page ${page}/${totalPages}`)
      .setDescription(
        (current
          ? `**Now Playing:** ${formatTrackLink(current, 60)} (\`${formatDuration(player.position)}/${formatDuration(current.info.duration, current.info.isStream)}\`)\n\n`
          : "") +
          (lines.length > 0 ? lines.join("\n") : "*No upcoming tracks in the queue.*")
      )
      .setFooter({
        text: `${totalTracks} queued track${totalTracks === 1 ? "" : "s"} • Total Duration: ${formatDuration(totalMs)} • Loop: ${player.repeatMode.toUpperCase()}`,
      });

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`queue:first:1`)
        .setEmoji("⏮️")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page <= 1),
      new ButtonBuilder()
        .setCustomId(`queue:prev:${Math.max(1, page - 1)}`)
        .setEmoji("◀️")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page <= 1),
      new ButtonBuilder()
        .setCustomId(`queue:next:${Math.min(totalPages, page + 1)}`)
        .setEmoji("▶️")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page >= totalPages),
      new ButtonBuilder()
        .setCustomId(`queue:last:${totalPages}`)
        .setEmoji("⏭️")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page >= totalPages),
      new ButtonBuilder()
        .setCustomId(`queue:shuffle:${page}`)
        .setEmoji(EMOJI.SHUFFLE)
        .setLabel("Shuffle")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(totalTracks < 2)
    );

    return { embed, components: [row] };
  }

  /**
   * Called on every trackStart: updates pinned Request Channel OR reposts clean controller in text channel.
   */
  async onTrackStart(player: Player, _track: Track): Promise<void> {
    const guildId = player.guildId;
    const settings = this.client.db.getGuildSettings(guildId);
    const reqChannel = this.client.db.getRequestChannel(guildId);

    // Always update the dedicated Request Channel if configured!
    if (reqChannel) {
      await this.updateRequestChannelMessage(guildId, player);
    }

    if (settings.announceMode === "silent") {
      this.ensureProgressLoop(guildId);
      return;
    }

    // If the player's text channel IS the dedicated request channel, we already updated it in place!
    if (reqChannel && player.textChannelId === reqChannel.channelId) {
      this.ensureProgressLoop(guildId);
      return;
    }

    if (!player.textChannelId) return;

    try {
      const channel = await this.client.channels.fetch(player.textChannelId);
      if (!channel || !channel.isTextBased() || !("send" in channel)) return;

      // Clean up the previous controller message so chat stays tidy
      const prev = this.activeMessages.get(guildId);
      if (prev) {
        try {
          const prevCh = await this.client.channels.fetch(prev.channelId);
          if (prevCh?.isTextBased() && "messages" in prevCh) {
            const oldMsg = await prevCh.messages.fetch(prev.messageId).catch(() => null);
            await oldMsg?.delete().catch(() => {});
          }
        } catch {
          // ignore
        }
      }

      const payload = this.buildControllerPayload(guildId, player);
      const sent = await (channel as TextBasedChannel & { send: (opts: unknown) => Promise<Message> }).send(
        settings.announceMode === "minimal" ? { embeds: payload.embeds } : payload
      );
      this.activeMessages.set(guildId, { channelId: sent.channelId, messageId: sent.id });
      this.ensureProgressLoop(guildId);
    } catch (err) {
      logger.debug("Controller", `Could not send controller in guild ${guildId}`, err);
    }
  }

  /**
   * Refreshes the active controller message and/or pinned Request Channel in place.
   */
  async refresh(guildId: string): Promise<void> {
    if (this.refreshing.has(guildId)) return;
    this.refreshing.add(guildId);

    try {
      const player = this.client.lavalink.getPlayer(guildId) ?? null;
      const payload = this.buildControllerPayload(guildId, player);

      // Update dedicated Request Channel if configured
      const reqChannel = this.client.db.getRequestChannel(guildId);
      if (reqChannel) {
        await this.updateRequestChannelMessage(guildId, player, payload);
      }

      // Update live controller message if tracked
      const tracked = this.activeMessages.get(guildId);
      if (tracked && (!reqChannel || tracked.channelId !== reqChannel.channelId)) {
        const ch = await this.client.channels.fetch(tracked.channelId).catch(() => null);
        if (ch && ch.isTextBased() && "messages" in ch) {
          const msg = await ch.messages.fetch(tracked.messageId).catch(() => null);
          if (msg) {
            await msg.edit(payload as MessageEditOptions).catch(() => {});
          } else {
            this.activeMessages.delete(guildId);
          }
        }
      }

      if (!player || !player.playing || player.paused) {
        this.stopProgressLoop(guildId);
      } else {
        this.ensureProgressLoop(guildId);
      }
    } finally {
      this.refreshing.delete(guildId);
    }
  }

  async onPlayerDestroy(guildId: string): Promise<void> {
    this.stopProgressLoop(guildId);
    const reqChannel = this.client.db.getRequestChannel(guildId);
    if (reqChannel) {
      await this.updateRequestChannelMessage(guildId, null);
    }

    const tracked = this.activeMessages.get(guildId);
    if (tracked) {
      const ch = await this.client.channels.fetch(tracked.channelId).catch(() => null);
      if (ch && ch.isTextBased() && "messages" in ch) {
        const msg = await ch.messages.fetch(tracked.messageId).catch(() => null);
        if (msg) {
          const idle = this.buildControllerPayload(guildId, null);
          await msg.edit(idle as MessageEditOptions).catch(() => {});
        }
      }
      this.activeMessages.delete(guildId);
    }
  }

  async updateRequestChannelMessage(
    guildId: string,
    player: Player | null,
    prebuilt?: ControllerPayload
  ): Promise<void> {
    const reqCfg = this.client.db.getRequestChannel(guildId);
    if (!reqCfg) return;

    try {
      const ch = await this.client.channels.fetch(reqCfg.channelId).catch(() => null);
      if (!ch || !ch.isTextBased() || !("messages" in ch)) return;

      const payload = prebuilt ?? this.buildControllerPayload(guildId, player);
      const msg = await ch.messages.fetch(reqCfg.messageId).catch(() => null);
      if (msg) {
        await msg.edit(payload as MessageEditOptions).catch(() => {});
      } else {
        // Recreate pinned controller if someone deleted it
        const sent = await (ch as TextBasedChannel & { send: (opts: unknown) => Promise<Message> }).send(payload);
        this.client.db.setRequestChannel(guildId, reqCfg.channelId, sent.id);
      }
    } catch (err) {
      logger.debug("Controller", `Failed updating request channel in guild ${guildId}`, err);
    }
  }

  private ensureProgressLoop(guildId: string): void {
    if (this.refreshTimers.has(guildId)) return;
    const timer = setInterval(() => {
      const player = this.client.lavalink.getPlayer(guildId);
      if (!player || !player.playing || player.paused || !player.queue.current) {
        this.stopProgressLoop(guildId);
        return;
      }
      if (player.queue.current.info.isStream) return;
      this.refresh(guildId).catch(() => {});
    }, 15_000);
    timer.unref();
    this.refreshTimers.set(guildId, timer);
  }

  private stopProgressLoop(guildId: string): void {
    const timer = this.refreshTimers.get(guildId);
    if (timer) {
      clearInterval(timer);
      this.refreshTimers.delete(guildId);
    }
  }

  stopAll(): void {
    for (const timer of this.refreshTimers.values()) {
      clearInterval(timer);
    }
    this.refreshTimers.clear();
  }
}
