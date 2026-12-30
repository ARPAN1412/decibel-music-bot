import { Collection } from "discord.js";
import { playbackCommands } from "./playback.js";
import { queueCommands } from "./queue.js";
import { audioCommands } from "./audio.js";
import { playlistCommands } from "./playlists.js";
import { serverCommands } from "./server.js";
import type { CommandModule, DecibelClient } from "../types/bot.js";

export const ALL_COMMANDS: CommandModule[] = [
  ...playbackCommands,
  ...queueCommands,
  ...audioCommands,
  ...playlistCommands,
  ...serverCommands,
];

export function loadCommandsOnClient(client: DecibelClient): void {
  client.commands = new Collection();
  client.aliases = new Collection();

  for (const cmd of ALL_COMMANDS) {
    client.commands.set(cmd.name, cmd);
    if (cmd.aliases) {
      for (const alias of cmd.aliases) {
        client.aliases.set(alias.toLowerCase(), cmd.name);
      }
    }
  }
}
