import { GuildMember, MessageFlags, SlashCommandBuilder } from "discord.js";
import { EMOJI } from "../config/constants.js";
import { enqueueMusic } from "../music/UniversalResolver.js";
import { pickHealthyNode } from "../music/LavalinkManager.js";
import { createErrorEmbed, createInfoEmbed, createSuccessEmbed } from "../utils/embeds.js";
import { formatDuration, truncate } from "../utils/format.js";
import { checkUserVoice } from "../utils/permissions.js";
import type { CommandModule } from "../types/bot.js";

const playlistCommand: CommandModule = {
  name: "playlist",
  category: "Playlists",
  aliases: ["pl"],
  data: new SlashCommandBuilder()
    .setName("playlist")
    .setDescription("Manage your personal saved playlists stored in SQLite")
    .addSubcommand((sub) =>
      sub
        .setName("create")
        .setDescription("Create a new personal playlist")
        .addStringOption((opt) => opt.setName("name").setDescription("Playlist name").setRequired(true).setMaxLength(64))
    )
    .addSubcommand((sub) =>
      sub
        .setName("add")
        .setDescription("Add the currently playing track (or a link/search) to a playlist")
        .addStringOption((opt) => opt.setName("name").setDescription("Playlist name").setRequired(true))
        .addStringOption((opt) => opt.setName("query").setDescription("Optional link or song name (defaults to Now Playing)"))
    )
    .addSubcommand((sub) =>
      sub
        .setName("savequeue")
        .setDescription("Save the current track + entire queue into a playlist")
        .addStringOption((opt) => opt.setName("name").setDescription("Playlist name (created if needed)").setRequired(true).setMaxLength(64))
    )
    .addSubcommand((sub) =>
      sub
        .setName("import")
        .setDescription("Import an entire YouTube, Spotify, Deezer, or SoundCloud playlist URL")
        .addStringOption((opt) => opt.setName("name").setDescription("Target playlist name").setRequired(true).setMaxLength(64))
        .addStringOption((opt) => opt.setName("url").setDescription("External playlist URL").setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName("load")
        .setDescription("Load and play a saved playlist in your voice channel")
        .addStringOption((opt) => opt.setName("name").setDescription("Playlist name").setRequired(true))
        .addBooleanOption((opt) => opt.setName("shuffle").setDescription("Shuffle after loading"))
    )
    .addSubcommand((sub) => sub.setName("list").setDescription("List all of your saved playlists"))
    .addSubcommand((sub) =>
      sub
        .setName("view")
        .setDescription("View tracks inside a saved playlist")
        .addStringOption((opt) => opt.setName("name").setDescription("Playlist name").setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName("remove")
        .setDescription("Remove a track by position from a saved playlist")
        .addStringOption((opt) => opt.setName("name").setDescription("Playlist name").setRequired(true))
        .addIntegerOption((opt) => opt.setName("position").setDescription("1-based track index").setRequired(true).setMinValue(1))
    )
    .addSubcommand((sub) =>
      sub
        .setName("rename")
        .setDescription("Rename one of your playlists")
        .addStringOption((opt) => opt.setName("name").setDescription("Current playlist name").setRequired(true))
        .addStringOption((opt) => opt.setName("new_name").setDescription("New playlist name").setRequired(true).setMaxLength(64))
    )
    .addSubcommand((sub) =>
      sub
        .setName("delete")
        .setDescription("Delete one of your playlists")
        .addStringOption((opt) => opt.setName("name").setDescription("Playlist name").setRequired(true))
    ),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const sub = interaction.options.getSubcommand();
    const userId = interaction.user.id;

    if (sub === "create") {
      const name = interaction.options.getString("name", true).trim();
      if (client.db.getPlaylistByName(userId, name)) {
        await interaction.reply({ embeds: [createErrorEmbed(`You already have a playlist named **${name}**.`)], flags: MessageFlags.Ephemeral });
        return;
      }
      client.db.createPlaylist(userId, name, interaction.guildId);
      await interaction.reply({ embeds: [createSuccessEmbed(`Created playlist **${name}**!`)], flags: MessageFlags.Ephemeral });
      return;
    }

    if (sub === "list") {
      const list = client.db.listUserPlaylists(userId);
      if (list.length === 0) {
        await interaction.reply({
          embeds: [createInfoEmbed("You don't have any saved playlists yet. Create one with `/playlist create` or click ❤️ Save on the controller!")],
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const lines = list.map((p, i) => `\`${i + 1}.\` **${p.name}** — \`${p.trackCount ?? 0}\` track${p.trackCount === 1 ? "" : "s"}`);
      await interaction.reply({
        embeds: [createInfoEmbed(lines.join("\n"), `${EMOJI.HEART} Your Saved Playlists (${list.length})`)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === "view") {
      const name = interaction.options.getString("name", true);
      const pl = client.db.getPlaylistByName(userId, name);
      if (!pl) {
        await interaction.reply({ embeds: [createErrorEmbed(`Playlist **${name}** not found.`)], flags: MessageFlags.Ephemeral });
        return;
      }
      const tracks = client.db.getPlaylistTracks(pl.id);
      if (tracks.length === 0) {
        await interaction.reply({ embeds: [createInfoEmbed(`Playlist **${pl.name}** is empty.`)], flags: MessageFlags.Ephemeral });
        return;
      }
      const totalMs = tracks.reduce((sum, t) => sum + t.durationMs, 0);
      const preview = tracks
        .slice(0, 20)
        .map((t) => `\`${String(t.position).padStart(2, "0")}.\` [${truncate(t.title, 55)}](${t.uri || "https://youtube.com"}) — \`${formatDuration(t.durationMs)}\``);
      if (tracks.length > 20) preview.push(`*...and ${tracks.length - 20} more track(s).*`);
      await interaction.reply({
        embeds: [
          createInfoEmbed(
            preview.join("\n"),
            `${EMOJI.QUEUE} ${pl.name} (${tracks.length} tracks • ${formatDuration(totalMs)})`
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === "add") {
      const name = interaction.options.getString("name", true);
      const query = interaction.options.getString("query");
      let pl = client.db.getPlaylistByName(userId, name);
      if (!pl) pl = client.db.createPlaylist(userId, name, interaction.guildId);

      if (!query) {
        const current = client.lavalink.getPlayer(interaction.guildId)?.queue.current;
        if (!current) {
          await interaction.reply({ embeds: [createErrorEmbed("Nothing is playing — provide a `query` option.")], flags: MessageFlags.Ephemeral });
          return;
        }
        const uri = ((current.userData as Record<string, unknown> | undefined)?.originalUri as string) || current.info.uri || "";
        client.db.addPlaylistTracks(pl.id, [
          {
            title: current.info.title,
            author: current.info.author,
            uri,
            durationMs: current.info.duration || 0,
            artworkUrl: current.info.artworkUrl || null,
            sourceName: current.info.sourceName || "unknown",
          },
        ]);
        await interaction.reply({ embeds: [createSuccessEmbed(`Added **${truncate(current.info.title, 75)}** to **${pl.name}**.`)], flags: MessageFlags.Ephemeral });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const node = pickHealthyNode(client);
      if (!node) {
        await interaction.editReply({ embeds: [createErrorEmbed("Audio engine is currently reconnecting.")] });
        return;
      }
      const res = await node.search({ query }, interaction.user, false);
      const first = res?.tracks?.[0];
      if (!first) {
        await interaction.editReply({ embeds: [createErrorEmbed("Could not resolve that track.")] });
        return;
      }
      client.db.addPlaylistTracks(pl.id, [
        {
          title: first.info.title,
          author: first.info.author,
          uri: first.info.uri || query,
          durationMs: first.info.duration || 0,
          artworkUrl: first.info.artworkUrl || null,
          sourceName: first.info.sourceName || "unknown",
        },
      ]);
      await interaction.editReply({ embeds: [createSuccessEmbed(`Added **${truncate(first.info.title, 75)}** to **${pl.name}**.`)] });
      return;
    }

    if (sub === "savequeue") {
      const name = interaction.options.getString("name", true);
      const player = client.lavalink.getPlayer(interaction.guildId);
      if (!player || (!player.queue.current && player.queue.tracks.length === 0)) {
        await interaction.reply({ embeds: [createErrorEmbed("There are no tracks in the player to save.")], flags: MessageFlags.Ephemeral });
        return;
      }
      let pl = client.db.getPlaylistByName(userId, name);
      if (!pl) pl = client.db.createPlaylist(userId, name, interaction.guildId);

      const all = [
        ...(player.queue.current ? [player.queue.current] : []),
        ...player.queue.tracks,
      ];
      const count = client.db.addPlaylistTracks(
        pl.id,
        all.map((t) => ({
          title: t.info.title || "Unknown",
          author: t.info.author || "Unknown",
          uri: ((t.userData as Record<string, unknown> | undefined)?.originalUri as string) || t.info.uri || "",
          durationMs: t.info.duration || 0,
          artworkUrl: t.info.artworkUrl || null,
          sourceName: t.info.sourceName || "unknown",
        }))
      );
      await interaction.reply({ embeds: [createSuccessEmbed(`Saved **${count}** track(s) into playlist **${pl.name}**.`)], flags: MessageFlags.Ephemeral });
      return;
    }

    if (sub === "import") {
      const name = interaction.options.getString("name", true);
      const url = interaction.options.getString("url", true);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const member = interaction.member as GuildMember;
      const existingPlayer = client.lavalink.getPlayer(interaction.guildId);
      let tempCreated = false;
      let player = existingPlayer;

      const healthyNode = pickHealthyNode(client);
      if (!healthyNode) {
        await interaction.editReply({ embeds: [createErrorEmbed("Audio engine is currently reconnecting.")] });
        return;
      }

      if (!player) {
        const vcId = member.voice.channelId || "0";
        player = client.lavalink.createPlayer({
          guildId: interaction.guildId,
          voiceChannelId: vcId,
          textChannelId: interaction.channelId,
          node: healthyNode,
        });
        tempCreated = true;
      }

      const resolved = await client.resolver.resolve(player, url, {
        id: userId,
        username: interaction.user.username,
      });

      if (tempCreated && !player.connected) {
        await player.destroy("temp_import").catch(() => {});
      }

      if (resolved.tracks.length === 0) {
        await interaction.editReply({ embeds: [createErrorEmbed("Could not import any tracks from that URL.")] });
        return;
      }

      let pl = client.db.getPlaylistByName(userId, name);
      if (!pl) pl = client.db.createPlaylist(userId, name, interaction.guildId);

      const added = client.db.addPlaylistTracks(
        pl.id,
        resolved.tracks.slice(0, 200).map((t) => ({
          title: t.info.title || "Unknown",
          author: t.info.author || "Unknown",
          uri: ((t.userData as Record<string, unknown> | undefined)?.originalUri as string) || t.info.uri || "",
          durationMs: t.info.duration || 0,
          artworkUrl: t.info.artworkUrl || null,
          sourceName: t.info.sourceName || "unknown",
        }))
      );
      await interaction.editReply({ embeds: [createSuccessEmbed(`Imported **${added}** tracks into playlist **${pl.name}**!`)] });
      return;
    }

    if (sub === "load") {
      const name = interaction.options.getString("name", true);
      const shouldShuffle = interaction.options.getBoolean("shuffle") ?? false;
      const pl = client.db.getPlaylistByName(userId, name);
      if (!pl) {
        await interaction.reply({ embeds: [createErrorEmbed(`Playlist **${name}** not found.`)], flags: MessageFlags.Ephemeral });
        return;
      }
      const tracks = client.db.getPlaylistTracks(pl.id);
      if (tracks.length === 0) {
        await interaction.reply({ embeds: [createErrorEmbed(`Playlist **${pl.name}** has no tracks.`)], flags: MessageFlags.Ephemeral });
        return;
      }
      const member = interaction.member as GuildMember;
      const existing = client.lavalink.getPlayer(interaction.guildId);
      const vc = checkUserVoice(member, existing, Boolean(existing));
      if (!vc.ok) {
        await interaction.reply({ embeds: [createErrorEmbed(vc.reason!)], flags: MessageFlags.Ephemeral });
        return;
      }

      await interaction.deferReply();
      // Queue first track immediately via enqueueMusic, then add remaining tracks as lazy UnresolvedTracks!
      const first = tracks[0];
      const firstRes = await enqueueMusic(client, {
        guildId: interaction.guildId,
        voiceChannelId: vc.voiceChannel!.id,
        textChannelId: interaction.channelId,
        query: first.uri || `${first.author} ${first.title}`,
        requester: {
          id: interaction.user.id,
          username: interaction.user.username,
          avatar: interaction.user.displayAvatarURL(),
        },
      });

      const player = firstRes.player || client.lavalink.getPlayer(interaction.guildId);
      if (player && tracks.length > 1) {
        const rest = tracks.slice(1).map((t) =>
          client.resolver.createLazySearchTrack(player, {
            title: t.title,
            author: t.author,
            originalUri: t.uri,
            durationMs: t.durationMs,
            artworkUrl: t.artworkUrl,
            displaySource: t.sourceName,
            requester: {
              id: interaction.user.id,
              username: interaction.user.username,
              avatar: interaction.user.displayAvatarURL(),
            },
          })
        );
        await player.queue.add(rest);
        if (shouldShuffle) await player.queue.shuffle();
        if (!player.playing && !player.paused) await player.play();
        await client.controller.refresh(interaction.guildId);
      }

      await interaction.editReply({
        embeds: [
          createSuccessEmbed(
            `Loaded playlist **${pl.name}** (**${tracks.length}** tracks${shouldShuffle ? ", shuffled" : ""})!`
          ),
        ],
      });
      return;
    }

    if (sub === "remove") {
      const name = interaction.options.getString("name", true);
      const pos = interaction.options.getInteger("position", true);
      const pl = client.db.getPlaylistByName(userId, name);
      if (!pl) {
        await interaction.reply({ embeds: [createErrorEmbed(`Playlist **${name}** not found.`)], flags: MessageFlags.Ephemeral });
        return;
      }
      const removed = client.db.removePlaylistTrackByIndex(pl.id, pos);
      if (!removed) {
        await interaction.reply({ embeds: [createErrorEmbed(`No track at position #${pos}.`)], flags: MessageFlags.Ephemeral });
        return;
      }
      await interaction.reply({ embeds: [createSuccessEmbed(`Removed **${truncate(removed.title, 70)}** from **${pl.name}**.`)], flags: MessageFlags.Ephemeral });
      return;
    }

    if (sub === "rename") {
      const name = interaction.options.getString("name", true);
      const newName = interaction.options.getString("new_name", true);
      const pl = client.db.getPlaylistByName(userId, name);
      if (!pl) {
        await interaction.reply({ embeds: [createErrorEmbed(`Playlist **${name}** not found.`)], flags: MessageFlags.Ephemeral });
        return;
      }
      client.db.renamePlaylist(pl.id, newName);
      await interaction.reply({ embeds: [createSuccessEmbed(`Renamed **${pl.name}** → **${newName}**.`)], flags: MessageFlags.Ephemeral });
      return;
    }

    if (sub === "delete") {
      const name = interaction.options.getString("name", true);
      const pl = client.db.getPlaylistByName(userId, name);
      if (!pl) {
        await interaction.reply({ embeds: [createErrorEmbed(`Playlist **${name}** not found.`)], flags: MessageFlags.Ephemeral });
        return;
      }
      client.db.deletePlaylist(pl.id);
      await interaction.reply({ embeds: [createSuccessEmbed(`Deleted playlist **${pl.name}**.`)], flags: MessageFlags.Ephemeral });
    }
  },
};

export const playlistCommands: CommandModule[] = [playlistCommand];
