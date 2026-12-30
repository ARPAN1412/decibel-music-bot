import { GuildMember, MessageFlags, SlashCommandBuilder } from "discord.js";
import type { RepeatMode } from "lavalink-client";
import { EMOJI } from "../config/constants.js";
import { createErrorEmbed, createInfoEmbed, createSuccessEmbed } from "../utils/embeds.js";
import { formatDuration, truncate } from "../utils/format.js";
import { checkUserVoice, hasDjPrivileges } from "../utils/permissions.js";
import type { CommandModule } from "../types/bot.js";

const queueCommand: CommandModule = {
  name: "queue",
  category: "Queue",
  aliases: ["q"],
  data: new SlashCommandBuilder()
    .setName("queue")
    .setDescription("View the interactive paginated music queue")
    .addIntegerOption((opt) => opt.setName("page").setDescription("Page number").setMinValue(1)),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player || (!player.queue.current && player.queue.tracks.length === 0)) {
      await interaction.reply({ embeds: [createInfoEmbed("The music queue is currently empty.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const page = interaction.options.getInteger("page") || 1;
    const view = client.controller.buildQueueView(player, page);
    await interaction.reply({ embeds: [view.embed], components: view.components });
  },
  async executePrefix(client, message, args) {
    if (!message.guildId) return;
    const player = client.lavalink.getPlayer(message.guildId);
    if (!player || (!player.queue.current && player.queue.tracks.length === 0)) {
      await message.reply({ embeds: [createInfoEmbed("The music queue is empty.")] });
      return;
    }
    const page = Number(args[0]) || 1;
    const view = client.controller.buildQueueView(player, page);
    await message.reply({ embeds: [view.embed], components: view.components });
  },
};

const shuffleCommand: CommandModule = {
  name: "shuffle",
  category: "Queue",
  aliases: ["mix"],
  data: new SlashCommandBuilder().setName("shuffle").setDescription("Shuffle all upcoming tracks in the queue"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player || player.queue.tracks.length < 2) {
      await interaction.reply({ embeds: [createErrorEmbed("Need at least 2 queued tracks to shuffle.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const vc = checkUserVoice(interaction.member as GuildMember, player, true);
    if (!vc.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vc.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    await player.queue.shuffle();
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`${EMOJI.SHUFFLE} Shuffled **${player.queue.tracks.length}** tracks in the queue.`)] });
  },
  async executePrefix(client, message) {
    if (!message.guildId) return;
    const player = client.lavalink.getPlayer(message.guildId);
    if (!player || player.queue.tracks.length < 2) return void message.reply({ embeds: [createErrorEmbed("Need at least 2 tracks to shuffle.")] });
    await player.queue.shuffle();
    await client.controller.refresh(message.guildId);
    await message.reply({ embeds: [createSuccessEmbed(`${EMOJI.SHUFFLE} Queue shuffled.`)] });
  },
};

const loopCommand: CommandModule = {
  name: "loop",
  category: "Queue",
  aliases: ["repeat"],
  data: new SlashCommandBuilder()
    .setName("loop")
    .setDescription("Set loop mode for track or queue")
    .addStringOption((opt) =>
      opt
        .setName("mode")
        .setDescription("Loop mode")
        .setRequired(true)
        .addChoices(
          { name: "Off", value: "off" },
          { name: "Track (Repeat current song)", value: "track" },
          { name: "Queue (Repeat entire queue)", value: "queue" }
        )
    ),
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
    const mode = interaction.options.getString("mode", true) as RepeatMode;
    await player.setRepeatMode(mode);
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`Loop mode set to **${mode.toUpperCase()}**.`)] });
  },
  async executePrefix(client, message, args) {
    if (!message.guildId) return;
    const player = client.lavalink.getPlayer(message.guildId);
    if (!player) return void message.reply({ embeds: [createErrorEmbed("No active player.")] });
    const arg = (args[0] || "").toLowerCase();
    const mode: RepeatMode =
      arg === "track" || arg === "song"
        ? "track"
        : arg === "queue" || arg === "all"
          ? "queue"
          : arg === "off" || arg === "none"
            ? "off"
            : player.repeatMode === "off"
              ? "track"
              : player.repeatMode === "track"
                ? "queue"
                : "off";
    await player.setRepeatMode(mode);
    await client.controller.refresh(message.guildId);
    await message.reply({ embeds: [createSuccessEmbed(`Loop mode set to **${mode.toUpperCase()}**.`)] });
  },
};

