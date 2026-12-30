/**
 * Formatting, time parsing, progress bar rendering, and source detection helpers.
 */

export function formatDuration(ms: number | null | undefined, isStream = false): string {
  if (isStream) return "LIVE";
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "0:00";

  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatUptime(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (parts.length === 0 || seconds > 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

/**
 * Parses timestamps like:
 * - "1:30", "01:02:03"
 * - "90", "90s", "2m30s", "1h5m10s"
 * Returns milliseconds, or null if invalid.
 */
export function parseTimeToMs(input: string): number | null {
  const raw = input.trim().toLowerCase();
  if (!raw) return null;

  // Plain integer seconds: "90"
  if (/^\d+$/.test(raw)) {
    return Number(raw) * 1000;
  }

  // Colon format: mm:ss or hh:mm:ss
  if (/^\d{1,3}(:\d{1,2}){1,2}$/.test(raw)) {
    const parts = raw.split(":").map(Number);
    if (parts.some((p) => Number.isNaN(p))) return null;
    if (parts.length === 2) {
      return (parts[0] * 60 + parts[1]) * 1000;
    }
    if (parts.length === 3) {
      return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
    }
  }

  // Human unit format: "1h2m30s", "3m", "45s"
  const unitRegex = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;
  const match = raw.match(unitRegex);
  if (match && (match[1] || match[2] || match[3])) {
    const h = Number(match[1] || 0);
    const m = Number(match[2] || 0);
    const s = Number(match[3] || 0);
    return (h * 3600 + m * 60 + s) * 1000;
  }

  return null;
}

export function renderProgressBar(positionMs: number, durationMs: number, isStream = false, size = 15): string {
  if (isStream || !durationMs || durationMs <= 0) {
    return `🔴 ${"━".repeat(size)} LIVE`;
  }
  const ratio = Math.min(1, Math.max(0, positionMs / durationMs));
  const knobIndex = Math.min(size - 1, Math.floor(ratio * size));
  const before = "━".repeat(knobIndex);
  const after = "─".repeat(Math.max(0, size - knobIndex - 1));
  return `${before}🔘${after}`;
}

export function truncate(text: string, maxLength: number): string {
  if (!text) return "";
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function escapeMarkdown(text: string): string {
  return text.replace(/([*_~`|\\[\]()])/g, "\\$1");
}

export function isValidHttpUrl(input: string): boolean {
  try {
    const url = new URL(input.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export interface SourceBadge {
  name: string;
  emoji: string;
  color: number;
}

export function detectSourceBadge(sourceName?: string | null, uri?: string | null): SourceBadge {
  const src = (sourceName || "").toLowerCase();
  const url = (uri || "").toLowerCase();

  if (src.includes("youtube") || url.includes("youtube.com") || url.includes("youtu.be")) {
    return { name: url.includes("music.youtube.com") ? "YouTube Music" : "YouTube", emoji: "▶️", color: 0xff0033 };
  }
  if (src.includes("spotify") || url.includes("spotify.com")) {
    return { name: "Spotify", emoji: "🟢", color: 0x1db954 };
  }
  if (src.includes("soundcloud") || url.includes("soundcloud.com")) {
    return { name: "SoundCloud", emoji: "🟠", color: 0xff5500 };
  }
  if (src.includes("apple") || url.includes("music.apple.com")) {
    return { name: "Apple Music", emoji: "🍎", color: 0xfa243c };
  }
  if (src.includes("deezer") || url.includes("deezer.com")) {
    return { name: "Deezer", emoji: "🟣", color: 0xa238ff };
  }
  if (src.includes("tidal") || url.includes("tidal.com")) {
    return { name: "Tidal", emoji: "⚫", color: 0x0ea5e9 };
  }
  if (src.includes("bandcamp") || url.includes("bandcamp.com")) {
    return { name: "Bandcamp", emoji: "💿", color: 0x1da0c3 };
  }
  if (src.includes("twitch") || url.includes("twitch.tv")) {
    return { name: "Twitch", emoji: "🟣", color: 0x9146ff };
  }
  if (src.includes("tiktok") || url.includes("tiktok.com")) {
    return { name: "TikTok", emoji: "🎬", color: 0xfe2c55 };
  }
  if (src.includes("instagram") || url.includes("instagram.com")) {
    return { name: "Instagram", emoji: "📸", color: 0xe1306c };
  }
  if (src.includes("twitter") || url.includes("x.com") || url.includes("twitter.com")) {
    return { name: "X / Twitter", emoji: "✖️", color: 0x1da1f2 };
  }
  if (src.includes("bilibili") || url.includes("bilibili.com")) {
    return { name: "Bilibili", emoji: "📺", color: 0x00a1d6 };
  }
  if (src.includes("reddit") || url.includes("reddit.com") || url.includes("v.redd.it")) {
    return { name: "Reddit", emoji: "👽", color: 0xff4500 };
  }
  if (src.includes("mixcloud") || url.includes("mixcloud.com")) {
    return { name: "Mixcloud", emoji: "🎧", color: 0x5000ff };
  }
  if (src.includes("vimeo") || url.includes("vimeo.com")) {
    return { name: "Vimeo", emoji: "🎞️", color: 0x1ab7ea };
  }
  if (url.includes("cdn.discordapp.com") || url.includes("media.discordapp.net")) {
    return { name: "Discord File", emoji: "📎", color: 0x5865f2 };
  }
  if (src.includes("yt-dlp") || src.includes("proxy")) {
    return { name: "Universal Link", emoji: "🌐", color: 0x7c3aed };
  }
  return { name: "Direct Stream", emoji: "📡", color: 0x7c3aed };
}
