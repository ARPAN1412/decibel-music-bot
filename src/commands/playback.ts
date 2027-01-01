import {
  ActionRowBuilder,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
} from "discord.js";
import type { SearchPlatform } from "lavalink-client";
import { COLORS, EMOJI } from "../config/constants.js";
import { enqueueMusic } from "../music/UniversalResolver.js";
import { getHealthyNodesOrderedFromManager, markNodeRateLimited, pickHealthyNode } from "../music/LavalinkManager.js";
import {
  createAddedTrackEmbed,
  createErrorEmbed,
  createInfoEmbed,
  createSuccessEmbed,
  createWarnEmbed,
  formatTrackLink,
} from "../utils/embeds.js";
import { formatDuration, isValidHttpUrl, parseTimeToMs, truncate } from "../utils/format.js";
import { checkUserVoice, countHumanListeners, hasDjPrivileges, voteSkipManager } from "../utils/permissions.js";
import type { CommandModule, DecibelClient } from "../types/bot.js";

const lastAutocompleteByUser = new Map<string, number>();

const playCommand: CommandModule = {
  name: "play",
  category: "Playback",
  aliases: ["p"],
  usage: "<song name or any URL>",
  data: new SlashCommandBuilder()
    .setName("play")
    .setDescription("Play any song, playlist, or link (YouTube, Spotify, SoundCloud, TikTok, IG, X, Radio & 1,700+ sites)")
    .addStringOption((opt) =>
      opt
        .setName("query")
        .setDescription("Song title, artist, or any supported URL")
        .setRequired(true)
        .setAutocomplete(true)
    )
    .addStringOption((opt) =>
      opt
        .setName("source")
        .setDescription("Preferred search engine (only for text queries)")
        .addChoices(
          { name: "YouTube Music (Default)", value: "ytmsearch" },
          { name: "YouTube", value: "ytsearch" },
          { name: "SoundCloud", value: "scsearch" },
          { name: "Spotify", value: "spsearch" },
          { name: "Deezer", value: "dzsearch" }
        )
    ),
  async autocomplete(client, interaction) {
    const focused = interaction.options.getFocused().trim();
    // Skip short queries or URLs so autocomplete never floods low-CPU cloud containers
    if (!focused || focused.length < 4 || isValidHttpUrl(focused)) {
      await interaction.respond([]).catch(() => {});
      return;
    }
    const now = Date.now();
    const last = lastAutocompleteByUser.get(interaction.user.id) || 0;
    if (now - last < 2500) {
      await interaction.respond([]).catch(() => {});
      return;
    }
    lastAutocompleteByUser.set(interaction.user.id, now);
    try {
      const node = pickHealthyNode(client, undefined, { forAutocomplete: true });
      if (!node) {
        await interaction.respond([]).catch(() => {});
        return;
      }
      // Enforce a strict 1.5s budget so autocomplete never delays a follow-up /play command (ytsearch is ~735ms on Cratehost!)
      const res = await Promise.race([
        node.search({ query: focused, source: "ytsearch" }, interaction.user, false),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      if (res && !res.loadType) {
        markNodeRateLimited(node.id, 180_000);
        await interaction.respond([]).catch(() => {});
        return;
      }
      const tracks = (res?.tracks || []).slice(0, 6);
      const choices = tracks
        .filter((t) => t.info?.title && t.info?.uri)
        .map((t) => ({
          name: truncate(`${t.info.title} — ${t.info.author} (${formatDuration(t.info.duration, t.info.isStream)})`, 98),
          value: t.info.uri!.slice(0, 100),
        }));
      await interaction.respond(choices).catch(() => {});
    } catch {
      await interaction.respond([]).catch(() => {});
    }
  },
  async execute(client, interaction) {
    if (!interaction.guildId || !interaction.guild) return;
    // Defer IMMEDIATELY as the very first async call so Discord's 3-second ACK deadline NEVER expires!
    await interaction.deferReply();

    const member = interaction.member as GuildMember;
    const player = client.lavalink.getPlayer(interaction.guildId);
    const vcCheck = checkUserVoice(member, player, Boolean(player));
    if (!vcCheck.ok) {
      await interaction.editReply({ embeds: [createErrorEmbed(vcCheck.reason!)] });
      return;
    }

    const query = interaction.options.getString("query", true);
    const source = (interaction.options.getString("source") || undefined) as SearchPlatform | undefined;

    const outcome = await enqueueMusic(client, {
      guildId: interaction.guildId,
      voiceChannelId: vcCheck.voiceChannel!.id,
      textChannelId: interaction.channelId,
      query,
      preferredSource: source,
      requester: {
        id: interaction.user.id,
        username: interaction.user.username,
        avatar: interaction.user.displayAvatarURL(),
      },
    });

    if (!outcome.ok) {
      await interaction.editReply({ embeds: [createErrorEmbed(outcome.message)] });
      return;
    }

    if (outcome.result?.loadType === "playlist") {
      await interaction.editReply({
        embeds: [
          createSuccessEmbed(
            `Queued **${outcome.addedCount}** tracks from **${truncate(outcome.result.playlistName || "Playlist", 90)}** (Resolver Tier ${outcome.result.tierUsed}).`,
            `${EMOJI.QUEUE} Playlist Loaded`
          ),
        ],
      });
    } else if (outcome.firstTrack) {
      await interaction.editReply({
        embeds: [
          createAddedTrackEmbed(
            outcome.firstTrack,
            outcome.player?.queue.tracks.length ?? 0,
            Boolean(outcome.startedImmediately)
          ),
        ],
      });
    }
  },
  async executePrefix(client, message, args) {
    if (!message.guildId || !message.member) return;
    const query = args.join(" ").trim() || message.attachments.first()?.url;
    if (!query) {
      await message.reply({ embeds: [createErrorEmbed("Provide a song name, URL, or attach an audio file!")] });
      return;
    }
    const player = client.lavalink.getPlayer(message.guildId);
    const vcCheck = checkUserVoice(message.member, player, Boolean(player));
    if (!vcCheck.ok) {
      await message.reply({ embeds: [createErrorEmbed(vcCheck.reason!)] });
      return;
    }
    const outcome = await enqueueMusic(client, {
      guildId: message.guildId,
      voiceChannelId: vcCheck.voiceChannel!.id,
      textChannelId: message.channelId,
      query,
      requester: {
        id: message.author.id,
        username: message.author.username,
        avatar: message.author.displayAvatarURL(),
      },
    });
    if (!outcome.ok) {
      await message.reply({ embeds: [createErrorEmbed(outcome.message)] });
      return;
    }
    if (outcome.result?.loadType === "playlist") {
      await message.reply({
        embeds: [createSuccessEmbed(`Queued **${outcome.addedCount}** tracks from **${outcome.result.playlistName || "Playlist"}**.`)],
      });
    } else if (outcome.firstTrack) {
      await message.reply({
        embeds: [
          createAddedTrackEmbed(
            outcome.firstTrack,
            outcome.player?.queue.tracks.length ?? 0,
            Boolean(outcome.startedImmediately)
          ),
        ],
      });
    }
  },
};

const playNextCommand: CommandModule = {
  name: "playnext",
  category: "Playback",
  aliases: ["pn"],
  usage: "<song name or URL>",
  data: new SlashCommandBuilder()
    .setName("playnext")
    .setDescription("Insert a track or link at the very front of the queue")
    .addStringOption((opt) => opt.setName("query").setDescription("Song name or URL").setRequired(true)),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    await interaction.deferReply();
    const member = interaction.member as GuildMember;
    const player = client.lavalink.getPlayer(interaction.guildId);
    const vcCheck = checkUserVoice(member, player, Boolean(player));
    if (!vcCheck.ok) {
      await interaction.editReply({ embeds: [createErrorEmbed(vcCheck.reason!)] });
      return;
    }
    const outcome = await enqueueMusic(client, {
      guildId: interaction.guildId,
      voiceChannelId: vcCheck.voiceChannel!.id,
      textChannelId: interaction.channelId,
      query: interaction.options.getString("query", true),
      playNext: true,
      requester: {
        id: interaction.user.id,
        username: interaction.user.username,
        avatar: interaction.user.displayAvatarURL(),
      },
    });
    if (!outcome.ok || !outcome.firstTrack) {
      await interaction.editReply({ embeds: [createErrorEmbed(outcome.message)] });
      return;
    }
    await interaction.editReply({
      embeds: [createAddedTrackEmbed(outcome.firstTrack, 1, Boolean(outcome.startedImmediately))],
    });
  },
};

const playFileCommand: CommandModule = {
  name: "playfile",
  category: "Playback",
  data: new SlashCommandBuilder()
    .setName("playfile")
    .setDescription("Play an audio or video file uploaded directly to Discord (.mp3, .wav, .ogg, .flac, .mp4, .webm)")
    .addAttachmentOption((opt) => opt.setName("file").setDescription("Audio or video attachment").setRequired(true)),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    await interaction.deferReply();
    const member = interaction.member as GuildMember;
    const player = client.lavalink.getPlayer(interaction.guildId);
    const vcCheck = checkUserVoice(member, player, Boolean(player));
    if (!vcCheck.ok) {
      await interaction.editReply({ embeds: [createErrorEmbed(vcCheck.reason!)] });
      return;
    }
    const file = interaction.options.getAttachment("file", true);
    const outcome = await enqueueMusic(client, {
      guildId: interaction.guildId,
      voiceChannelId: vcCheck.voiceChannel!.id,
      textChannelId: interaction.channelId,
      query: file.url,
      requester: {
        id: interaction.user.id,
        username: interaction.user.username,
        avatar: interaction.user.displayAvatarURL(),
      },
    });
    if (!outcome.ok || !outcome.firstTrack) {
      await interaction.editReply({ embeds: [createErrorEmbed(outcome.message)] });
      return;
    }
    outcome.firstTrack.info.title = file.name || outcome.firstTrack.info.title;
    await client.controller.refresh(interaction.guildId);
    await interaction.editReply({
      embeds: [
        createAddedTrackEmbed(
          outcome.firstTrack,
          outcome.player?.queue.tracks.length ?? 0,
          Boolean(outcome.startedImmediately)
        ),
      ],
    });
  },
};

