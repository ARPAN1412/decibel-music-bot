import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ChannelType,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type TextChannel,
} from "discord.js";
import { ALL_SPONSORBLOCK_SEGMENTS, COLORS, EMOJI, RADIO_STATIONS } from "../config/constants.js";
import { env, PATHS } from "../config/env.js";
import type { AnnounceMode, Idle247Mode } from "../database/db.js";
import { isNodeRateLimited, isNodeVoiceReady } from "../music/LavalinkManager.js";
import { createErrorEmbed, createInfoEmbed, createSuccessEmbed, createWarnEmbed } from "../utils/embeds.js";
import { formatUptime } from "../utils/format.js";
import { hasDjPrivileges, isGuildAdmin } from "../utils/permissions.js";
import type { CommandModule } from "../types/bot.js";

const execFileAsync = promisify(execFile);

const stay247Command: CommandModule = {
  name: "247",
  category: "24/7 & Server",
  aliases: ["stay", "alwayson"],
  data: new SlashCommandBuilder()
    .setName("247")
    .setDescription("True 24/7 Permanent Voice Mode — bot NEVER leaves the voice channel")
    .addSubcommand((sub) =>
      sub
        .setName("on")
        .setDescription("Enable 24/7 Permanent Voice Mode in your current or chosen voice channel")
        .addChannelOption((opt) =>
          opt
            .setName("channel")
            .setDescription("Voice or Stage channel to lock into (defaults to your current VC)")
            .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)
        )
        .addStringOption((opt) =>
          opt
            .setName("idle_mode")
            .setDescription("What to do when the queue empties")
            .addChoices(
              { name: "Silent Standby (Stay seated & ready)", value: "silent" },
              { name: "Autoplay (Continuous related tracks)", value: "autoplay" },
              { name: "24/7 Radio (Fallback to live radio station)", value: "radio" }
            )
        )
        .addStringOption((opt) =>
          opt
            .setName("radio_station")
            .setDescription("Station used when idle_mode is set to Radio")
            .addChoices(...RADIO_STATIONS.map((s) => ({ name: s.name, value: s.id })))
        )
        .addBooleanOption((opt) =>
          opt.setName("lock_channel").setDescription("Snap back if moved to another VC? (Default: true)")
        )
        .addBooleanOption((opt) =>
          opt.setName("pause_when_empty").setDescription("Pause audio when VC is empty while staying connected? (Default: false)")
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("off")
        .setDescription("Disable 24/7 Permanent Voice Mode")
        .addBooleanOption((opt) =>
          opt.setName("leave_now").setDescription("Disconnect immediately if idle (Default: true)")
        )
    )
    .addSubcommand((sub) =>
      sub.setName("status").setDescription("Check 24/7 Permanent Voice Mode status, uptime, and watchdog health")
    )
    .addSubcommand((sub) =>
      sub
        .setName("config")
        .setDescription("Update 24/7 behavior live without disconnecting")
        .addStringOption((opt) =>
          opt
            .setName("idle_mode")
            .setDescription("Behavior when queue empties")
            .addChoices(
              { name: "Silent Standby", value: "silent" },
              { name: "Autoplay", value: "autoplay" },
              { name: "24/7 Radio", value: "radio" }
            )
        )
        .addStringOption((opt) =>
          opt
            .setName("radio_station")
            .setDescription("24/7 fallback radio station")
            .addChoices(...RADIO_STATIONS.map((s) => ({ name: s.name, value: s.id })))
        )
        .addBooleanOption((opt) => opt.setName("lock_channel").setDescription("Snap back if moved to another VC?"))
        .addBooleanOption((opt) => opt.setName("pause_when_empty").setDescription("Pause playback when VC has 0 humans?"))
        .addBooleanOption((opt) => opt.setName("auto_rejoin").setDescription("Auto-rejoin if kicked or disconnected?"))
    ),
  async execute(client, interaction) {
    if (!interaction.guildId || !interaction.guild) return;
    const sub = interaction.options.getSubcommand();
    const member = interaction.member as GuildMember;
    const settings = client.db.getGuildSettings(interaction.guildId);

    if (sub === "status") {
      const cfg = client.db.get247Config(interaction.guildId);
      const stats = client.stay247.getRuntimeStats(interaction.guildId);
      const player = client.lavalink.getPlayer(interaction.guildId);

      if (!cfg || !cfg.enabled) {
        await interaction.reply({
          embeds: [
            createInfoEmbed(
              "24/7 Permanent Voice Mode is currently **OFF**.\nRun `/247 on` while in a voice channel to lock Decibel into your channel 24/7!",
              "24/7 Mode Status"
            ),
          ],
        });
        return;
      }

      const uptimeStr = stats.connectedSince ? formatUptime(Date.now() - stats.connectedSince) : "Connecting...";
      const embed = new EmbedBuilder()
        .setColor(COLORS.STANDBY_247)
        .setTitle(`${EMOJI.STAY_247} 24/7 Permanent Voice Mode — ACTIVE`)
        .addFields(
          { name: "Bound Voice Channel", value: `<#${cfg.voiceChannelId}>`, inline: true },
          { name: "Voice State", value: player?.connected ? "`Connected (DAVE E2EE)`" : "`Reconnecting...`", inline: true },
          { name: "Session Uptime", value: `\`${uptimeStr}\``, inline: true },
          { name: "Idle Behavior", value: `\`${cfg.idleMode}\`${cfg.idleMode === "radio" ? ` (${cfg.radioStation})` : ""}`, inline: true },
          { name: "Channel Lock", value: cfg.lockChannel ? `${EMOJI.LOCK} Locked` : `${EMOJI.UNLOCK} Follow Moves`, inline: true },
          { name: "Auto-Rejoin", value: cfg.autoRejoin ? "`ON`" : "`OFF`", inline: true },
          { name: "Pause When Empty", value: cfg.pauseWhenEmpty ? "`ON (Stay in VC)`" : "`OFF (Always Stream)`", inline: true },
          { name: "Watchdog Reconnects", value: `\`${stats.reconnectCount}\``, inline: true },
          { name: "Watchdog Health", value: stats.suspendedReason ? `⚠️ ${stats.suspendedReason}` : "✅ Healthy", inline: true }
        )
        .setTimestamp();

      await interaction.reply({ embeds: [embed] });
      return;
    }

    // Mutating subcommands require Manage Server or DJ role
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!isGuildAdmin(member) && !hasDjPrivileges(member, settings, player)) {
      await interaction.reply({
        embeds: [createErrorEmbed("You need **Manage Server** permission or the **DJ Role** to manage 24/7 mode.")],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === "on") {
      const targetChannel = interaction.options.getChannel("channel") ?? member.voice.channel;
      if (!targetChannel || !("isVoiceBased" in targetChannel) || !targetChannel.isVoiceBased()) {
        await interaction.reply({
          embeds: [createErrorEmbed("Join a voice channel first or pick one using the `channel` option.")],
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.deferReply();
      const idleMode = (interaction.options.getString("idle_mode") || undefined) as Idle247Mode | undefined;
      const radioStation = interaction.options.getString("radio_station") || undefined;
      const lockChannel = interaction.options.getBoolean("lock_channel") ?? undefined;
      const pauseWhenEmpty = interaction.options.getBoolean("pause_when_empty") ?? undefined;

      const cfg = await client.stay247.enable({
        guildId: interaction.guildId,
        voiceChannelId: targetChannel.id,
        textChannelId: interaction.channelId,
        idleMode,
        radioStation,
        lockChannel,
        pauseWhenEmpty,
        updatedBy: interaction.user.id,
      });

      await interaction.editReply({
        embeds: [
          createSuccessEmbed(
            `${EMOJI.STAY_247} **True 24/7 Permanent Voice Mode ENABLED!**\n` +
              `• **Channel:** <#${cfg.voiceChannelId}> (${cfg.lockChannel ? "Locked" : "Follows moves"})\n` +
              `• **Idle Mode:** \`${cfg.idleMode}\`${cfg.idleMode === "radio" ? ` (\`${cfg.radioStation}\`)` : ""}\n` +
              `• **Auto-Rejoin & Reboot Restore:** \`ON\`\n\n` +
              `I will **never leave** <#${cfg.voiceChannelId}>—even when the queue ends, everyone leaves, \`/stop\` is used, or the bot restarts. Run \`/247 off\` to release.`,
            `${EMOJI.STAY_247} 24/7 Mode Locked`
          ),
        ],
      });
      return;
    }

    if (sub === "off") {
      const leaveNow = interaction.options.getBoolean("leave_now") ?? true;
      await client.stay247.disable(interaction.guildId, interaction.user.id, leaveNow);
      await interaction.reply({
        embeds: [createSuccessEmbed("24/7 Permanent Voice Mode has been **DISABLED**.")],
      });
      return;
    }

    if (sub === "config") {
      const existing = client.db.get247Config(interaction.guildId);
      if (!existing?.enabled) {
        await interaction.reply({
          embeds: [createWarnEmbed("Enable 24/7 mode first using `/247 on`.")],
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const patch: Parameters<typeof client.stay247.updateConfig>[1] = {};
      const idleMode = interaction.options.getString("idle_mode") as Idle247Mode | null;
      const radioStation = interaction.options.getString("radio_station");
      const lockChannel = interaction.options.getBoolean("lock_channel");
      const pauseWhenEmpty = interaction.options.getBoolean("pause_when_empty");
      const autoRejoin = interaction.options.getBoolean("auto_rejoin");

      if (idleMode !== null) patch.idleMode = idleMode;
      if (radioStation !== null) patch.radioStation = radioStation;
      if (lockChannel !== null) patch.lockChannel = lockChannel;
      if (pauseWhenEmpty !== null) patch.pauseWhenEmpty = pauseWhenEmpty;
      if (autoRejoin !== null) patch.autoRejoin = autoRejoin;

      const updated = await client.stay247.updateConfig(interaction.guildId, patch, interaction.user.id);
      await interaction.reply({
        embeds: [
          createSuccessEmbed(
            `Updated 24/7 config live:\n• **Idle Mode:** \`${updated?.idleMode}\`\n• **Channel Lock:** \`${updated?.lockChannel ? "ON" : "OFF"}\`\n• **Pause When Empty:** \`${updated?.pauseWhenEmpty ? "ON" : "OFF"}\`\n• **Auto-Rejoin:** \`${updated?.autoRejoin ? "ON" : "OFF"}\``
          ),
        ],
      });
    }
  },
  async executePrefix(client, message) {
    if (!message.guildId || !message.member) return;
    const existing = client.db.get247Config(message.guildId);
    if (existing?.enabled) {
      await client.stay247.disable(message.guildId, message.author.id, true);
      await message.reply({ embeds: [createSuccessEmbed("24/7 Permanent Voice Mode **DISABLED**.")] });
      return;
    }
    const vc = message.member.voice.channel;
    if (!vc) {
      await message.reply({ embeds: [createErrorEmbed("Join a voice channel first to toggle 24/7 mode!")] });
      return;
    }
    await client.stay247.enable({
      guildId: message.guildId,
      voiceChannelId: vc.id,
      textChannelId: message.channelId,
      updatedBy: message.author.id,
    });
    await message.reply({
      embeds: [createSuccessEmbed(`${EMOJI.STAY_247} **24/7 Mode ENABLED** in <#${vc.id}>! I will never leave this voice channel.`)],
    });
  },
};

const setupCommand: CommandModule = {
  name: "setup",
  category: "24/7 & Server",
  data: new SlashCommandBuilder()
    .setName("setup")
    .setDescription("Create or unbind a dedicated Music Request Channel with a permanently pinned controller")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .addSubcommand((sub) =>
      sub
        .setName("channel")
        .setDescription("Create a new #decibel-music channel (or bind an existing text channel)")
        .addChannelOption((opt) =>
          opt
            .setName("existing")
            .setDescription("Optional existing text channel to use instead of creating a new one")
            .addChannelTypes(ChannelType.GuildText)
        )
    )
    .addSubcommand((sub) => sub.setName("reset").setDescription("Unbind the Music Request Channel")),
  async execute(client, interaction) {
    if (!interaction.guildId || !interaction.guild) return;
    const sub = interaction.options.getSubcommand();

    if (sub === "reset") {
      client.db.deleteRequestChannel(interaction.guildId);
      await interaction.reply({ embeds: [createSuccessEmbed("Unbound the Music Request Channel.")] });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let channel = interaction.options.getChannel("existing") as TextChannel | null;
    if (!channel) {
      channel = await interaction.guild.channels.create({
        name: "decibel-music",
        type: ChannelType.GuildText,
        topic: "🎵 Drop any YouTube, Spotify, SoundCloud, Apple Music, TikTok, X, Radio link or song name here to play!",
      });
    }

    const player = client.lavalink.getPlayer(interaction.guildId) ?? null;
    const payload = client.controller.buildControllerPayload(interaction.guildId, player);
    const msg = await channel.send(payload);
    client.db.setRequestChannel(interaction.guildId, channel.id, msg.id);

    await interaction.editReply({
      embeds: [
        createSuccessEmbed(
          `Music Request Channel ready in <#${channel.id}>!\nUsers can now type any song name, paste any link, or drop audio files directly in <#${channel.id}>.`
        ),
      ],
    });
  },
};

const djCommand: CommandModule = {
  name: "dj",
  category: "24/7 & Server",
  data: new SlashCommandBuilder()
    .setName("dj")
    .setDescription("Configure DJ role & Vote-Skip ratio")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addRoleOption((opt) => opt.setName("role").setDescription("Assign a DJ role (omit + clear=true to allow everyone)"))
    .addBooleanOption((opt) => opt.setName("clear").setDescription("Remove the DJ role restriction"))
    .addNumberOption((opt) =>
      opt.setName("vote_ratio").setDescription("Fraction of VC listeners required to vote-skip (0.2 – 1.0)").setMinValue(0.2).setMaxValue(1.0)
    ),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const role = interaction.options.getRole("role");
    const clear = interaction.options.getBoolean("clear");
    const ratio = interaction.options.getNumber("vote_ratio");

    const patch: Record<string, unknown> = {};
    if (clear) patch.djRoleId = null;
    else if (role) patch.djRoleId = role.id;
    if (ratio !== null) patch.voteSkipRatio = ratio;

    const updated = client.db.updateGuildSettings(interaction.guildId, patch);
    await interaction.reply({
      embeds: [
        createSuccessEmbed(
          `DJ Settings updated:\n• **DJ Role:** ${updated.djRoleId ? `<@&${updated.djRoleId}>` : "`None (Everyone)`"}\n• **Vote-Skip Ratio:** \`${Math.round(updated.voteSkipRatio * 100)}%\``
        ),
      ],
    });
  },
};

const settingsCommand: CommandModule = {
  name: "settings",
  category: "24/7 & Server",
  data: new SlashCommandBuilder()
    .setName("settings")
    .setDescription("View or modify server music settings")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((opt) => opt.setName("prefix").setDescription("Prefix for text commands (e.g. !)").setMaxLength(5))
    .addIntegerOption((opt) => opt.setName("default_volume").setDescription("Default player volume (1–150)").setMinValue(1).setMaxValue(150))
    .addIntegerOption((opt) => opt.setName("max_queue").setDescription("Max queue size (10–2000)").setMinValue(10).setMaxValue(2000))
    .addStringOption((opt) =>
      opt
        .setName("announce")
        .setDescription("Controller announcement style")
        .addChoices(
          { name: "Full Interactive Controller", value: "controller" },
          { name: "Minimal Embed Only", value: "minimal" },
          { name: "Silent (No channel announcements)", value: "silent" }
        )
    )
    .addBooleanOption((opt) => opt.setName("autoplay_default").setDescription("Enable Autoplay automatically on new players?"))
    .addBooleanOption((opt) => opt.setName("sponsorblock").setDescription("Auto-skip YouTube sponsor & non-music segments?"))
    .addBooleanOption((opt) => opt.setName("dedupe").setDescription("Prevent duplicate songs in queue?"))
    .addIntegerOption((opt) =>
      opt.setName("idle_timeout").setDescription("Seconds before disconnecting when idle (non-24/7 only, 15–3600)").setMinValue(15).setMaxValue(3600)
    ),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const patch: Record<string, unknown> = {};
    const prefix = interaction.options.getString("prefix");
    const defaultVolume = interaction.options.getInteger("default_volume");
    const maxQueueSize = interaction.options.getInteger("max_queue");
    const announceMode = interaction.options.getString("announce") as AnnounceMode | null;
    const autoplayDefault = interaction.options.getBoolean("autoplay_default");
    const sponsorBlockEnabled = interaction.options.getBoolean("sponsorblock");
    const dedupeQueue = interaction.options.getBoolean("dedupe");
    const idleDisconnectSeconds = interaction.options.getInteger("idle_timeout");

    if (prefix !== null) patch.prefix = prefix;
    if (defaultVolume !== null) patch.defaultVolume = defaultVolume;
    if (maxQueueSize !== null) patch.maxQueueSize = maxQueueSize;
    if (announceMode !== null) patch.announceMode = announceMode;
    if (autoplayDefault !== null) patch.autoplayDefault = autoplayDefault;
    if (sponsorBlockEnabled !== null) {
      patch.sponsorBlockEnabled = sponsorBlockEnabled;
      patch.sponsorBlockSegments = sponsorBlockEnabled ? ALL_SPONSORBLOCK_SEGMENTS.slice(0, 3) : [];
    }
    if (dedupeQueue !== null) patch.dedupeQueue = dedupeQueue;
    if (idleDisconnectSeconds !== null) patch.idleDisconnectSeconds = idleDisconnectSeconds;

    const s =
      Object.keys(patch).length > 0
        ? client.db.updateGuildSettings(interaction.guildId, patch)
        : client.db.getGuildSettings(interaction.guildId);

    const stay247 = client.db.get247Config(interaction.guildId);
    const reqCh = client.db.getRequestChannel(interaction.guildId);

    const embed = new EmbedBuilder()
      .setColor(COLORS.PRIMARY)
      .setTitle("⚙️ Server Music Settings")
      .addFields(
        { name: "Prefix", value: `\`${s.prefix}\``, inline: true },
        { name: "Default Volume", value: `\`${s.defaultVolume}%\``, inline: true },
        { name: "Max Queue", value: `\`${s.maxQueueSize}\``, inline: true },
        { name: "Announce Mode", value: `\`${s.announceMode}\``, inline: true },
        { name: "Autoplay Default", value: s.autoplayDefault ? "`ON`" : "`OFF`", inline: true },
        { name: "SponsorBlock", value: s.sponsorBlockEnabled ? "`ON`" : "`OFF`", inline: true },
        { name: "Prevent Duplicates", value: s.dedupeQueue ? "`ON`" : "`OFF`", inline: true },
        { name: "DJ Role", value: s.djRoleId ? `<@&${s.djRoleId}>` : "`None`", inline: true },
        { name: "Idle Timeout (Non-24/7)", value: `\`${s.idleDisconnectSeconds}s\``, inline: true },
        { name: "24/7 Permanent VC", value: stay247?.enabled ? `${EMOJI.STAY_247} <#${stay247.voiceChannelId}>` : "`OFF`", inline: true },
        { name: "Request Channel", value: reqCh ? `<#${reqCh.channelId}>` : "`Not Set`", inline: true }
      );

    await interaction.reply({ embeds: [embed] });
  },
};

const statsCommand: CommandModule = {
  name: "stats",
  category: "24/7 & Server",
  aliases: ["health", "ping", "status"],
  data: new SlashCommandBuilder()
    .setName("stats")
    .setDescription("Show bot health, Lavalink v4.3+ DAVE engine status, active 24/7 VCs, and E-drive runtime info"),
  async execute(client, interaction) {
    await interaction.deferReply();
    const allNodes = [...client.lavalink.nodeManager.nodes.values()];
    const connectedNodes = allNodes.filter((n) => isNodeVoiceReady(n));
    const guildPlayer = interaction.guildId ? client.lavalink.getPlayer(interaction.guildId) : null;
    const node = guildPlayer?.node || connectedNodes[0] || allNodes[0];
    const memMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
    const activePlayers = client.lavalink.players.size;
    const active247 = client.db.getAllEnabled247Configs().length;

    let ytdlpVer = env.hasLocalStreamBinaries ? "Ready" : "Cloud Multi-Source";
    if (env.hasLocalStreamBinaries) {
      try {
        const { stdout } = await execFileAsync(PATHS.ytdlpExe, ["--version"], { timeout: 4000, windowsHide: true });
        ytdlpVer = stdout.trim();
      } catch {
        ytdlpVer = "Unavailable";
      }
    }

    const nodeInfo = node?.info;
    const nodeSummary = allNodes
      .map((n) => {
        const ok = isNodeVoiceReady(n);
        const limited = isNodeRateLimited(n.id);
        const sys = ((n.stats?.cpu?.systemLoad ?? 0) * 100).toFixed(0);
        const pl = n.stats?.playingPlayers ?? 0;
        const badge = !ok ? "🔴" : limited ? "🟡" : "🟢";
        return `${badge} \`${n.id}\` (${sys}% CPU, ${pl} playing${limited ? ", 429 cooldown" : ""})`;
      })
      .join("\n");

    const embed = new EmbedBuilder()
      .setColor(COLORS.PRIMARY)
      .setTitle("📊 Decibel Music Bot — Health & Diagnostics")
      .addFields(
        { name: "Discord Gateway Ping", value: `\`${client.ws.ping}ms\``, inline: true },
        { name: "Bot Uptime", value: `\`${formatUptime(Date.now() - client.startedAt)}\``, inline: true },
        { name: "Bot RAM Usage", value: `\`${memMb} MB\``, inline: true },
        { name: "Active Players", value: `\`${activePlayers}\``, inline: true },
        { name: "24/7 Locked VCs", value: `\`${active247}\``, inline: true },
        {
          name: "Active Audio Engine",
          value: node?.connected
            ? `🟢 \`${node.id}\` (v${nodeInfo?.version?.semver || "4.3+"} DAVE)`
            : "🔴 Reconnecting",
          inline: true,
        },
        { name: "Audio Extractor", value: `\`${ytdlpVer}\``, inline: true },
        { name: "DB Engine", value: `\`${client.db.engine}\``, inline: true },
        { name: "Audio Nodes Health", value: nodeSummary || "None", inline: false }
      )
      .setTimestamp();

    await interaction.editReply({ embeds: [embed] });
  },
};

const helpCommand: CommandModule = {
  name: "help",
  category: "24/7 & Server",
  aliases: ["h", "commands"],
  data: new SlashCommandBuilder()
    .setName("help")
    .setDescription("Show all commands, interactive controller features, and supported link platforms"),
  async execute(client, interaction) {
    const prefix = interaction.guildId ? client.db.getGuildSettings(interaction.guildId).prefix : "!";
    const embed = new EmbedBuilder()
      .setColor(COLORS.PRIMARY)
      .setTitle(`${EMOJI.MUSIC} Decibel Music Bot — Command Guide`)
      .setDescription(
        `Use Slash Commands (\`/\`) or Prefix Commands (\`${prefix}p\`, \`${prefix}s\`, \`${prefix}q\`, \`${prefix}247\`, \`${prefix}np\`, \`${prefix}stop\`).\n` +
          `**Every Link Supported:** YouTube (Videos, Shorts, Music, Playlists, Live), Spotify, SoundCloud, Apple Music, Deezer, Tidal, Bandcamp, Twitch, Vimeo, TikTok, Instagram, X/Twitter, Reddit, Bilibili, Mixcloud, Direct Radio & Audio Attachments!`
      )
      .addFields(
        {
          name: "▶️ Playback",
          value: "`/play` `/playnext` `/playfile` `/search` `/pause` `/resume` `/skip` `/skipto` `/previous` `/replay` `/seek` `/stop` `/leave` `/nowplaying` `/grab`",
        },
        {
          name: "📜 Queue & Discovery",
          value: "`/queue` `/shuffle` `/loop` `/autoplay` `/remove` `/move` `/swap` `/dedupe` `/clear` `/history`",
        },
        {
          name: "🎛️ Audio DSP, Radio & Lyrics",
          value: "`/volume` `/filter` `/equalizer` `/speed` `/pitch` `/radio` `/lyrics`",
        },
        {
          name: "❤️ Saved Playlists",
          value: "`/playlist create|add|savequeue|import|load|list|view|remove|rename|delete`",
        },
        {
          name: "🟢 24/7 Permanent VC & Server Setup",
          value: "`/247 on|off|status|config` `/setup channel|reset` `/dj` `/settings` `/stats`",
        }
      )
      .setFooter({ text: "Tip: Run /setup channel to create a dedicated one-drop Music Request Channel!" });

    await interaction.reply({ embeds: [embed] });
  },
  async executePrefix(client, message) {
    const prefix = message.guildId ? client.db.getGuildSettings(message.guildId).prefix : "!";
    await message.reply({
      embeds: [
        createInfoEmbed(
          `Use Slash Commands (\`/play\`, \`/247 on\`, \`/setup channel\`, \`/filter\`, \`/radio\`, \`/playlist\`) or prefix shortcuts: \`${prefix}p <query/url>\`, \`${prefix}s\`, \`${prefix}q\`, \`${prefix}np\`, \`${prefix}vol <0-150>\`, \`${prefix}loop\`, \`${prefix}shuffle\`, \`${prefix}247\`, \`${prefix}stop\`.`,
          `${EMOJI.MUSIC} Decibel Music Bot`
        ),
      ],
    });
  },
};

export const serverCommands: CommandModule[] = [
  stay247Command,
  setupCommand,
  djCommand,
  settingsCommand,
  statsCommand,
  helpCommand,
];
