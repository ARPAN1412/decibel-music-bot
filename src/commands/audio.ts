import { EmbedBuilder, GuildMember, MessageFlags, SlashCommandBuilder } from "discord.js";
import type { EQBand } from "lavalink-client";
import { COLORS, EMOJI, RADIO_STATIONS } from "../config/constants.js";
import { applyFilterPreset, FILTER_PRESETS } from "../music/FilterPresets.js";
import { pickHealthyNode, resolveTrackFreshOnNode, switchPlayerNodeSafe } from "../music/LavalinkManager.js";
import { enqueueMusic } from "../music/UniversalResolver.js";
import { createErrorEmbed, createInfoEmbed, createSuccessEmbed } from "../utils/embeds.js";
import { truncate } from "../utils/format.js";
import { checkUserVoice, hasDjPrivileges } from "../utils/permissions.js";
import type { CommandModule } from "../types/bot.js";

const volumeCommand: CommandModule = {
  name: "volume",
  category: "Audio",
  aliases: ["vol", "v"],
  data: new SlashCommandBuilder()
    .setName("volume")
    .setDescription("Adjust playback volume (0% – 150%)")
    .addIntegerOption((opt) =>
      opt.setName("level").setDescription("Volume percentage (0–150)").setRequired(true).setMinValue(0).setMaxValue(150)
    ),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player) {
      await interaction.reply({ embeds: [createErrorEmbed("No active player.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const member = interaction.member as GuildMember;
    const vc = checkUserVoice(member, player, true);
    if (!vc.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vc.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    const level = interaction.options.getInteger("level", true);
    await player.setVolume(level);
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`${EMOJI.VOL_UP} Volume set to **${level}%**.`)] });
  },
  async executePrefix(client, message, args) {
    if (!message.guildId) return;
    const player = client.lavalink.getPlayer(message.guildId);
    if (!player) return void message.reply({ embeds: [createErrorEmbed("No active player.")] });
    const level = Number(args[0]);
    if (Number.isNaN(level) || level < 0 || level > 150) {
      return void message.reply({ embeds: [createErrorEmbed("Specify a volume between `0` and `150`.")] });
    }
    await player.setVolume(Math.round(level));
    await client.controller.refresh(message.guildId);
    await message.reply({ embeds: [createSuccessEmbed(`${EMOJI.VOL_UP} Volume set to **${Math.round(level)}%**.`)] });
  },
};

