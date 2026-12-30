import {
  ActionRowBuilder,
  ButtonInteraction,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { COLORS, EMOJI } from "../config/constants.js";
import { CTRL_ID } from "../music/ControllerManager.js";
import { applyFilterPreset } from "../music/FilterPresets.js";
import { enqueueMusic } from "../music/UniversalResolver.js";
import { createAddedTrackEmbed, createErrorEmbed, createInfoEmbed, createSuccessEmbed } from "../utils/embeds.js";
import { formatDuration, truncate } from "../utils/format.js";
import { checkUserVoice, countHumanListeners, hasDjPrivileges, voteSkipManager } from "../utils/permissions.js";
import type { DecibelClient } from "../types/bot.js";

const MODAL_ADD_TRACK = "modal:addtrack";
const MODAL_ADD_INPUT = "modal:addtrack:query";
const MODAL_CREATE_PLAYLIST_SAVE = "modal:saveplaylist";
const MODAL_PLAYLIST_NAME_INPUT = "modal:saveplaylist:name";
const SELECT_SAVE_PLAYLIST = "select:saveplaylist";

export async function handleButtonInteraction(
  client: DecibelClient,
  interaction: ButtonInteraction
): Promise<void> {
  if (!interaction.guildId || !interaction.guild) return;
  const member = interaction.member as GuildMember;
  const customId = interaction.customId;

  // Queue pagination & shuffle buttons
  if (customId.startsWith("queue:")) {
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player) {
      await interaction.reply({
        embeds: [createErrorEmbed("There is no active music player.")],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const [, action, pageStr] = customId.split(":");
    const page = Number(pageStr) || 1;
    if (action === "shuffle") {
      const vcCheck = checkUserVoice(member, player);
      if (!vcCheck.ok) {
        await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
        return;
      }
      await player.queue.shuffle();
      await client.controller.refresh(interaction.guildId);
    }
    const view = client.controller.buildQueueView(player, page);
    await interaction.update({ embeds: [view.embed], components: view.components });
    return;
  }

  // Add Track Modal trigger (works even when idle!)
  if (customId === CTRL_ID.ADD_MODAL) {
    const player = client.lavalink.getPlayer(interaction.guildId);
    const vcCheck = checkUserVoice(member, player, Boolean(player));
    if (!vcCheck.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    const modal = new ModalBuilder()
      .setCustomId(MODAL_ADD_TRACK)
      .setTitle("Add Track or Any Link");

    const input = new TextInputBuilder()
      .setCustomId(MODAL_ADD_INPUT)
      .setLabel("Song name or URL (YouTube, Spotify, etc.)")
      .setPlaceholder("Paste any link or type a song/artist name...")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(500);

    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  const player = client.lavalink.getPlayer(interaction.guildId);

  // Queue button (viewable by anyone!)
  if (customId === CTRL_ID.QUEUE) {
    if (!player) {
      await interaction.reply({
        embeds: [createInfoEmbed("The queue is currently empty.")],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const view = client.controller.buildQueueView(player, 1);
    await interaction.reply({
      embeds: [view.embed],
      components: view.components,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Lyrics button (viewable by anyone!)
  if (customId === CTRL_ID.LYRICS) {
    if (!player?.queue.current) {
      await interaction.reply({
        embeds: [createErrorEmbed("No track is currently playing.")],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const lyrics = await client.lyrics.fetchForTrack(player, player.queue.current);
    if (!lyrics) {
      await interaction.editReply({
        embeds: [createErrorEmbed(`No lyrics found for **${player.queue.current.info.title}**.`)],
      });
      return;
    }
    const pages = client.lyrics.paginateLyrics(lyrics.plainText, 3500);
    const embed = new EmbedBuilder()
      .setColor(COLORS.PRIMARY)
      .setTitle(`${EMOJI.LYRICS} ${truncate(lyrics.title, 180)}`)
      .setDescription(pages[0])
      .setFooter({ text: `${lyrics.artist} • Source: ${lyrics.source} • Page 1/${pages.length}` });
    await interaction.editReply({ embeds: [embed] });
    return;
  }

  // Save current track to personal playlist
  if (customId === CTRL_ID.SAVE) {
    if (!player?.queue.current) {
      await interaction.reply({
        embeds: [createErrorEmbed("No track is currently playing to save.")],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const playlists = client.db.listUserPlaylists(interaction.user.id);
    if (playlists.length === 0) {
      const modal = new ModalBuilder()
        .setCustomId(MODAL_CREATE_PLAYLIST_SAVE)
        .setTitle("Create Playlist & Save Track");
      const nameInput = new TextInputBuilder()
        .setCustomId(MODAL_PLAYLIST_NAME_INPUT)
        .setLabel("New Playlist Name")
        .setPlaceholder("Favorites")
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(64);
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(nameInput));
      await interaction.showModal(modal);
      return;
    }

    const menu = new StringSelectMenuBuilder()
      .setCustomId(SELECT_SAVE_PLAYLIST)
      .setPlaceholder("Choose a playlist to save the current track...")
      .addOptions(
        playlists.slice(0, 24).map((p) => ({
          label: truncate(p.name, 90),
          value: String(p.id),
          description: `${p.trackCount ?? 0} track(s)`,
        }))
      );

    await interaction.reply({
      embeds: [createInfoEmbed(`Select a playlist to save **${truncate(player.queue.current.info.title, 80)}**:`)],
      components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // All remaining controller buttons require an active player & matching VC
  if (!player) {
    await interaction.reply({
      embeds: [createErrorEmbed("No active music player in this server.")],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const vcCheck = checkUserVoice(member, player, true);
  if (!vcCheck.ok) {
    await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
    return;
  }

  const settings = client.db.getGuildSettings(interaction.guildId);
  const isDj = hasDjPrivileges(member, settings, player);

  // Vote-Skip handling for non-DJ users clicking Skip
  if (customId === CTRL_ID.SKIP && !isDj) {
    const current = player.queue.current;
    if (!current) {
      await interaction.reply({ embeds: [createErrorEmbed("Nothing is playing.")], flags: MessageFlags.Ephemeral });
      return;
    }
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
            `${EMOJI.SKIP} **Vote Skip:** \`${vote.count}/${vote.required}\` votes needed to skip **${truncate(current.info.title, 60)}**.`
          ),
        ],
      });
      return;
    }
  } else if (!isDj) {
    await interaction.reply({
      embeds: [
        createErrorEmbed(
          `This control requires the <@&${settings.djRoleId}> role, Manage Server permission, or being alone in the voice channel.`
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferUpdate();

  switch (customId) {
    case CTRL_ID.PLAY_PAUSE: {
      if (player.paused) {
        await player.resume();
      } else {
        await player.pause();
      }
      break;
    }
    case CTRL_ID.SKIP: {
      if (player.queue.tracks.length > 0) {
        await player.skip(0, false);
      } else {
        await player.stopPlaying(true, false);
        await client.stay247.handleQueueEnd(player);
      }
      break;
    }
    case CTRL_ID.PREV: {
      const prev = await player.queue.shiftPrevious();
      if (prev) {
        await player.play({ clientTrack: prev });
      }
      break;
    }
    case CTRL_ID.STOP: {
      const stay247 = client.db.get247Config(interaction.guildId);
      if (stay247?.enabled) {
        // True 24/7 mode: stop playback & clear queue, NEVER leave VC!
        await player.stopPlaying(true, false);
      } else {
        await player.destroy("stopped_by_user");
      }
      break;
    }
    case CTRL_ID.SHUFFLE: {
      if (player.queue.tracks.length >= 2) {
        await player.queue.shuffle();
      }
      break;
    }
    case CTRL_ID.LOOP: {
      const nextMode =
        player.repeatMode === "off"
          ? "track"
          : player.repeatMode === "track"
            ? "queue"
            : "off";
      await player.setRepeatMode(nextMode);
      break;
    }
    case CTRL_ID.VOL_DOWN: {
      const nextVol = Math.max(0, player.volume - 10);
      await player.setVolume(nextVol);
      break;
    }
    case CTRL_ID.VOL_UP: {
      const nextVol = Math.min(150, player.volume + 10);
      await player.setVolume(nextVol);
      break;
    }
    case CTRL_ID.AUTOPLAY: {
      const currentAuto = Boolean(player.getData<boolean>("autoplay"));
      player.setData("autoplay", !currentAuto);
      break;
    }
    case CTRL_ID.REWIND: {
      if (player.queue.current?.info.isSeekable) {
        const target = Math.max(0, player.position - 15_000);
        await player.seek(target);
      }
      break;
    }
    case CTRL_ID.FORWARD: {
      const cur = player.queue.current;
      if (cur?.info.isSeekable && cur.info.duration > 0) {
        const target = Math.min(cur.info.duration - 1000, player.position + 15_000);
        await player.seek(Math.max(0, target));
      }
      break;
    }
  }

  await client.controller.refresh(interaction.guildId);
}

export async function handleSelectMenuInteraction(
  client: DecibelClient,
  interaction: StringSelectMenuInteraction
): Promise<void> {
  if (!interaction.guildId || !interaction.guild) return;
  const member = interaction.member as GuildMember;

  // Save current track to selected playlist
  if (interaction.customId === SELECT_SAVE_PLAYLIST) {
    const player = client.lavalink.getPlayer(interaction.guildId);
    const current = player?.queue.current;
    if (!current) {
      await interaction.update({
        embeds: [createErrorEmbed("No track is currently playing.")],
        components: [],
      });
      return;
    }
    const playlistId = Number(interaction.values[0]);
    const customUri = (current.userData as Record<string, unknown> | undefined)?.originalUri as string | undefined;
    client.db.addPlaylistTracks(playlistId, [
      {
        title: current.info.title || "Unknown",
        author: current.info.author || "Unknown",
        uri: customUri || current.info.uri || "",
        durationMs: current.info.duration || 0,
        artworkUrl: current.info.artworkUrl || null,
        sourceName: current.info.sourceName || "unknown",
      },
    ]);
    await interaction.update({
      embeds: [createSuccessEmbed(`Saved **${truncate(current.info.title, 80)}** to your playlist!`)],
      components: [],
    });
    return;
  }

  // Search picker menu (`search:pick:<guildId>`)
  if (interaction.customId === "search:pick") {
    const selectedUrl = interaction.values[0];
    const player = client.lavalink.getPlayer(interaction.guildId);
    const vcCheck = checkUserVoice(member, player, Boolean(player));
    if (!vcCheck.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferUpdate();
    const outcome = await enqueueMusic(client, {
      guildId: interaction.guildId,
      voiceChannelId: vcCheck.voiceChannel!.id,
      textChannelId: interaction.channelId,
      query: selectedUrl,
      requester: {
        id: interaction.user.id,
        username: interaction.user.username,
        avatar: interaction.user.displayAvatarURL(),
      },
    });
    if (!outcome.ok || !outcome.firstTrack) {
      await interaction.editReply({ embeds: [createErrorEmbed(outcome.message)], components: [] });
      return;
    }
    await interaction.editReply({
      embeds: [
        createAddedTrackEmbed(
          outcome.firstTrack,
          outcome.player?.queue.tracks.length ?? 0,
          Boolean(outcome.startedImmediately)
        ),
      ],
      components: [],
    });
    return;
  }

  // DSP Audio Filter Preset menu
  if (interaction.customId === CTRL_ID.FILTER_SELECT) {
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player) {
      await interaction.reply({ embeds: [createErrorEmbed("No active player.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const vcCheck = checkUserVoice(member, player, true);
    if (!vcCheck.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    const settings = client.db.getGuildSettings(interaction.guildId);
    if (!hasDjPrivileges(member, settings, player)) {
      await interaction.reply({
        embeds: [createErrorEmbed(`Changing audio filters requires the <@&${settings.djRoleId}> role or Manage Server.`)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferUpdate();
    const presetId = interaction.values[0];
    await applyFilterPreset(player, presetId);
    await client.controller.refresh(interaction.guildId);
  }
}

export async function handleModalInteraction(
  client: DecibelClient,
  interaction: ModalSubmitInteraction
): Promise<void> {
  if (!interaction.guildId || !interaction.guild) return;
  const member = interaction.member as GuildMember;

  if (interaction.customId === MODAL_ADD_TRACK) {
    const query = interaction.fields.getTextInputValue(MODAL_ADD_INPUT).trim();
    const player = client.lavalink.getPlayer(interaction.guildId);
    const vcCheck = checkUserVoice(member, player, Boolean(player));
    if (!vcCheck.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vcCheck.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const outcome = await enqueueMusic(client, {
      guildId: interaction.guildId,
      voiceChannelId: vcCheck.voiceChannel!.id,
      textChannelId: interaction.channelId!,
      query,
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
            `Queued **${outcome.addedCount}** tracks from **${truncate(outcome.result.playlistName || "Playlist", 80)}** (Tier ${outcome.result.tierUsed}).`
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
    return;
  }

  if (interaction.customId === MODAL_CREATE_PLAYLIST_SAVE) {
    const name = interaction.fields.getTextInputValue(MODAL_PLAYLIST_NAME_INPUT).trim();
    const player = client.lavalink.getPlayer(interaction.guildId);
    const current = player?.queue.current;
    if (!current) {
      await interaction.reply({ embeds: [createErrorEmbed("No track is currently playing.")], flags: MessageFlags.Ephemeral });
      return;
    }

    let playlist = client.db.getPlaylistByName(interaction.user.id, name);
    if (!playlist) {
      playlist = client.db.createPlaylist(interaction.user.id, name, interaction.guildId, false);
    }

    const customUri = (current.userData as Record<string, unknown> | undefined)?.originalUri as string | undefined;
    client.db.addPlaylistTracks(playlist.id, [
      {
        title: current.info.title || "Unknown",
        author: current.info.author || "Unknown",
        uri: customUri || current.info.uri || "",
        durationMs: current.info.duration || 0,
        artworkUrl: current.info.artworkUrl || null,
        sourceName: current.info.sourceName || "unknown",
      },
    ]);

    await interaction.reply({
      embeds: [
        createSuccessEmbed(
          `Saved **${truncate(current.info.title, 80)}** (\`${formatDuration(current.info.duration, current.info.isStream)}\`) to playlist **${playlist.name}**!`
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
  }
}
