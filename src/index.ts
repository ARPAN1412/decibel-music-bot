import { Client, Collection, GatewayIntentBits, Partials } from "discord.js";
import { assertBotCredentials, env, PATHS } from "./config/env.js";
import { DecibelDatabase } from "./database/db.js";
import { StreamProxyServer } from "./music/StreamProxyServer.js";
import { UniversalResolver } from "./music/UniversalResolver.js";
import { createLavalinkManager } from "./music/LavalinkManager.js";
import { Stay247Manager } from "./music/Stay247Manager.js";
import { ControllerManager } from "./music/ControllerManager.js";
import { LyricsService } from "./music/LyricsService.js";
import { loadCommandsOnClient } from "./commands/index.js";
import { registerDiscordEvents } from "./events/registerEvents.js";
import { logger } from "./utils/logger.js";
import type { DecibelClient } from "./types/bot.js";

async function bootstrap(): Promise<void> {
  logger.info("Bootstrap", `Starting Decibel Music Bot strictly inside ${PATHS.root}`);
  assertBotCredentials();

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message],
  }) as DecibelClient;

  client.startedAt = Date.now();
  client.idleTimers = new Map();
  client.commands = new Collection();
  client.aliases = new Collection();

  // Core services (strictly E-drive locally, /home/container on Wispbyte)
  client.db = new DecibelDatabase(PATHS.dbFile);
  logger.info("Database", `Storage engine initialized: ${client.db.engine}`);

  client.streamProxy = new StreamProxyServer();
  if (env.hasLocalStreamBinaries) {
    await client.streamProxy.start();
  } else {
    logger.info("StreamProxy", "Remote/Cloud Lavalink mode active — using multi-source remote Lavalink nodes");
  }

  client.resolver = new UniversalResolver(client.streamProxy);
  client.lyrics = new LyricsService();
  client.controller = new ControllerManager(client);
  client.stay247 = new Stay247Manager(client);
  client.lavalink = createLavalinkManager(client);

  loadCommandsOnClient(client);
  registerDiscordEvents(client);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutdown", `Received ${signal} — shutting down Decibel cleanly...`);
    try {
      client.stay247.stop();
      client.controller.stopAll();
      for (const timer of client.idleTimers.values()) clearTimeout(timer);
      client.idleTimers.clear();
      await client.streamProxy.stop();
      client.db.close();
      client.destroy();
    } catch (err) {
      logger.error("Shutdown", "Error during graceful shutdown", err);
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    logger.error("Process", "Unhandled Promise Rejection", reason);
  });
  process.on("uncaughtException", (err) => {
    logger.error("Process", "Uncaught Exception", err);
  });

  await client.login(env.DISCORD_TOKEN);
}

bootstrap().catch((err) => {
  logger.error("Bootstrap", "Fatal startup failure", err);
  process.exit(1);
});
