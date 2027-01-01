import { ActivityType, Events, MessageFlags, REST, Routes } from "discord.js";
import { env } from "../config/env.js";
import { ALL_COMMANDS } from "../commands/index.js";
import {
  handleButtonInteraction,
  handleModalInteraction,
  handleSelectMenuInteraction,
} from "../interactions/controllerInteractions.js";
import { enqueueMusic } from "../music/UniversalResolver.js";
import { markNodeRateLimited } from "../music/LavalinkManager.js";
import { createErrorEmbed, createSuccessEmbed } from "../utils/embeds.js";
import { checkUserVoice } from "../utils/permissions.js";
import { logger } from "../utils/logger.js";
import type { DecibelClient } from "../types/bot.js";

export function registerDiscordEvents(client: DecibelClient): void {
  // CRITICAL for Discord DAVE E2EE & Lavalink v4.3+:
  // Forward raw VOICE_STATE_UPDATE and VOICE_SERVER_UPDATE packets (including channelId) to lavalink-client
  client.on("raw", (packet) => {
    Promise.resolve(client.lavalink.sendRawData(packet)).catch((err) => {
      logger.warn("Lavalink", `Voice raw packet warning: ${err instanceof Error ? err.message : String(err)}`);
    });
  });

  client.on(Events.ShardError, (err, shardId) => {
    logger.warn("Discord", `Shard ${shardId} websocket error: ${err.message}`);
  });
  client.on(Events.ShardReconnecting, (shardId) => {
    logger.warn("Discord", `Shard ${shardId} reconnecting to Discord Gateway...`);
  });
  client.on(Events.ShardResume, (shardId, replayed) => {
    logger.info("Discord", `Shard ${shardId} resumed (replayed ${replayed} events)`);
  });

  client.once(Events.ClientReady, async (readyClient) => {
    logger.info("Discord", `Logged in as ${readyClient.user.tag} (${readyClient.user.id}) in ${readyClient.guilds.cache.size} server(s)`);

    readyClient.user.setPresence({
      status: "online",
      activities: [
        {
          name: "/play • Every Link & 24/7 VC",
          type: ActivityType.Listening,
        },
      ],
    });

    // Initialize Lavalink manager with the authenticated bot identity
    await client.lavalink.init({
      id: readyClient.user.id,
      username: readyClient.user.username,
    });

    // Automatically sync slash commands on startup
    await syncSlashCommands(readyClient.user.id).catch((err) =>
      logger.warn("Commands", "Automatic slash command sync failed (you can retry via npm run deploy)", err)
    );

    // Restore all persisted 24/7 Permanent Voice sessions once Lavalink nodes finish sessionId handshake
    setTimeout(() => {
      client.stay247.restoreAllOnStartup().catch((err) => logger.error("Stay247", "Startup restore error", err));
    }, 5000).unref();
  });

  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    client.stay247.handleVoiceStateUpdate(oldState, newState).catch((err) =>
      logger.error("VoiceState", "Unhandled voiceStateUpdate error", err)
    );
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isAutocomplete()) {
        const cmd = client.commands.get(interaction.commandName);
        if (cmd?.autocomplete) {
          await cmd.autocomplete(client, interaction);
        }
        return;
      }

      if (interaction.isChatInputCommand()) {
        const cmd = client.commands.get(interaction.commandName);
        if (!cmd) return;
        await cmd.execute(client, interaction);
        return;
      }

      if (interaction.isButton()) {
        await handleButtonInteraction(client, interaction);
        return;
      }

      if (interaction.isStringSelectMenu()) {
        await handleSelectMenuInteraction(client, interaction);
        return;
      }

      if (interaction.isModalSubmit()) {
        await handleModalInteraction(client, interaction);
      }
    } catch (err) {
      const apiCode = (err as { code?: number } | undefined)?.code;
      if (apiCode === 10062 || apiCode === 40060) {
        logger.warn("Interaction", `Interaction expired or already acknowledged (code ${apiCode})`);
        return;
      }
      const errMsg = err instanceof Error ? err.message : "Unexpected error";
      if (/aborted due to timeout|timeout/i.test(errMsg) && interaction.guildId) {
        const guildPlayer = client.lavalink.getPlayer(interaction.guildId);
        if (guildPlayer?.node?.id) {
          markNodeRateLimited(guildPlayer.node.id, 180_000);
        }
      }
      logger.error("Interaction", "Unhandled interaction error", err);
      const errEmbed = createErrorEmbed(
        /aborted due to timeout|timeout/i.test(errMsg)
          ? "Audio node timed out — I've marked it degraded and switched routing to the backup node. Please try once more (or run `/fix`)."
          : `Something went wrong: \`${errMsg.slice(0, 180)}\``
      );
      if (interaction.isRepliable()) {
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ embeds: [errEmbed] }).catch(() => {});
        } else {
          await interaction.reply({ embeds: [errEmbed], flags: MessageFlags.Ephemeral }).catch(() => {});
        }
      }
    }
  });

  client.on(Events.MessageCreate, async (message) => {
    if (!message.guild || !message.guildId || message.author.bot) return;

    try {
      // 1. Dedicated Music Request Channel (/setup channel)
      const reqChannel = client.db.getRequestChannel(message.guildId);
      if (reqChannel && message.channelId === reqChannel.channelId) {
        const query = message.content.trim() || message.attachments.first()?.url || "";
        // Always delete user's message in the request channel to keep the pinned controller spotless
        await message.delete().catch(() => {});
        if (!query || !message.member) return;

        const player = client.lavalink.getPlayer(message.guildId);
        const vc = checkUserVoice(message.member, player, Boolean(player));
        if (!vc.ok) {
          const warn = await message.channel.send({ embeds: [createErrorEmbed(`<@${message.author.id}> ${vc.reason}`)] });
          setTimeout(() => warn.delete().catch(() => {}), 6000).unref();
          return;
        }

        const outcome = await enqueueMusic(client, {
          guildId: message.guildId,
          voiceChannelId: vc.voiceChannel!.id,
          textChannelId: message.channelId,
          query,
          requester: {
            id: message.author.id,
            username: message.author.username,
            avatar: message.author.displayAvatarURL(),
          },
        });

        const notice = await message.channel.send({
          embeds: [
            outcome.ok
              ? createSuccessEmbed(`${outcome.message} — <@${message.author.id}>`)
              : createErrorEmbed(`<@${message.author.id}> ${outcome.message}`),
          ],
        });
        setTimeout(() => notice.delete().catch(() => {}), 6000).unref();
        return;
      }

      // 2. Optional Prefix Commands
      const settings = client.db.getGuildSettings(message.guildId);
      const prefix = settings.prefix;
      if (!message.content.startsWith(prefix)) return;

      const raw = message.content.slice(prefix.length).trim();
      if (!raw) return;

      const [cmdNameRaw, ...args] = raw.split(/\s+/);
      const cmdKey = cmdNameRaw.toLowerCase();
      const resolvedName = client.aliases.get(cmdKey) || cmdKey;
      const command = client.commands.get(resolvedName);
      if (!command?.executePrefix) return;

      await command.executePrefix(client, message, args);
    } catch (err) {
      logger.error("MessageCreate", "Unhandled message error", err);
    }
  });
}

export async function syncSlashCommands(applicationId: string): Promise<void> {
  if (!env.DISCORD_TOKEN) return;
  const rest = new REST({ version: "10" }).setToken(env.DISCORD_TOKEN);
  const body = ALL_COMMANDS.map((c) => c.data.toJSON());

  if (env.DISCORD_DEV_GUILD_ID) {
    await rest.put(Routes.applicationGuildCommands(applicationId, env.DISCORD_DEV_GUILD_ID), { body });
    logger.info("Commands", `Synced ${body.length} slash commands to dev guild ${env.DISCORD_DEV_GUILD_ID}`);
  } else {
    await rest.put(Routes.applicationCommands(applicationId), { body });
    logger.info("Commands", `Synced ${body.length} global slash commands`);
  }
}
