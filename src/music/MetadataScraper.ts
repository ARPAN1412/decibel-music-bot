import { logger } from "../utils/logger.js";

export interface ScrapedTrackMeta {
  title: string;
  author: string;
  durationMs?: number;
  artworkUrl?: string | null;
  uri: string;
  isrc?: string | null;
  sourceName: string;
}

export interface ScrapedCollection {
  type: "track" | "playlist";
  playlistName?: string;
  playlistUrl?: string;
  artworkUrl?: string | null;
  sourceName: string;
  tracks: ScrapedTrackMeta[];
}

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function extractMetaTag(html: string, propertyOrName: string): string | null {
  const escaped = propertyOrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) return decodeHtmlEntities(m[1]);
  }
  return null;
}

/**
 * Tier 2 Zero-Key Fallback Metadata Resolver.
 * Allows Spotify, Apple Music, Deezer, Tidal, and Shazam links to resolve cleanly
 * even when the server owner hasn't configured paid/developer API keys in .env.
 */
export class MetadataScraper {
  async resolve(url: string): Promise<ScrapedCollection | null> {
    const lower = url.toLowerCase();
    try {
      if (
        lower.includes("open.spotify.com") ||
        lower.includes("spotify.link") ||
        lower.includes("spoti.fi") ||
        lower.includes("link.tospotify.com")
      ) {
        return await this.resolveSpotify(url);
      }
      if (lower.includes("deezer.com") || lower.includes("deezer.page.link")) {
        return await this.resolveDeezer(url);
      }
      if (lower.includes("music.apple.com")) {
        return await this.resolveAppleMusic(url);
      }
      if (lower.includes("tidal.com") || lower.includes("shazam.com")) {
        return await this.resolveGenericMusicPage(url, lower.includes("tidal") ? "tidal" : "shazam");
      }
    } catch (err) {
      logger.warn("MetadataScraper", `Failed fallback metadata scrape for ${url}`, err);
    }
    return null;
  }