const filterCommand: CommandModule = {
  name: "filter",
  category: "Audio",
  aliases: ["fx"],
  data: new SlashCommandBuilder()
    .setName("filter")
    .setDescription("Apply a real-time DSP audio filter preset")
    .addStringOption((opt) =>
      opt
        .setName("preset")
        .setDescription("Choose an audio filter preset")
        .setRequired(true)
        .addChoices(...FILTER_PRESETS.slice(0, 25).map((p) => ({ name: `${p.emoji} ${p.label}`, value: p.id })))
    ),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player) {
      await interaction.reply({ embeds: [createErrorEmbed("No active player.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const member = interaction.member as GuildMember;
    const vc = checkUserVoice(member, player, true);
    if (!vc.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vc.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    const settings = client.db.getGuildSettings(interaction.guildId);
    if (!hasDjPrivileges(member, settings, player)) {
      await interaction.reply({ embeds: [createErrorEmbed("Only DJs or Admins can modify audio filters.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const presetId = interaction.options.getString("preset", true);
    const applied = await applyFilterPreset(player, presetId);
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({
      embeds: [createSuccessEmbed(`${EMOJI.FILTER} Audio filter set to **${applied?.label || presetId}**.`)],
    });
  },
};

const equalizerCommand: CommandModule = {
  name: "equalizer",
  category: "Audio",
  aliases: ["eq"],
  data: new SlashCommandBuilder()
    .setName("equalizer")
    .setDescription("Tune Bass, Mid, and Treble equalizer bands (-10 to +10)")
    .addNumberOption((opt) => opt.setName("bass").setDescription("Low frequencies (-10 to +10)").setMinValue(-10).setMaxValue(10))
    .addNumberOption((opt) => opt.setName("mid").setDescription("Mid frequencies (-10 to +10)").setMinValue(-10).setMaxValue(10))
    .addNumberOption((opt) => opt.setName("treble").setDescription("High frequencies (-10 to +10)").setMinValue(-10).setMaxValue(10)),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player) {
      await interaction.reply({ embeds: [createErrorEmbed("No active player.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const vc = checkUserVoice(interaction.member as GuildMember, player, true);
    if (!vc.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vc.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    const bass = interaction.options.getNumber("bass") ?? 0;
    const mid = interaction.options.getNumber("mid") ?? 0;
    const treble = interaction.options.getNumber("treble") ?? 0;

    // Map -10..10 to Lavalink gain range (-0.25..0.50)
    const toGain = (val: number) => (val < 0 ? (val / 10) * 0.25 : (val / 10) * 0.45);
    const bands: EQBand[] = [
      { band: 0, gain: toGain(bass) },
      { band: 1, gain: toGain(bass) * 0.9 },
      { band: 2, gain: toGain(bass) * 0.7 },
      { band: 3, gain: toGain(bass) * 0.4 },
      { band: 5, gain: toGain(mid) * 0.7 },
      { band: 6, gain: toGain(mid) },
      { band: 7, gain: toGain(mid) },
      { band: 8, gain: toGain(mid) * 0.7 },
      { band: 10, gain: toGain(treble) * 0.6 },
      { band: 11, gain: toGain(treble) * 0.85 },
      { band: 12, gain: toGain(treble) },
      { band: 13, gain: toGain(treble) * 0.9 },
      { band: 14, gain: toGain(treble) * 0.8 },
    ];

    await player.filterManager.setEQ(bands);
    player.setData("activePreset", `Custom EQ (B:${bass} M:${mid} T:${treble})`);
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({
      embeds: [createSuccessEmbed(`${EMOJI.FILTER} Custom EQ applied: **Bass \`${bass}\` | Mid \`${mid}\` | Treble \`${treble}\`**`)],
    });
  },
};

const speedCommand: CommandModule = {
  name: "speed",
  category: "Audio",
  data: new SlashCommandBuilder()
    .setName("speed")
    .setDescription("Change playback speed (0.5x – 2.0x)")
    .addNumberOption((opt) =>
      opt.setName("multiplier").setDescription("Speed multiplier (1.0 = normal)").setRequired(true).setMinValue(0.5).setMaxValue(2.0)
    ),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player) {
      await interaction.reply({ embeds: [createErrorEmbed("No active player.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const mult = interaction.options.getNumber("multiplier", true);
    await player.filterManager.setSpeed(mult);
    player.setData("activePreset", mult === 1 ? null : `Speed ${mult}x`);
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`⏩ Playback speed set to **${mult}x**.`)] });
  },
};

const pitchCommand: CommandModule = {
  name: "pitch",
  category: "Audio",
  data: new SlashCommandBuilder()
    .setName("pitch")
    .setDescription("Change audio pitch (0.5x – 2.0x)")
    .addNumberOption((opt) =>
      opt.setName("multiplier").setDescription("Pitch multiplier (1.0 = normal)").setRequired(true).setMinValue(0.5).setMaxValue(2.0)
    ),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player) {
      await interaction.reply({ embeds: [createErrorEmbed("No active player.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const mult = interaction.options.getNumber("multiplier", true);
    await player.filterManager.setPitch(mult);
    player.setData("activePreset", mult === 1 ? null : `Pitch ${mult}x`);
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`🎵 Audio pitch set to **${mult}x**.`)] });
  },
};

const lyricsCommand: CommandModule = {
  name: "lyrics",
  category: "Audio",
  aliases: ["ly"],
  data: new SlashCommandBuilder()
    .setName("lyrics")
    .setDescription("Fetch lyrics for the currently playing song or a custom query")
    .addStringOption((opt) => opt.setName("query").setDescription("Optional song name/artist")),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const query = interaction.options.getString("query");
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!query && !player?.queue.current) {
      await interaction.reply({
        embeds: [createErrorEmbed("Nothing is playing — provide a `query` to search lyrics.")],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply();
    const result = query
      ? await client.lyrics.searchByQuery(query)
      : await client.lyrics.fetchForTrack(player, player!.queue.current!);

    if (!result) {
      await interaction.editReply({
        embeds: [createErrorEmbed(`No lyrics found for **${query || player?.queue.current?.info.title}**.`)],
      });
      return;
    }

    const pages = client.lyrics.paginateLyrics(result.plainText, 3500);
    const embed = new EmbedBuilder()
      .setColor(COLORS.PRIMARY)
      .setTitle(`${EMOJI.LYRICS} ${truncate(result.title, 200)}`)
      .setDescription(pages[0])
      .setFooter({ text: `${result.artist} • Source: ${result.source}${pages.length > 1 ? ` • Showing part 1/${pages.length}` : ""}` });

    await interaction.editReply({ embeds: [embed] });
  },
};

const radioCommand: CommandModule = {
  name: "radio",
  category: "Audio",
  data: new SlashCommandBuilder()
    .setName("radio")
    .setDescription("Stream a curated 24/7 radio station or any custom Icecast/HLS stream URL")
    .addStringOption((opt) =>
      opt
        .setName("station")
        .setDescription("Pick a curated 24/7 radio station")
        .addChoices(...RADIO_STATIONS.map((s) => ({ name: `${s.name} (${s.genre})`, value: s.id })))
    )
    .addStringOption((opt) =>
      opt.setName("url").setDescription("Or provide any custom live radio / .m3u8 / Icecast stream URL")
    ),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const member = interaction.member as GuildMember;
    const player = client.lavalink.getPlayer(interaction.guildId);
    const vc = checkUserVoice(member, player, Boolean(player));
    if (!vc.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vc.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }

    const stationId = interaction.options.getString("station");
    const customUrl = interaction.options.getString("url");

    if (!stationId && !customUrl) {
      const list = RADIO_STATIONS.map((s) => `• **${s.name}** (\`${s.id}\`) — ${s.description}`).join("\n");
      await interaction.reply({
        embeds: [createInfoEmbed(list, `${EMOJI.AUTOPLAY} Curated 24/7 Radio Stations`)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const station = RADIO_STATIONS.find((s) => s.id === stationId);
    const targetUrl = customUrl || station?.url || RADIO_STATIONS[0].url;
    const label = customUrl ? "Custom Radio" : station?.name || "24/7 Radio";

    await interaction.deferReply();
    const outcome = await enqueueMusic(client, {
      guildId: interaction.guildId,
      voiceChannelId: vc.voiceChannel!.id,
      textChannelId: interaction.channelId,
      query: targetUrl,
      playNext: true,
      requester: {
        id: interaction.user.id,
        username: `${interaction.user.username} (${label})`,
      },
    });

    if (!outcome.ok) {
      await interaction.editReply({ embeds: [createErrorEmbed(outcome.message)] });
      return;
    }
    await interaction.editReply({
      embeds: [createSuccessEmbed(`${EMOJI.AUTOPLAY} Tuned into **${label}**!`)],
    });
  },
};

const fixAudioCommand: CommandModule = {
  name: "fix",
  category: "Audio",
  aliases: ["fixaudio", "smooth"],
  data: new SlashCommandBuilder()
    .setName("fix")
    .setDescription("Fix stuttering/lag/quality: resets filters, enables pure 100% Opus passthrough & picks cleanest node"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    await interaction.deferReply();
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player) {
      await interaction.editReply({ embeds: [createErrorEmbed("No active music player right now.")] });
      return;
    }

    // 1. Reset all filters/EQ + set pure 100% lossless Opus passthrough volume
    await applyFilterPreset(player, "clear");
    await player.setVolume(100);

    // 2. Migrate to the cleanest, lowest-CPU healthy Lavalink node (and smoothly resume active track at current timestamp!)
    const prevNodeId = player.node?.id || "unknown";
    const bestNode = pickHealthyNode(client);
    const currentTrack = player.queue.current;
    const resumePos =
      currentTrack && !currentTrack.info.isStream && currentTrack.info.isSeekable ? Math.max(0, player.position || 0) : 0;
    const wasPaused = player.paused;

    let movedMsg = `Staying on cleanest node \`${prevNodeId}\``;
    if (bestNode && bestNode.id !== prevNodeId) {
      const switched = await switchPlayerNodeSafe(player, bestNode);
      if (switched) {
        movedMsg = `Switched audio node \`${prevNodeId}\` → \`${bestNode.id}\``;
        if (currentTrack) {
          const req = (currentTrack.requester as any) || { id: interaction.user.id, username: interaction.user.username };
          const fresh = await resolveTrackFreshOnNode(bestNode, currentTrack, req);
          if (fresh) {
            await player
              .play({
                clientTrack: fresh,
                ...(resumePos > 0 ? { position: resumePos } : {}),
                noReplace: false,
                paused: wasPaused,
              })
              .catch(() => {});
          }
        }
      } else {
        movedMsg = `Refreshed on node \`${prevNodeId}\``;
      }
    }

    const activeNode = player.node;
    const sysCpu = ((activeNode?.stats?.cpu?.systemLoad ?? 0) * 100).toFixed(1);
    const lavaCpu = ((activeNode?.stats?.cpu?.lavalinkLoad ?? 0) * 100).toFixed(1);
    const playersCount = activeNode?.stats?.playingPlayers ?? 0;

    await client.controller.refresh(interaction.guildId);
    await interaction.editReply({
      embeds: [
        createSuccessEmbed(
          `Audio quality & stability refreshed!\n` +
            `• **Mode:** Pure Lossless Opus Passthrough (\`Volume 100%\`, all EQ/DSP filters cleared)\n` +
            `• **Audio Node:** ${movedMsg}\n` +
            `• **Node Load:** \`${sysCpu}% sys\` / \`${lavaCpu}% audio\` • \`${playersCount}\` playing`,
          "🎧 Audio Quality Fixed"
        ),
      ],
    });
  },
};

export const audioCommands: CommandModule[] = [
  volumeCommand,
  filterCommand,
  equalizerCommand,
  speedCommand,
  pitchCommand,
  lyricsCommand,
  radioCommand,
  fixAudioCommand,
];