const autoplayCommand: CommandModule = {
  name: "autoplay",
  category: "Queue",
  aliases: ["ap"],
  data: new SlashCommandBuilder()
    .setName("autoplay")
    .setDescription("Toggle infinite related music recommendations when the queue ends"),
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
    const next = !Boolean(player.getData<boolean>("autoplay"));
    player.setData("autoplay", next);
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({
      embeds: [createSuccessEmbed(`${EMOJI.AUTOPLAY} Autoplay is now **${next ? "ENABLED" : "DISABLED"}**.`)],
    });
  },
};

const removeCommand: CommandModule = {
  name: "remove",
  category: "Queue",
  aliases: ["rm"],
  data: new SlashCommandBuilder()
    .setName("remove")
    .setDescription("Remove a track (or range of tracks) from the queue")
    .addIntegerOption((opt) => opt.setName("position").setDescription("1-based track position to remove").setRequired(true).setMinValue(1))
    .addIntegerOption((opt) => opt.setName("end").setDescription("Optional end position to remove a range").setMinValue(1)),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player || player.queue.tracks.length === 0) {
      await interaction.reply({ embeds: [createErrorEmbed("Queue is empty.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const vc = checkUserVoice(interaction.member as GuildMember, player, true);
    if (!vc.ok) {
      await interaction.reply({ embeds: [createErrorEmbed(vc.reason!)], flags: MessageFlags.Ephemeral });
      return;
    }
    const start = interaction.options.getInteger("position", true);
    const end = interaction.options.getInteger("end") ?? start;
    if (start > player.queue.tracks.length || end < start) {
      await interaction.reply({ embeds: [createErrorEmbed("Invalid track range.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const count = Math.min(end, player.queue.tracks.length) - start + 1;
    const removed = await player.queue.splice(start - 1, count);
    await client.controller.refresh(interaction.guildId);
    const label =
      count === 1 && removed && !Array.isArray(removed)
        ? `**${truncate(removed.info.title, 70)}**`
        : `**${count}** tracks (#${start}–#${start + count - 1})`;
    await interaction.reply({ embeds: [createSuccessEmbed(`Removed ${label} from the queue.`)] });
  },
};

const moveCommand: CommandModule = {
  name: "move",
  category: "Queue",
  data: new SlashCommandBuilder()
    .setName("move")
    .setDescription("Move a queued track from one position to another")
    .addIntegerOption((opt) => opt.setName("from").setDescription("Current position (1-based)").setRequired(true).setMinValue(1))
    .addIntegerOption((opt) => opt.setName("to").setDescription("New position (1-based)").setRequired(true).setMinValue(1)),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player || player.queue.tracks.length < 2) {
      await interaction.reply({ embeds: [createErrorEmbed("Need at least 2 tracks in the queue.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const from = interaction.options.getInteger("from", true);
    const to = interaction.options.getInteger("to", true);
    if (from > player.queue.tracks.length || to > player.queue.tracks.length) {
      await interaction.reply({ embeds: [createErrorEmbed(`Positions must be between 1 and ${player.queue.tracks.length}.`)], flags: MessageFlags.Ephemeral });
      return;
    }
    const [track] = player.queue.tracks.splice(from - 1, 1);
    player.queue.tracks.splice(to - 1, 0, track);
    await player.queue.utils.save();
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`Moved **${truncate(track.info.title, 65)}** from #${from} → #${to}.`)] });
  },
};

const swapCommand: CommandModule = {
  name: "swap",
  category: "Queue",
  data: new SlashCommandBuilder()
    .setName("swap")
    .setDescription("Swap two tracks in the queue")
    .addIntegerOption((opt) => opt.setName("first").setDescription("First position (1-based)").setRequired(true).setMinValue(1))
    .addIntegerOption((opt) => opt.setName("second").setDescription("Second position (1-based)").setRequired(true).setMinValue(1)),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player || player.queue.tracks.length < 2) {
      await interaction.reply({ embeds: [createErrorEmbed("Need at least 2 tracks in the queue.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const a = interaction.options.getInteger("first", true);
    const b = interaction.options.getInteger("second", true);
    if (a > player.queue.tracks.length || b > player.queue.tracks.length || a === b) {
      await interaction.reply({ embeds: [createErrorEmbed("Provide two different valid positions.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const temp = player.queue.tracks[a - 1];
    player.queue.tracks[a - 1] = player.queue.tracks[b - 1];
    player.queue.tracks[b - 1] = temp;
    await player.queue.utils.save();
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`Swapped track **#${a}** with **#${b}**.`)] });
  },
};

const dedupeCommand: CommandModule = {
  name: "dedupe",
  category: "Queue",
  data: new SlashCommandBuilder().setName("dedupe").setDescription("Remove duplicate tracks from the queue"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player || player.queue.tracks.length < 2) {
      await interaction.reply({ embeds: [createErrorEmbed("Not enough tracks in the queue to deduplicate.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const seen = new Set<string>();
    if (player.queue.current?.info.uri) seen.add(player.queue.current.info.uri);
    const unique = [];
    let removed = 0;
    for (const t of player.queue.tracks) {
      const key = t.info.uri || `${t.info.title}:${t.info.author}`.toLowerCase();
      if (seen.has(key)) {
        removed += 1;
      } else {
        seen.add(key);
        unique.push(t);
      }
    }
    player.queue.tracks.splice(0, player.queue.tracks.length, ...unique);
    await player.queue.utils.save();
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`Removed **${removed}** duplicate track${removed === 1 ? "" : "s"}.`)] });
  },
};

const clearCommand: CommandModule = {
  name: "clear",
  category: "Queue",
  data: new SlashCommandBuilder().setName("clear").setDescription("Clear all upcoming tracks while keeping the current song playing"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const player = client.lavalink.getPlayer(interaction.guildId);
    if (!player || player.queue.tracks.length === 0) {
      await interaction.reply({ embeds: [createErrorEmbed("Queue is already empty.")], flags: MessageFlags.Ephemeral });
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
      await interaction.reply({ embeds: [createErrorEmbed("Only DJs or Admins can clear the queue.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const count = player.queue.tracks.length;
    await player.queue.splice(0, count);
    await client.controller.refresh(interaction.guildId);
    await interaction.reply({ embeds: [createSuccessEmbed(`Cleared **${count}** upcoming track${count === 1 ? "" : "s"}.`)] });
  },
  async executePrefix(client, message) {
    if (!message.guildId) return;
    const player = client.lavalink.getPlayer(message.guildId);
    if (!player || player.queue.tracks.length === 0) return void message.reply({ embeds: [createErrorEmbed("Queue is already empty.")] });
    const count = player.queue.tracks.length;
    await player.queue.splice(0, count);
    await client.controller.refresh(message.guildId);
    await message.reply({ embeds: [createSuccessEmbed(`Cleared **${count}** queued tracks.`)] });
  },
};

const historyCommand: CommandModule = {
  name: "history",
  category: "Queue",
  data: new SlashCommandBuilder()
    .setName("history")
    .setDescription("Show recently played tracks in this server"),
  async execute(client, interaction) {
    if (!interaction.guildId) return;
    const rows = client.db.getHistory(interaction.guildId, 15);
    if (rows.length === 0) {
      await interaction.reply({ embeds: [createInfoEmbed("No tracks have been played in this server yet.")], flags: MessageFlags.Ephemeral });
      return;
    }
    const lines = rows.map(
      (r, idx) =>
        `\`${String(idx + 1).padStart(2, "0")}.\` [${truncate(r.title, 55)}](${r.uri || "https://youtube.com"}) — \`${formatDuration(r.durationMs)}\` • *${r.requestedBy}*`
    );
    await interaction.reply({
      embeds: [createInfoEmbed(lines.join("\n"), `🕒 Recently Played (${rows.length})`)],
    });
  },
};

export const queueCommands: CommandModule[] = [
  queueCommand,
  shuffleCommand,
  loopCommand,
  autoplayCommand,
  removeCommand,
  moveCommand,
  swapCommand,
  dedupeCommand,
  clearCommand,
  historyCommand,
];
