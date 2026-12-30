import type {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
  Collection,
  Message,
  SlashCommandBuilder,
  SlashCommandOptionsOnlyBuilder,
  SlashCommandSubcommandsOnlyBuilder,
} from "discord.js";
import type { LavalinkManager } from "lavalink-client";
import type { DecibelDatabase } from "../database/db.js";
import type { UniversalResolver } from "../music/UniversalResolver.js";
import type { StreamProxyServer } from "../music/StreamProxyServer.js";
import type { Stay247Manager } from "../music/Stay247Manager.js";
import type { ControllerManager } from "../music/ControllerManager.js";
import type { LyricsService } from "../music/LyricsService.js";

export interface TrackRequesterData {
  id: string;
  username: string;
  avatar?: string | null;
  isAutoplay?: boolean;
  isRadio?: boolean;
}

export type AnySlashBuilder =
  | SlashCommandBuilder
  | SlashCommandOptionsOnlyBuilder
  | SlashCommandSubcommandsOnlyBuilder
  | Omit<SlashCommandBuilder, "addSubcommand" | "addSubcommandGroup">;

export interface CommandModule {
  name: string;
  category: "Playback" | "Queue" | "Audio" | "Playlists" | "24/7 & Server";
  aliases?: string[];
  usage?: string;
  data: AnySlashBuilder;
  execute: (client: DecibelClient, interaction: ChatInputCommandInteraction) => Promise<void>;
  executePrefix?: (client: DecibelClient, message: Message, args: string[]) => Promise<void>;
  autocomplete?: (client: DecibelClient, interaction: AutocompleteInteraction) => Promise<void>;
}

export interface DecibelClient extends Client {
  db: DecibelDatabase;
  lavalink: LavalinkManager;
  streamProxy: StreamProxyServer;
  resolver: UniversalResolver;
  stay247: Stay247Manager;
  controller: ControllerManager;
  lyrics: LyricsService;
  commands: Collection<string, CommandModule>;
  aliases: Collection<string, string>;
  idleTimers: Map<string, NodeJS.Timeout>;
  startedAt: number;
}