  private async resolveSpotify(rawUrl: string): Promise<ScrapedCollection | null> {
    // Follow short links (spotify.link, spoti.fi, link.tospotify.com)
    let targetUrl = rawUrl;
    if (/spotify\.link|spoti\.fi|link\.tospotify\.com/i.test(rawUrl)) {
      const head = await fetch(rawUrl, { method: "GET", redirect: "follow", headers: BROWSER_HEADERS });
      targetUrl = head.url || rawUrl;
    }

    const match = targetUrl.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist|artist)\/([A-Za-z0-9]+)/i);
    if (!match) return null;

    const kind = match[1].toLowerCase();
    const id = match[2];
    const embedUrl = `https://open.spotify.com/embed/${kind}/${id}`;

    const res = await fetch(embedUrl, { headers: BROWSER_HEADERS, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return this.resolveSpotifyOEmbed(targetUrl);

    const html = await res.text();
    const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/i);
    if (nextDataMatch?.[1]) {
      try {
        const json = JSON.parse(nextDataMatch[1]);
        const entity = json?.props?.pageProps?.state?.data?.entity;
        if (entity) {
          const cover =
            entity.visualIdentity?.image?.[0]?.url ||
            entity.coverArt?.sources?.[0]?.url ||
            null;

          if (kind === "track") {
            const artists = Array.isArray(entity.artists)
              ? entity.artists.map((a: { name?: string }) => a.name).filter(Boolean).join(", ")
              : entity.subtitle || "Unknown Artist";
            return {
              type: "track",
              sourceName: "spotify",
              artworkUrl: cover,
              tracks: [
                {
                  title: entity.name || entity.title || "Spotify Track",
                  author: artists,
                  durationMs: Number(entity.duration || 0),
                  artworkUrl: cover,
                  uri: `https://open.spotify.com/track/${id}`,
                  sourceName: "spotify",
                },
              ],
            };
          }

          // Album, Playlist, or Artist top tracks
          const trackList = Array.isArray(entity.trackList) ? entity.trackList : [];
          if (trackList.length > 0) {
            const tracks: ScrapedTrackMeta[] = trackList.map((item: Record<string, unknown>) => {
              const itemUri = String(item.uri || "");
              const trackId = itemUri.startsWith("spotify:track:") ? itemUri.split(":")[2] : "";
              return {
                title: String(item.title || "Unknown Track"),
                author: String(item.subtitle || entity.subtitle || "Unknown Artist"),
                durationMs: Number(item.duration || 0),
                artworkUrl: cover,
                uri: trackId ? `https://open.spotify.com/track/${trackId}` : targetUrl,
                sourceName: "spotify",
              };
            });

            return {
              type: "playlist",
              playlistName: String(entity.name || entity.title || "Spotify Collection"),
              playlistUrl: targetUrl,
              artworkUrl: cover,
              sourceName: "spotify",
              tracks,
            };
          }
        }
      } catch (err) {
        logger.debug("MetadataScraper", "Failed parsing Spotify embed JSON", err);
      }
    }

    return this.resolveSpotifyOEmbed(targetUrl);
  }

  private async resolveSpotifyOEmbed(url: string): Promise<ScrapedCollection | null> {
    const res = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`, {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { title?: string; thumbnail_url?: string };
    if (!data.title) return null;
    return {
      type: "track",
      sourceName: "spotify",
      artworkUrl: data.thumbnail_url || null,
      tracks: [
        {
          title: data.title,
          author: "Spotify",
          artworkUrl: data.thumbnail_url || null,
          uri: url,
          sourceName: "spotify",
        },
      ],
    };
  }

  private async resolveDeezer(rawUrl: string): Promise<ScrapedCollection | null> {
    let targetUrl = rawUrl;
    if (rawUrl.includes("deezer.page.link")) {
      const head = await fetch(rawUrl, { redirect: "follow", headers: BROWSER_HEADERS });
      targetUrl = head.url || rawUrl;
    }

    const match = targetUrl.match(/deezer\.com\/(?:[a-z]{2}\/)?(track|album|playlist|artist)\/(\d+)/i);
    if (!match) return null;

    const kind = match[1].toLowerCase();
    const id = match[2];
    const apiEndpoint =
      kind === "artist"
        ? `https://api.deezer.com/artist/${id}/top?limit=25`
        : `https://api.deezer.com/${kind}/${id}`;

    const res = await fetch(apiEndpoint, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, any>;
    if (data.error) return null;

    if (kind === "track") {
      return {
        type: "track",
        sourceName: "deezer",
        artworkUrl: data.album?.cover_big || data.album?.cover_medium || null,
        tracks: [
          {
            title: String(data.title || "Deezer Track"),
            author: String(data.artist?.name || "Unknown Artist"),
            durationMs: Number(data.duration || 0) * 1000,
            artworkUrl: data.album?.cover_big || data.album?.cover_medium || null,
            uri: String(data.link || targetUrl),
            isrc: data.isrc ? String(data.isrc) : null,
            sourceName: "deezer",
          },
        ],
      };
    }

    const rawItems: any[] = kind === "artist" ? data.data || [] : data.tracks?.data || [];
    if (rawItems.length === 0) return null;

    const cover = data.picture_big || data.cover_big || rawItems[0]?.album?.cover_big || null;
    return {
      type: "playlist",
      playlistName: String(data.title || data.name || "Deezer Collection"),
      playlistUrl: targetUrl,
      artworkUrl: cover,
      sourceName: "deezer",
      tracks: rawItems.slice(0, 150).map((item) => ({
        title: String(item.title || "Unknown Track"),
        author: String(item.artist?.name || data.artist?.name || "Unknown Artist"),
        durationMs: Number(item.duration || 0) * 1000,
        artworkUrl: item.album?.cover_big || cover,
        uri: String(item.link || targetUrl),
        isrc: item.isrc ? String(item.isrc) : null,
        sourceName: "deezer",
      })),
    };
  }

  private async resolveAppleMusic(url: string): Promise<ScrapedCollection | null> {
    const res = await fetch(url, { headers: BROWSER_HEADERS, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const html = await res.text();

    // Try JSON-LD structured music data embedded on Apple Music web pages
    const jsonLdMatches = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    for (const m of jsonLdMatches) {
      try {
        const parsed = JSON.parse(m[1]);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of list) {
          if (item["@type"] === "MusicRecording" && item.name) {
            const artist =
              typeof item.byArtist === "string"
                ? item.byArtist
                : item.byArtist?.name || item.byArtist?.[0]?.name || "Apple Music";
            return {
              type: "track",
              sourceName: "applemusic",
              artworkUrl: item.image || extractMetaTag(html, "og:image"),
              tracks: [
                {
                  title: String(item.name),
                  author: String(artist),
                  artworkUrl: item.image || extractMetaTag(html, "og:image"),
                  uri: url,
                  sourceName: "applemusic",
                },
              ],
            };
          }
          if ((item["@type"] === "MusicAlbum" || item["@type"] === "MusicPlaylist") && Array.isArray(item.track)) {
            const cover = item.image || extractMetaTag(html, "og:image");
            const fallbackArtist = item.byArtist?.name || "Unknown Artist";
            const tracks: ScrapedTrackMeta[] = item.track.slice(0, 150).map((t: any) => ({
              title: String(t.name || "Unknown Track"),
              author: String(t.byArtist?.name || fallbackArtist),
              artworkUrl: cover,
              uri: t.url || url,
              sourceName: "applemusic",
            }));
            if (tracks.length > 0) {
              return {
                type: "playlist",
                playlistName: String(item.name || "Apple Music"),
                playlistUrl: url,
                artworkUrl: cover,
                sourceName: "applemusic",
                tracks,
              };
            }
          }
        }
      } catch {
        // continue checking other JSON-LD blocks
      }
    }

    return this.resolveGenericMusicPage(url, "applemusic", html);
  }

  private async resolveGenericMusicPage(
    url: string,
    sourceName: string,
    prefetchedHtml?: string
  ): Promise<ScrapedCollection | null> {
    const html =
      prefetchedHtml ??
      (await (await fetch(url, { headers: BROWSER_HEADERS, signal: AbortSignal.timeout(10000) })).text());

    const rawTitle = extractMetaTag(html, "og:title") || extractMetaTag(html, "twitter:title");
    if (!rawTitle) return null;

    const cleanTitle = rawTitle
      .replace(/\s+on Apple Music$/i, "")
      .replace(/\s*\|\s*TIDAL$/i, "")
      .replace(/\s*-\s*Shazam$/i, "")
      .trim();

    const desc = extractMetaTag(html, "og:description") || "";
    const artwork = extractMetaTag(html, "og:image");

    let title = cleanTitle;
    let author = sourceName;
    if (cleanTitle.includes(" by ")) {
      const idx = cleanTitle.lastIndexOf(" by ");
      title = cleanTitle.slice(0, idx).trim();
      author = cleanTitle.slice(idx + 4).trim();
    } else if (cleanTitle.includes(" - ")) {
      const parts = cleanTitle.split(" - ");
      author = parts[0].trim();
      title = parts.slice(1).join(" - ").trim();
    } else if (desc && desc.length < 120) {
      author = desc.split("·")[0]?.trim() || sourceName;
    }

    return {
      type: "track",
      sourceName,
      artworkUrl: artwork,
      tracks: [
        {
          title,
          author,
          artworkUrl: artwork,
          uri: url,
          sourceName,
        },
      ],
    };
  }
}
