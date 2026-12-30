import type { Player, Track } from "lavalink-client";
import { logger } from "../utils/logger.js";

export interface LyricsPayload {
  title: string;
  artist: string;
  source: string;
  synced: boolean;
  lines: string[];
  plainText: string;
}

function cleanTrackQuery(title: string, author?: string): { cleanTitle: string; cleanAuthor: string } {
  const cleanTitle = title
    .replace(/\((?:official\s*)?(?:music\s*)?(?:video|audio|lyric(?:s)?|visualizer|hd|hq|4k|remastered|feat\.?[^)]*|ft\.?[^)]*)\)/gi, "")
    .replace(/\[(?:official\s*)?(?:music\s*)?(?:video|audio|lyric(?:s)?|visualizer|hd|hq|4k|remastered|explicit|clean)\]/gi, "")
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/\s+/g, " ")
    .trim();

  const cleanAuthor = (author || "")
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/\bVEVO\b/gi, "")
    .replace(/\bOfficial\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  return { cleanTitle, cleanAuthor };
}

export class LyricsService {
  /**
   * Attempts LavaLyrics plugin first, then falls back cleanly to free LRCLIB API.
   */
  async fetchForTrack(player: Player | null | undefined, track: Track): Promise<LyricsPayload | null> {
    // 1. Try Lavalink's LavaLyrics plugin if active
    if (player) {
      try {
        const lavaLyrics = await player.getCurrentLyrics(false);
        if (lavaLyrics) {
          const lines = (lavaLyrics.lines || []).map((l) => l.line).filter(Boolean);
          const text = lavaLyrics.text || lines.join("\n");
          if (text.trim().length > 0) {
            return {
              title: track.info.title,
              artist: track.info.author,
              source: lavaLyrics.provider || "LavaLyrics",
              synced: lines.length > 0,
              lines: lines.length > 0 ? lines : text.split(/\r?\n/),
              plainText: text,
            };
          }
        }
      } catch (err) {
        logger.debug("LyricsService", "LavaLyrics unavailable or returned no match, trying LRCLIB", err);
      }
    }

    // 2. Fallback to LRCLIB (free, no API key required, supports synced + plain lyrics)
    const { cleanTitle, cleanAuthor } = cleanTrackQuery(track.info.title, track.info.author);
    return await this.searchLrclib(cleanTitle, cleanAuthor);
  }

  async searchByQuery(query: string): Promise<LyricsPayload | null> {
    return await this.searchLrclib(query, "");
  }

  private async searchLrclib(title: string, artist: string): Promise<LyricsPayload | null> {
    try {
      const searchQ = artist && !title.toLowerCase().includes(artist.toLowerCase())
        ? `${artist} ${title}`
        : title;

      const url = `https://lrclib.net/api/search?q=${encodeURIComponent(searchQ)}`;
      const res = await fetch(url, {
        headers: { "User-Agent": "DecibelMusicBot/1.0" },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return null;

      const items = (await res.json()) as Array<{
        trackName?: string;
        artistName?: string;
        plainLyrics?: string;
        syncedLyrics?: string;
      }>;

      if (!Array.isArray(items) || items.length === 0) return null;

      const match = items.find((i) => i.plainLyrics || i.syncedLyrics) || items[0];
      const rawText =
        match.plainLyrics ||
        (match.syncedLyrics ? match.syncedLyrics.replace(/^\[\d+:\d+(?:\.\d+)?\]\s*/gm, "") : "");

      if (!rawText || !rawText.trim()) return null;

      const lines = rawText.split(/\r?\n/);
      return {
        title: match.trackName || title,
        artist: match.artistName || artist || "Unknown Artist",
        source: "LRCLIB",
        synced: Boolean(match.syncedLyrics),
        lines,
        plainText: rawText.trim(),
      };
    } catch (err) {
      logger.warn("LyricsService", "LRCLIB lookup failed", err);
      return null;
    }
  }

  paginateLyrics(plainText: string, maxCharsPerPage = 3200): string[] {
    const lines = plainText.split(/\r?\n/);
    const pages: string[] = [];
    let current = "";

    for (const line of lines) {
      if (current.length + line.length + 1 > maxCharsPerPage && current.length > 0) {
        pages.push(current.trim());
        current = "";
      }
      current += `${line}\n`;
    }
    if (current.trim().length > 0) {
      pages.push(current.trim());
    }
    return pages.length > 0 ? pages : [plainText.slice(0, maxCharsPerPage)];
  }
}
