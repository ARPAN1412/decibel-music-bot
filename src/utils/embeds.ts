import { EmbedBuilder } from "discord.js";
import { COLORS, EMOJI } from "../config/constants.js";
import { detectSourceBadge, formatDuration, truncate } from "./format.js";
import type { Track, UnresolvedTrack } from "lavalink-client";
import type { TrackRequesterData } from "../types/bot.js";

export function createSuccessEmbed(description: string, title?: string): EmbedBuilder {
  const embed = new EmbedBuilder().setColor(COLORS.SUCCESS).setDescription(`${EMOJI.CHECK} ${description}`);
  if (title) embed.setTitle(title);
  return embed;
}

export function createErrorEmbed(description: string, title?: string): EmbedBuilder {
  const embed = new EmbedBuilder().setColor(COLORS.ERROR).setDescription(`${EMOJI.CROSS} ${description}`);
  if (title) embed.setTitle(title);
  return embed;
}

export function createWarnEmbed(description: string, title?: string): EmbedBuilder {
  const embed = new EmbedBuilder().setColor(COLORS.WARN).setDescription(`${EMOJI.WARN} ${description}`);
  if (title) embed.setTitle(title);
  return embed;
}

export function createInfoEmbed(description: string, title?: string): EmbedBuilder {
  const embed = new EmbedBuilder().setColor(COLORS.PRIMARY).setDescription(description);
  if (title) embed.setTitle(title);
  return embed;
}

export function formatTrackLink(track: Track | UnresolvedTrack, maxTitleLen = 65): string {
  const customUri = (track.userData as Record<string, unknown> | undefined)?.originalUri as string | undefined;
  const uri = customUri || track.info.uri;
  const title = truncate(track.info.title || "Unknown Track", maxTitleLen);
  if (uri && /^https?:\/\//i.test(uri)) {
    return `[${title}](${uri})`;
  }
  return `**${title}**`;
}

export function getRequesterMention(track: Track | UnresolvedTrack | null | undefined): string {
  const req = track?.requester as TrackRequesterData | undefined;
  if (!req) return "Autoplay";
  if (req.isAutoplay) return "📻 Autoplay";
  if (req.isRadio) return "📻 24/7 Radio";
  if (req.id) return `<@${req.id}>`;
  return req.username || "Unknown";
}

export function createAddedTrackEmbed(
  track: Track | UnresolvedTrack,
  positionInQueue: number,
  playingNow: boolean
): EmbedBuilder {
  const customSource = (track.userData as Record<string, unknown> | undefined)?.displaySource as string | undefined;
  const customUri = (track.userData as Record<string, unknown> | undefined)?.originalUri as string | undefined;
  const badge = detectSourceBadge(customSource || track.info.sourceName, customUri || track.info.uri);
  const duration = formatDuration(track.info.duration, track.info.isStream);

  const embed = new EmbedBuilder()
    .setColor(badge.color)
    .setAuthor({
      name: playingNow ? "Starting Playback" : `Queued at #${positionInQueue}`,
    })
    .setDescription(
      `${badge.emoji} ${formatTrackLink(track, 80)}\n` +
        `**Artist:** ${truncate(track.info.author || "Unknown", 45)} • **Length:** \`${duration}\` • **Source:** ${badge.name}`
    )
    .setFooter({ text: `Requested by ${(track.requester as TrackRequesterData | undefined)?.username || "User"}` });

  const art = track.info.artworkUrl || track.pluginInfo?.artworkUrl;
  if (art && /^https?:\/\//i.test(art)) {
    embed.setThumbnail(art);
  }
  return embed;
}
