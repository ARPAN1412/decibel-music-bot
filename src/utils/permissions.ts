import { ChannelType, GuildMember, PermissionFlagsBits, type VoiceBasedChannel } from "discord.js";
import type { Player } from "lavalink-client";
import type { GuildSettings } from "../database/db.js";
import type { TrackRequesterData } from "../types/bot.js";

export interface VoiceCheckResult {
  ok: boolean;
  reason?: string;
  voiceChannel?: VoiceBasedChannel;
}

export function checkUserVoice(
  member: GuildMember,
  player?: Player | null,
  requireSameChannel = true
): VoiceCheckResult {
  const userVc = member.voice.channel;
  if (!userVc) {
    return { ok: false, reason: "You must join a voice channel first!" };
  }

  if (requireSameChannel && player?.voiceChannelId && player.voiceChannelId !== userVc.id) {
    return {
      ok: false,
      reason: `You must be in <#${player.voiceChannelId}> to control the music player.`,
    };
  }

  const me = member.guild.members.me;
  if (me) {
    const perms = userVc.permissionsFor(me);
    if (!perms?.has(PermissionFlagsBits.ViewChannel) || !perms?.has(PermissionFlagsBits.Connect)) {
      return { ok: false, reason: `I don't have permission to **Connect** to <#${userVc.id}>.` };
    }
    if (userVc.type !== ChannelType.GuildStageVoice && !perms.has(PermissionFlagsBits.Speak)) {
      return { ok: false, reason: `I don't have permission to **Speak** in <#${userVc.id}>.` };
    }
  }

  return { ok: true, voiceChannel: userVc };
}

export function countHumanListeners(channel: VoiceBasedChannel | null | undefined): number {
  if (!channel) return 0;
  return channel.members.filter((m) => !m.user.bot).size;
}

export function isGuildAdmin(member: GuildMember): boolean {
  return (
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.permissions.has(PermissionFlagsBits.ManageGuild)
  );
}

export function hasDjPrivileges(
  member: GuildMember,
  settings: GuildSettings,
  player?: Player | null
): boolean {
  if (isGuildAdmin(member)) return true;

  // If no DJ role is configured, everyone in the voice channel can control playback
  if (!settings.djRoleId) return true;

  // Member holds the configured DJ role
  if (member.roles.cache.has(settings.djRoleId)) return true;

  // Alone in the VC with the bot -> full control
  const vc = member.voice.channel;
  if (vc && countHumanListeners(vc) <= 1) return true;

  // Current track requester gets control over their own track
  const currentRequester = player?.queue.current?.requester as TrackRequesterData | undefined;
  if (currentRequester?.id && currentRequester.id === member.id) return true;

  return false;
}

/**
 * In-memory Vote-Skip tracker per guild + track identifier.
 */
class VoteSkipManager {
  private readonly votes = new Map<string, { trackKey: string; voters: Set<string> }>();

  registerVote(
    guildId: string,
    trackKey: string,
    userId: string,
    humanCount: number,
    ratio: number
  ): { passed: boolean; count: number; required: number; alreadyVoted: boolean } {
    const required = Math.max(1, Math.ceil(humanCount * Math.min(1, Math.max(0.1, ratio))));
    let entry = this.votes.get(guildId);
    if (!entry || entry.trackKey !== trackKey) {
      entry = { trackKey, voters: new Set() };
      this.votes.set(guildId, entry);
    }

    const alreadyVoted = entry.voters.has(userId);
    entry.voters.add(userId);

    const count = entry.voters.size;
    const passed = count >= required;
    if (passed) {
      this.votes.delete(guildId);
    }
    return { passed, count, required, alreadyVoted };
  }

  clear(guildId: string): void {
    this.votes.delete(guildId);
  }
}

export const voteSkipManager = new VoteSkipManager();
