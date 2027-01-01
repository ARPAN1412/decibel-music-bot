import { installResilientDns, prewarmAndKeepAliveNetwork, stopNetworkKeepAlive } from "./utils/network.js";
// Install IPv4-first cached DNS + Cloudflare DoH fallback BEFORE Discord/Lavalink initialize!
installResilientDns();

import { Client, Collection, GatewayIntentBits, Partials } from "discord.js";
import { assertBotCredentials, env, PATHS, resolveLavalinkNodes } from "./config/env.js";
import { DecibelDatabase } from "./database/db.js";
import { StreamProxyServer } from "./music/StreamProxyServer.js";
import { UniversalResolver } from "./music/UniversalResolver.js";
import { createLavalinkManager } from "./music/LavalinkManager.js";
import { Stay247Manager } from "./music/Stay247Manager.js";
import { ControllerManager } from "./music/ControllerManager.js";
import { LyricsService } from "./music/LyricsService.js";
import { loadCommandsOnClient } from "./commands/index.js";
import { registerDiscordEvents } from "./events/registerEvents.js";
import { HealthHttpServer } from "./utils/healthServer.js";
import { logger } from "./utils/logger.js";
import type { DecibelClient } from "./types/bot.js";

async function bootstrap(): Promise<void> {
  logger.info("Bootstrap", `Starting Decibel Music Bot strictly inside ${PATHS.root}`);
  assertBotCredentials();

  let activeClient: DecibelClient | null = null;
  const healthServer = new HealthHttpServer();
  // Bind Render/cloud PORT immediately so platform health checks succeed before Discord login completes
  await healthServer.start(() => activeClient);

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message],
    rest: {
      timeout: 15_000,
      retries: 3,
    },
  }) as DecibelClient;

  client.startedAt = Date.now();
  client.idleTimers = new Map();
  client.commands = new Collection();
  client.aliases = new Collection();
  activeClient = client;

  // Core services (strictly E-drive locally, /home/container or Render container on cloud)
  client.db = new DecibelDatabase(PATHS.dbFile);
  logger.info("Database", `Storage engine initialized: ${client.db.engine}`);

  // Seed env-backed 24/7 voice session if configured (survives ephemeral cloud container restarts!)
  if (env.STAY_247_GUILD_ID && env.STAY_247_VOICE_CHANNEL_ID) {
    const existing247 = client.db.get247Config(env.STAY_247_GUILD_ID);
    if (!existing247 || !existing247.enabled) {
      client.db.upsert247Config({
        guildId: env.STAY_247_GUILD_ID,
        enabled: true,
        voiceChannelId: env.STAY_247_VOICE_CHANNEL_ID,
        textChannelId: env.STAY_247_TEXT_CHANNEL_ID || null,
        idleMode: env.STAY_247_IDLE_MODE,
        radioStation: "lofi",
        pauseWhenEmpty: false,
        lockChannel: true,
        autoRejoin: true,
        updatedBy: "env-seed",
        updatedAt: Date.now(),
      });
      logger.info("Stay247", `Seeded env-backed 24/7 VC ${env.STAY_247_VOICE_CHANNEL_ID} for guild ${env.STAY_247_GUILD_ID}`);
    }
  }

  client.streamProxy = new StreamProxyServer();
  if (env.hasLocalStreamBinaries) {
    await client.streamProxy.start();
  } else {
    logger.info("StreamProxy", "Remote/Cloud Lavalink mode active — using multi-source remote Lavalink nodes");
  }

  // Pre-warm resilient DNS cache + keep Discord HTTPS pool warm on cloud containers
  const lavalinkHosts = resolveLavalinkNodes().map((n) => n.host);
  await prewarmAndKeepAliveNetwork(lavalinkHosts).catch(() => {});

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
      stopNetworkKeepAlive();
      await healthServer.stop();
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