const searchCommand: CommandModule = {
  name: "search",
  category: "Playback",
  aliases: ["find"],
  data: new SlashCommandBuilder()
    .setName("search")
    .setDescription("Search across YouTube, YouTube Music, SoundCloud, or Spotify and pick a result")
    .addStringOption((opt) => opt.setName("query").setDescription("Search query").setRequired(true))
    .addStringOption((opt) =>
      opt
        .setName("source")
        .setDescription("Platform to search")
        .addChoices(
          { name: "YouTube Music", value: "ytmsearch" },
          { name: "YouTube", value: "ytsearch" },
          { name: "SoundCloud", value: "scsearch" },
          { name: "Spotify", value: "spsearch" }
        )
    ),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const nodes = getHealthyNodesOrderedFromManager(client.lavalink);
    if (nodes.length === 0) {
      await interaction.reply({ embeds: [createErrorEmbed("Lavalink audio engine is reconnecting...")], flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const query = interaction.options.getString("query", true);
    const source = (interaction.options.getString("source") || "ytmsearch") as SearchPlatform;
    const fallbackSources: SearchPlatform[] = [...new Set<SearchPlatform>([source, "ytmsearch", "ytsearch", "dzsearch", "scsearch"])];
    let tracks: any[] = [];
    outer: for (const src of fallbackSources) {
      for (const node of nodes) {
        try {
          const res = await node.search({ query, source: src }, interaction.user, false);
          if (!res || !res.loadType) {
            markNodeRateLimited(node.id, 180_000);
            continue;
          }
          if (res.tracks?.length) {
            tracks = res.tracks.slice(0, 10);
            break outer;
          }
        } catch {
          // try next node/source
        }
      }
    }
    if (tracks.length === 0) {
      await interaction.editReply({ embeds: [createErrorEmbed(`No search results found for **${query}**.`)] });
      return;
    }

    const lines = tracks.map(
      (t, i) => `\`${i + 1}.\` **${truncate(t.info.title, 65)}** — ${truncate(t.info.author, 30)} (\`${formatDuration(t.info.duration, t.info.isStream)}\`)`
    );

    const menu = new StringSelectMenuBuilder()
      .setCustomId("search:pick")
      .setPlaceholder("Pick a track to play...")
      .addOptions(
        tracks
          .filter((t) => Boolean(t.info.uri))
          .map((t, i) => ({
            label: truncate(`${i + 1}. ${t.info.title}`, 95),
            description: truncate(`${t.info.author} • ${formatDuration(t.info.duration, t.info.isStream)}`, 95),
            value: t.info.uri!.slice(0, 100),
          }))
      );

    await interaction.editReply({
      embeds: [createInfoEmbed(lines.join("\n"), `🔍 Search Results for "${truncate(query, 60)}"`)],
      components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
    });
  },
};

const pauseCommand: CommandModule = {
  name: "pause",
  category: "Playback",
  data: new SlashCommandBuilder().setName("pause").setDescription("Pause current playback"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player?.queue.current) {
      await interaction.reply({ embeds: [createErrorEmbed("Nothing is currently playing.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const member = interaction.member as GuildMember;
    const vcCheck = checkUserVoice(member, player, true);
    if (!vcCheck.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    if (player.paused) {
      await interaction.reply({ embeds: [createWarnEmbed("Playback is already paused.")], flags: MessageFlags.Ephemeral });
      return;
    }
    await player.pause();
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`${EMOJI.PAUSE} Playback paused.`)] });
  },
  async executePrefix(client, message) {
    if (!message.guildId || !message.member) return;
    const player = client.lavalink.getPlayer(message.guildId);
    if (!player?.queue.current) return void message.reply({ embeds: [createErrorEmbed("Nothing is playing.")] });
    const vc = checkUserVoice(message.member, player, true);
    if (!vc.ok) return void message.reply({ embeds: [createErrorEmbed(vc.reason!)] });
    await player.pause();
    await client.controller.refresh(message.guildId);
    await message.reply({ embeds: [createSuccessEmbed(`${EMOJI.PAUSE} Paused.`)] });
  },
};

const resumeCommand: CommandModule = {
  name: "resume",
  category: "Playback",
  aliases: ["unpause"],
  data: new SlashCommandBuilder().setName("resume").setDescription("Resume paused playback"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player?.queue.current) {
      await interaction.reply({ embeds: [createErrorEmbed("Nothing is currently loaded.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const vcCheck = checkUserVoice(interaction.member as GuildMember, player, true);
    if (!vcCheck.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    if (!player.paused) {
      await interaction.reply({ embeds: [createWarnEmbed("Playback is already running.")], flags: MessageFlags.Ephemeral });
      return;
    }
    await player.resume();
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`${EMOJI.PLAY} Playback resumed.`)] });
  },
  async executePrefix(client, message) {
    if (!message.guildId || !message.member) return;
    const player = client.lavalink.getPlayer(message.guildId);
    if (!player?.queue.current) return void message.reply({ embeds: [createErrorEmbed("Nothing is paused.")] });
    await player.resume();
    await client.controller.refresh(message.guildId);
    await message.reply({ embeds: [createSuccessEmbed(`${EMOJI.PLAY} Resumed.`)] });
  },
};

const skipCommand: CommandModule = {
  name: "skip",
  category: "Playback",
  aliases: ["s", "next"],
  data: new SlashCommandBuilder()
    .setName("skip")
    .setDescription("Skip the current track (supports DJ / Vote-Skip)")
    .addIntegerOption((opt) =>
      opt.setName("amount").setDescription("Number of tracks to skip (default 1)").setMinValue(1).setMaxValue(100)
    ),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player?.queue.current) {
      await interaction.reply({ embeds: [createErrorEmbed("Nothing is playing to skip.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const member = interaction.member as GuildMember;
    const vcCheck = checkUserVoice(member, player, true);
    if (!vcCheck.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }

    const settings = client.db.getGuildSettings(interaction.guildId);
    const current = player.queue.current;
    if (!hasDjPrivileges(member, settings, player)) {
      const humans = countHumanListeners(vcCheck.voiceChannel);
      const vote = voteSkipManager.registerVote(
        interaction.guildId,
        current.info.identifier || current.info.title,
        member.id,
        humans,
        settings.voteSkipRatio
      );
      if (!vote.passed) {
        await interaction.reply({
          embeds: [
            createInfoEmbed(
              `${EMOJI.SKIP} **Vote Skip:** \`${vote.count}/${vote.required}\` votes to skip **${truncate(current.info.title, 70)}**.`
            ),
          ],
        });
        return;
      }
    }

    const amount = interaction.options.getInteger("amount") || 1;
    const skippedTitle = current.info.title;
    if (player.queue.tracks.length === 0) {
      await player.stopPlaying(true, false);
      await client.stay247.handleQueueEnd(player);
      await interaction.reply({ embeds: [createSuccessEmbed(`${EMOJI.SKIP} Skipped **${truncate(skippedTitle, 70)}** (queue now empty).`)] });
      return;
    }

    const targetIndex = Math.min(amount - 1, player.queue.tracks.length - 1);
    await player.skip(targetIndex, false);
    await interaction.reply({
      embeds: [createSuccessEmbed(`${EMOJI.SKIP} Skipped **${amount === 1 ? truncate(skippedTitle, 70) : `${amount} tracks`}**.`)],
    });
  },
  async executePrefix(client, message) {
    if (!message.guildId || !message.member) return;
    const player = client.lavalink.getPlayer(message.guildId);
    if (!player?.queue.current) return void message.reply({ embeds: [createErrorEmbed("Nothing is playing.")] });
    const vc = checkUserVoice(message.member, player, true);
    if (!vc.ok) return void message.reply({ embeds: [createErrorEmbed(vc.reason!)] });
    const title = player.queue.current.info.title;
    if (player.queue.tracks.length > 0) {
      await player.skip(0, false);
    } else {
      await player.stopPlaying(true, false);
      await client.stay247.handleQueueEnd(player);
    }
    await message.reply({ embeds: [createSuccessEmbed(`${EMOJI.SKIP} Skipped **${truncate(title, 70)}**.`)] });
  },
};

const skiptoCommand: CommandModule = {
  name: "skipto",
  category: "Playback",
  aliases: ["jump"],
  data: new SlashCommandBuilder()
    .setName("skipto")
    .setDescription("Jump directly to a track position in the queue")
    .addIntegerOption((opt) => opt.setName("position").setDescription("1-based position in the queue").setRequired(true).setMinValue(1)),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player || player.queue.tracks.length === 0) {
      await interaction.reply({ embeds: [createErrorEmbed("The queue has no upcoming tracks.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const vcCheck = checkUserVoice(interaction.member as GuildMember, player, true);
    if (!vcCheck.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    const pos = interaction.options.getInteger("position", true);
    if (pos > player.queue.tracks.length) {
      await interaction.reply({
        embeds: [createErrorEmbed(`Invalid position. Queue has **${player.queue.tracks.length}** tracks.`)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const target = player.queue.tracks[pos - 1];
    await player.skip(pos - 1, false);
    await interaction.reply({
      embeds: [createSuccessEmbed(`${EMOJI.SKIP} Jumped to **#${pos} — ${truncate(target.info.title, 70)}**.`)],
    });
  },
};

const previousCommand: CommandModule = {
  name: "previous",
  category: "Playback",
  aliases: ["prev", "back"],
  data: new SlashCommandBuilder().setName("previous").setDescription("Play the previously played track"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player || player.queue.previous.length === 0) {
      await interaction.reply({ embeds: [createErrorEmbed("No previous track in history.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const vcCheck = checkUserVoice(interaction.member as GuildMember, player, true);
    if (!vcCheck.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    const prev = await player.queue.shiftPrevious();
    if (!prev) {
      await interaction.reply({ embeds: [createErrorEmbed("No previous track available.")], flags: MessageFlags.Ephemeral });
      return;
    }
    await player.play({ clientTrack: prev });
    await interaction.reply({
      embeds: [createSuccessEmbed(`${EMOJI.PREV} Playing previous track: **${truncate(prev.info.title, 70)}**.`)],
    });
  },
};

const replayCommand: CommandModule = {
  name: "replay",
  category: "Playback",
  data: new SlashCommandBuilder().setName("replay").setDescription("Restart the current track from 0:00"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player?.queue.current) {
      await interaction.reply({ embeds: [createErrorEmbed("Nothing is currently playing.")], flags: MessageFlags.Ephemeral });
      return;
    }
    if (!player.queue.current.info.isSeekable) {
      await interaction.reply({ embeds: [createErrorEmbed("Live streams cannot be replayed from the start.")], flags: MessageFlags.Ephemeral });
      return;
    }
    await player.seek(0);
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`🔄 Replaying **${truncate(player.queue.current.info.title, 70)}** from \`0:00\`.`)] });
  },
};

const seekCommand: CommandModule = {
  name: "seek",
  category: "Playback",
  data: new SlashCommandBuilder()
    .setName("seek")
    .setDescription("Seek to a specific timestamp (e.g., 1:30, 90s, 2m15s)")
    .addStringOption((opt) => opt.setName("time").setDescription("Timestamp (e.g. 1:30 or 90s)").setRequired(true)),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    const current = player?.queue.current;
    if (!player || !current) {
      await interaction.reply({ embeds: [createErrorEmbed("Nothing is currently playing.")], flags: MessageFlags.Ephemeral });
      return;
    }
    if (!current.info.isSeekable || current.info.isStream) {
      await interaction.reply({ embeds: [createErrorEmbed("This stream is not seekable.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const ms = parseTimeToMs(interaction.options.getString("time", true));
    if (ms === null || ms < 0 || ms > current.info.duration) {
      await interaction.reply({
        embeds: [createErrorEmbed(`Provide a valid timestamp between \`0:00\` and \`${formatDuration(current.info.duration)}\`.`)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await player.seek(ms);
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`⏩ Seeked to \`${formatDuration(ms)}\`.`)] });
  },
};

const stopCommand: CommandModule = {
  name: "stop",
  category: "Playback",
  data: new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Stop playback and clear the queue (stays in voice channel if 24/7 mode is ON)"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player) {
      await interaction.reply({ embeds: [createErrorEmbed("No active player.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const member = interaction.member as GuildMember;
    const vcCheck = checkUserVoice(member, player, true);
    if (!vcCheck.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    const settings = client.db.getGuildSettings(interaction.guildId);
    if (!hasDjPrivileges(member, settings, player)) {
      await interaction.reply({ embeds: [createErrorEmbed("Only DJs or Server Admins can stop playback.")], flags: MessageFlags.Ephemeral });
      return;
    }

    const stay247 = client.db.get247Config(interaction.guildId);
    if (stay247?.enabled) {
      await player.stopPlaying(true, false);
      await client.controller.refresh(interaction.guildId);
      await interaction.reply({
        embeds: [
          createSuccessEmbed(
            `${EMOJI.STOP} Stopped playback and cleared the queue. ${EMOJI.STAY_247} **24/7 mode is active**, so I am staying in <#${player.voiceChannelId}>.`
          ),
        ],
      });
      return;
    }

    await player.destroy("stopped_by_command");
    await interaction.reply({ embeds: [createSuccessEmbed(`${EMOJI.STOP} Stopped playback, cleared the queue, and disconnected.`)] });
  },
  async executePrefix(client, message) {
    if (!message.guildId || !message.member) return;
    const player = client.lavalink.getPlayer(message.guildId);
    if (!player) return void message.reply({ embeds: [createErrorEmbed("No active player.")] });
    const stay247 = client.db.get247Config(message.guildId);
    if (stay247?.enabled) {
      await player.stopPlaying(true, false);
      await client.controller.refresh(message.guildId);
      await message.reply({ embeds: [createSuccessEmbed(`${EMOJI.STOP} Stopped & cleared queue (staying in VC due to 24/7 mode).`)] });
    } else {
      await player.destroy("stopped_by_prefix");
      await message.reply({ embeds: [createSuccessEmbed(`${EMOJI.STOP} Stopped and disconnected.`)] });
    }
  },
};

const leaveCommand: CommandModule = {
  name: "leave",
  category: "Playback",
  aliases: ["dc", "disconnect"],
  data: new SlashCommandBuilder()
    .setName("leave")
    .setDescription("Disconnect the bot from the voice channel (blocked while 24/7 mode is enabled)"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const stay247 = client.db.get247Config(interaction.guildId);
    if (stay247?.enabled) {
      await interaction.reply({
        embeds: [
          createWarnEmbed(
            `${EMOJI.STAY_247} **24/7 Permanent Voice Mode is active** in <#${stay247.voiceChannelId}>, so I cannot leave!\nRun \`/247 off\` first if you want me to disconnect.`
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player) {
      await interaction.reply({ embeds: [createErrorEmbed("I am not connected to a voice channel.")], flags: MessageFlags.Ephemeral });
      return;
    }
    await player.destroy("leave_command");
    await interaction.reply({ embeds: [createSuccessEmbed("Disconnected from the voice channel.")] });
  },
};

const nowPlayingCommand: CommandModule = {
  name: "nowplaying",
  category: "Playback",
  aliases: ["np", "controller"],
  data: new SlashCommandBuilder()
    .setName("nowplaying")
    .setDescription("Show the live interactive Music Controller panel"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId) ?? null;
    const payload = client.controller.buildControllerPayload(interaction.guildId, player);
    await interaction.reply(payload);
  },
  async executePrefix(client, message) {
    if (!message.guildId) return;
    const player = client.lavalink.getPlayer(message.guildId) ?? null;
    const payload = client.controller.buildControllerPayload(message.guildId, player);
    await message.reply(payload);
  },
};

const grabCommand: CommandModule = {
  name: "grab",
  category: "Playback",
  aliases: ["dm"],
  data: new SlashCommandBuilder()
    .setName("grab")
    .setDescription("Send the currently playing track's details and link to your DMs"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    const current = player?.queue.current;
    if (!current) {
      await interaction.reply({ embeds: [createErrorEmbed("Nothing is currently playing.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const embed = new EmbedBuilder()
      .setColor(COLORS.PRIMARY)
      .setTitle(`${EMOJI.HEART} Saved Track from ${interaction.guild?.name || "Discord"}`)
      .setDescription(
        `${formatTrackLink(current, 120)}\n**Artist:** ${current.info.author}\n**Duration:** \`${formatDuration(current.info.duration, current.info.isStream)}\``
      )
      .setTimestamp();
    if (current.info.artworkUrl) embed.setThumbnail(current.info.artworkUrl);

    try {
      await interaction.user.send({ embeds: [embed] });
      await interaction.reply({
        embeds: [createSuccessEmbed("Sent the current track details to your DMs!")],
        flags: MessageFlags.Ephemeral,
      });
    } catch {
      await interaction.reply({
        embeds: [createErrorEmbed("I couldn't DM you. Please enable Direct Messages from server members.")],
        flags: MessageFlags.Ephemeral,
      });
    }
  },
};

export const playbackCommands: CommandModule[] = [
  playCommand,
  playNextCommand,
  playFileCommand,
  searchCommand,
  pauseCommand,
  resumeCommand,
  skipCommand,
  skiptoCommand,
  previousCommand,
  replayCommand,
  seekCommand,
  stopCommand,
  leaveCommand,
  nowPlayingCommand,
  grabCommand,
];
