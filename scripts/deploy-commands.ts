import { assertBotCredentials, env } from "../src/config/env.js";
import { syncSlashCommands } from "../src/events/registerEvents.js";
import { logger } from "../src/utils/logger.js";

async function main() {
  assertBotCredentials();
  logger.info("Deploy", "Deploying Decibel Music Bot slash commands...");
  await syncSlashCommands(env.DISCORD_CLIENT_ID);
  logger.info("Deploy", "Done!");
}

main().catch((err) => {
  logger.error("Deploy", "Failed deploying commands", err);
  process.exit(1);
});
