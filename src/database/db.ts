import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { env, PATHS } from "../config/env.js";
import { DEFAULT_SPONSORBLOCK_SEGMENTS } from "../config/constants.js";
import type { SponsorBlockSegment } from "lavalink-client";

export type Idle247Mode = "silent" | "autoplay" | "radio";
export type AnnounceMode = "controller" | "minimal" | "silent";

export interface GuildSettings {
  guildId: string;
  prefix: string;
  defaultVolume: number;
  maxQueueSize: number;
  announceMode: AnnounceMode;
  autoplayDefault: boolean;
  djRoleId: string | null;
  voteSkipRatio: number;
  sponsorBlockEnabled: boolean;
  sponsorBlockSegments: SponsorBlockSegment[];
  dedupeQueue: boolean;
  allowedTextChannelId: string | null;
  allowedVoiceChannelId: string | null;
  idleDisconnectSeconds: number;
}

export interface Stay247Config {
  guildId: string;
  enabled: boolean;
  voiceChannelId: string;
  textChannelId: string | null;
  idleMode: Idle247Mode;
  radioStation: string;
  pauseWhenEmpty: boolean;
  lockChannel: boolean;
  autoRejoin: boolean;
  updatedBy: string | null;
  updatedAt: number;
}

export interface RequestChannelConfig {
  guildId: string;
  channelId: string;
  messageId: string;
}

export interface PlaylistRecord {
  id: number;
  ownerId: string;
  guildId: string | null;
  name: string;
  isPublic: boolean;
  createdAt: number;
  trackCount?: number;
}

export interface PlaylistTrackRecord {
  id: number;
  playlistId: number;
  position: number;
  title: string;
  author: string;
  uri: string;
  durationMs: number;
  artworkUrl: string | null;
  sourceName: string;
}

export interface PlayHistoryRecord {
  id: number;
  guildId: string;
  title: string;
  author: string;
  uri: string;
  durationMs: number;
  sourceName: string;
  requestedBy: string;
  playedAt: number;
}

interface SqliteLike {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { lastInsertRowid?: number | bigint };
  };
  close(): void;
}

interface JsonStoreState {
  nextPlaylistId: number;
  nextTrackId: number;
  nextHistoryId: number;
  guildSettings: Record<string, GuildSettings>;
  stay247: Record<string, Stay247Config>;
  requestChannels: Record<string, RequestChannelConfig>;
  playlists: PlaylistRecord[];
  playlistTracks: PlaylistTrackRecord[];
  playHistory: PlayHistoryRecord[];
}

function tryOpenNodeSqlite(dbPath: string): SqliteLike | null {
  try {
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite") as { DatabaseSync?: new (p: string) => SqliteLike };
    if (typeof mod?.DatabaseSync === "function") {
      return new mod.DatabaseSync(dbPath);
    }
  } catch {
    // Node < 22.5 (e.g. Wispbyte Node 20 container) — seamlessly fall back to atomic JSON store!
  }
  return null;
}

export class DecibelDatabase {
  public readonly sqlite: SqliteLike | null;
  public readonly engine: "node:sqlite" | "json";
  private readonly jsonPath: string;
  private state: JsonStoreState;

  constructor(dbPath: string = PATHS.dbFile) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.jsonPath = dbPath.endsWith(".sqlite") ? dbPath.replace(/\.sqlite$/i, ".json") : `${dbPath}.json`;
    this.state = {
      nextPlaylistId: 1,
      nextTrackId: 1,
      nextHistoryId: 1,
      guildSettings: {},
      stay247: {},
      requestChannels: {},
      playlists: [],
      playlistTracks: [],
      playHistory: [],
    };

    const sqliteConn = tryOpenNodeSqlite(dbPath);
    if (sqliteConn) {
      this.sqlite = sqliteConn;
      this.engine = "node:sqlite";
      this.sqlite.exec("PRAGMA journal_mode = WAL;");
      this.sqlite.exec("PRAGMA foreign_keys = ON;");
      this.sqlite.exec("PRAGMA synchronous = NORMAL;");
      this.migrate();
    } else {
      this.sqlite = null;
      this.engine = "json";
      this.loadJson();
    }
  }

  private loadJson(): void {
    try {
      if (fs.existsSync(this.jsonPath)) {
        const raw = JSON.parse(fs.readFileSync(this.jsonPath, "utf8")) as Partial<JsonStoreState>;
        this.state = {
          nextPlaylistId: raw.nextPlaylistId ?? 1,
          nextTrackId: raw.nextTrackId ?? 1,
          nextHistoryId: raw.nextHistoryId ?? 1,
          guildSettings: raw.guildSettings ?? {},
          stay247: raw.stay247 ?? {},
          requestChannels: raw.requestChannels ?? {},
          playlists: raw.playlists ?? [],
          playlistTracks: raw.playlistTracks ?? [],
          playHistory: raw.playHistory ?? [],
        };
      }
    } catch {
      // Start fresh on corrupted JSON
    }
  }

  private saveJson(): void {
    if (this.engine !== "json") return;
    const tmp = `${this.jsonPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmp, this.jsonPath);
  }

  private defaultGuildSettings(guildId: string): GuildSettings {
    return {
      guildId,
      prefix: env.DEFAULT_PREFIX,
      defaultVolume: env.DEFAULT_VOLUME,
      maxQueueSize: env.MAX_QUEUE_SIZE,
      announceMode: "controller",
      autoplayDefault: false,
      djRoleId: null,
      voteSkipRatio: 0.5,
      sponsorBlockEnabled: true,
      sponsorBlockSegments: [...DEFAULT_SPONSORBLOCK_SEGMENTS],
      dedupeQueue: false,
      allowedTextChannelId: null,
      allowedVoiceChannelId: null,
      idleDisconnectSeconds: env.IDLE_DISCONNECT_SECONDS,
    };
  }

  private migrate(): void {
    if (!this.sqlite) return;
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS guild_settings (
        guild_id TEXT PRIMARY KEY,
        prefix TEXT NOT NULL DEFAULT '${env.DEFAULT_PREFIX.replace(/'/g, "''")}',
        default_volume INTEGER NOT NULL DEFAULT ${env.DEFAULT_VOLUME},
        max_queue_size INTEGER NOT NULL DEFAULT ${env.MAX_QUEUE_SIZE},
        announce_mode TEXT NOT NULL DEFAULT 'controller',
        autoplay_default INTEGER NOT NULL DEFAULT 0,
        dj_role_id TEXT,
        vote_skip_ratio REAL NOT NULL DEFAULT 0.5,
        sponsorblock_enabled INTEGER NOT NULL DEFAULT 1,
        sponsorblock_segments TEXT NOT NULL DEFAULT '${JSON.stringify(DEFAULT_SPONSORBLOCK_SEGMENTS)}',
        dedupe_queue INTEGER NOT NULL DEFAULT 0,
        allowed_text_channel_id TEXT,
        allowed_voice_channel_id TEXT,
        idle_disconnect_seconds INTEGER NOT NULL DEFAULT ${env.IDLE_DISCONNECT_SECONDS}
      );

      CREATE TABLE IF NOT EXISTS guild_247_config (
        guild_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        voice_channel_id TEXT NOT NULL,
        text_channel_id TEXT,
        idle_mode TEXT NOT NULL DEFAULT 'silent',
        radio_station TEXT NOT NULL DEFAULT 'lofi',
        pause_when_empty INTEGER NOT NULL DEFAULT 0,
        lock_channel INTEGER NOT NULL DEFAULT 1,
        auto_rejoin INTEGER NOT NULL DEFAULT 1,
        updated_by TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS request_channels (
        guild_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS playlists (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id TEXT NOT NULL,
        guild_id TEXT,
        name TEXT NOT NULL,
        is_public INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        UNIQUE(owner_id, name COLLATE NOCASE)
      );

      CREATE TABLE IF NOT EXISTS playlist_tracks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        playlist_id INTEGER NOT NULL,
        position INTEGER NOT NULL,
        title TEXT NOT NULL,
        author TEXT NOT NULL,
        uri TEXT NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        artwork_url TEXT,
        source_name TEXT NOT NULL DEFAULT 'unknown',
        FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_playlist_tracks_pid ON playlist_tracks(playlist_id, position);

      CREATE TABLE IF NOT EXISTS play_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        title TEXT NOT NULL,
        author TEXT NOT NULL,
        uri TEXT NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        source_name TEXT NOT NULL DEFAULT 'unknown',
        requested_by TEXT NOT NULL DEFAULT 'Unknown',
        played_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_play_history_guild ON play_history(guild_id, played_at DESC);
    `);
  }

  // ===================== GUILD SETTINGS =====================

  getGuildSettings(guildId: string): GuildSettings {
    if (!this.sqlite) {
      return this.state.guildSettings[guildId]
        ? { ...this.defaultGuildSettings(guildId), ...this.state.guildSettings[guildId] }
        : this.defaultGuildSettings(guildId);
    }

    const row = this.sqlite
      .prepare("SELECT * FROM guild_settings WHERE guild_id = ?")
      .get(guildId) as Record<string, unknown> | undefined;

    if (!row) return this.defaultGuildSettings(guildId);

    let segments = [...DEFAULT_SPONSORBLOCK_SEGMENTS];
    try {
      const parsed = JSON.parse(String(row.sponsorblock_segments || "[]"));
      if (Array.isArray(parsed)) segments = parsed as SponsorBlockSegment[];
    } catch {
      // Fallback to default
    }

    return {
      guildId: String(row.guild_id),
      prefix: String(row.prefix || env.DEFAULT_PREFIX),
      defaultVolume: Number(row.default_volume ?? env.DEFAULT_VOLUME),
      maxQueueSize: Number(row.max_queue_size ?? env.MAX_QUEUE_SIZE),
      announceMode: String(row.announce_mode || "controller") as AnnounceMode,
      autoplayDefault: Boolean(row.autoplay_default),
      djRoleId: row.dj_role_id ? String(row.dj_role_id) : null,
      voteSkipRatio: Number(row.vote_skip_ratio ?? 0.5),
      sponsorBlockEnabled: Boolean(row.sponsorblock_enabled),
      sponsorBlockSegments: segments,
      dedupeQueue: Boolean(row.dedupe_queue),
      allowedTextChannelId: row.allowed_text_channel_id ? String(row.allowed_text_channel_id) : null,
      allowedVoiceChannelId: row.allowed_voice_channel_id ? String(row.allowed_voice_channel_id) : null,
      idleDisconnectSeconds: Number(row.idle_disconnect_seconds ?? env.IDLE_DISCONNECT_SECONDS),
    };
  }

  updateGuildSettings(guildId: string, patch: Partial<Omit<GuildSettings, "guildId">>): GuildSettings {
    const current = this.getGuildSettings(guildId);
    const next: GuildSettings = { ...current, ...patch, guildId };

    if (!this.sqlite) {
      this.state.guildSettings[guildId] = next;
      this.saveJson();
      return next;
    }

    this.sqlite
      .prepare(
        `INSERT INTO guild_settings (
          guild_id, prefix, default_volume, max_queue_size, announce_mode, autoplay_default,
          dj_role_id, vote_skip_ratio, sponsorblock_enabled, sponsorblock_segments,
          dedupe_queue, allowed_text_channel_id, allowed_voice_channel_id, idle_disconnect_seconds
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          prefix = excluded.prefix,
          default_volume = excluded.default_volume,
          max_queue_size = excluded.max_queue_size,
          announce_mode = excluded.announce_mode,
          autoplay_default = excluded.autoplay_default,
          dj_role_id = excluded.dj_role_id,
          vote_skip_ratio = excluded.vote_skip_ratio,
          sponsorblock_enabled = excluded.sponsorblock_enabled,
          sponsorblock_segments = excluded.sponsorblock_segments,
          dedupe_queue = excluded.dedupe_queue,
          allowed_text_channel_id = excluded.allowed_text_channel_id,
          allowed_voice_channel_id = excluded.allowed_voice_channel_id,
          idle_disconnect_seconds = excluded.idle_disconnect_seconds`
      )
      .run(
        next.guildId,
        next.prefix,
        next.defaultVolume,
        next.maxQueueSize,
        next.announceMode,
        next.autoplayDefault ? 1 : 0,
        next.djRoleId,
        next.voteSkipRatio,
        next.sponsorBlockEnabled ? 1 : 0,
        JSON.stringify(next.sponsorBlockSegments),
        next.dedupeQueue ? 1 : 0,
        next.allowedTextChannelId,
        next.allowedVoiceChannelId,
        next.idleDisconnectSeconds
      );

    return next;
  }

  // ===================== 24/7 PERMANENT VC MODE =====================

  get247Config(guildId: string): Stay247Config | null {
    if (!this.sqlite) {
      return this.state.stay247[guildId] ?? null;
    }
    const row = this.sqlite
      .prepare("SELECT * FROM guild_247_config WHERE guild_id = ?")
      .get(guildId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.map247Row(row);
  }

  getAllEnabled247Configs(): Stay247Config[] {
    if (!this.sqlite) {
      return Object.values(this.state.stay247).filter((c) => c.enabled);
    }
    const rows = this.sqlite
      .prepare("SELECT * FROM guild_247_config WHERE enabled = 1")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.map247Row(r));
  }

  upsert247Config(config: Stay247Config): Stay247Config {
    if (!this.sqlite) {
      this.state.stay247[config.guildId] = { ...config };
      this.saveJson();
      return config;
    }
    this.sqlite
      .prepare(
        `INSERT INTO guild_247_config (
          guild_id, enabled, voice_channel_id, text_channel_id, idle_mode,
          radio_station, pause_when_empty, lock_channel, auto_rejoin, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          enabled = excluded.enabled,
          voice_channel_id = excluded.voice_channel_id,
          text_channel_id = excluded.text_channel_id,
          idle_mode = excluded.idle_mode,
          radio_station = excluded.radio_station,
          pause_when_empty = excluded.pause_when_empty,
          lock_channel = excluded.lock_channel,
          auto_rejoin = excluded.auto_rejoin,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at`
      )
      .run(
        config.guildId,
        config.enabled ? 1 : 0,
        config.voiceChannelId,
        config.textChannelId,
        config.idleMode,
        config.radioStation,
        config.pauseWhenEmpty ? 1 : 0,
        config.lockChannel ? 1 : 0,
        config.autoRejoin ? 1 : 0,
        config.updatedBy,
        config.updatedAt
      );
    return config;
  }

  disable247(guildId: string, updatedBy?: string): void {
    if (!this.sqlite) {
      if (this.state.stay247[guildId]) {
        this.state.stay247[guildId].enabled = false;
        this.state.stay247[guildId].updatedBy = updatedBy ?? null;
        this.state.stay247[guildId].updatedAt = Date.now();
        this.saveJson();
      }
      return;
    }
    this.sqlite
      .prepare("UPDATE guild_247_config SET enabled = 0, updated_by = ?, updated_at = ? WHERE guild_id = ?")
      .run(updatedBy ?? null, Date.now(), guildId);
  }

  private map247Row(row: Record<string, unknown>): Stay247Config {
    return {
      guildId: String(row.guild_id),
      enabled: Boolean(row.enabled),
      voiceChannelId: String(row.voice_channel_id),
      textChannelId: row.text_channel_id ? String(row.text_channel_id) : null,
      idleMode: String(row.idle_mode || "silent") as Idle247Mode,
      radioStation: String(row.radio_station || "lofi"),
      pauseWhenEmpty: Boolean(row.pause_when_empty),
      lockChannel: Boolean(row.lock_channel),
      autoRejoin: Boolean(row.auto_rejoin),
      updatedBy: row.updated_by ? String(row.updated_by) : null,
      updatedAt: Number(row.updated_at || 0),
    };
  }

  // ===================== REQUEST CHANNELS =====================

  getRequestChannel(guildId: string): RequestChannelConfig | null {
    if (!this.sqlite) {
      return this.state.requestChannels[guildId] ?? null;
    }
    const row = this.sqlite
      .prepare("SELECT * FROM request_channels WHERE guild_id = ?")
      .get(guildId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      guildId: String(row.guild_id),
      channelId: String(row.channel_id),
      messageId: String(row.message_id),
    };
  }

  setRequestChannel(guildId: string, channelId: string, messageId: string): void {
    if (!this.sqlite) {
      this.state.requestChannels[guildId] = { guildId, channelId, messageId };
      this.saveJson();
      return;
    }
    this.sqlite
      .prepare(
        `INSERT INTO request_channels (guild_id, channel_id, message_id)
         VALUES (?, ?, ?)
         ON CONFLICT(guild_id) DO UPDATE SET
           channel_id = excluded.channel_id,
           message_id = excluded.message_id`
      )
      .run(guildId, channelId, messageId);
  }

  deleteRequestChannel(guildId: string): void {
    if (!this.sqlite) {
      delete this.state.requestChannels[guildId];
      this.saveJson();
      return;
    }
    this.sqlite.prepare("DELETE FROM request_channels WHERE guild_id = ?").run(guildId);
  }

  // ===================== PLAYLISTS =====================

  createPlaylist(ownerId: string, name: string, guildId: string | null = null, isPublic = false): PlaylistRecord {
    const cleanName = name.trim().slice(0, 64);
    const createdAt = Date.now();
    if (!this.sqlite) {
      const rec: PlaylistRecord = {
        id: this.state.nextPlaylistId++,
        ownerId,
        guildId,
        name: cleanName,
        isPublic,
        createdAt,
        trackCount: 0,
      };
      this.state.playlists.push(rec);
      this.saveJson();
      return rec;
    }
    const res = this.sqlite
      .prepare("INSERT INTO playlists (owner_id, guild_id, name, is_public, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(ownerId, guildId, cleanName, isPublic ? 1 : 0, createdAt);
    return {
      id: Number(res.lastInsertRowid),
      ownerId,
      guildId,
      name: cleanName,
      isPublic,
      createdAt,
      trackCount: 0,
    };
  }

  getPlaylistByName(ownerId: string, name: string): PlaylistRecord | null {
    if (!this.sqlite) {
      const target = name.trim().toLowerCase();
      const pl = this.state.playlists.find((p) => p.ownerId === ownerId && p.name.toLowerCase() === target);
      if (!pl) return null;
      return {
        ...pl,
        trackCount: this.state.playlistTracks.filter((t) => t.playlistId === pl.id).length,
      };
    }
    const row = this.sqlite
      .prepare(
        `SELECT p.*, (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id) AS track_count
         FROM playlists p
         WHERE p.owner_id = ? AND p.name = ? COLLATE NOCASE`
      )
      .get(ownerId, name.trim()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapPlaylistRow(row);
  }

  listUserPlaylists(ownerId: string): PlaylistRecord[] {
    if (!this.sqlite) {
      return this.state.playlists
        .filter((p) => p.ownerId === ownerId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((pl) => ({
          ...pl,
          trackCount: this.state.playlistTracks.filter((t) => t.playlistId === pl.id).length,
        }));
    }
    const rows = this.sqlite
      .prepare(
        `SELECT p.*, (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id) AS track_count
         FROM playlists p
         WHERE p.owner_id = ?
         ORDER BY p.created_at DESC`
      )
      .all(ownerId) as Record<string, unknown>[];
    return rows.map((r) => this.mapPlaylistRow(r));
  }

  deletePlaylist(playlistId: number): void {
    if (!this.sqlite) {
      this.state.playlists = this.state.playlists.filter((p) => p.id !== playlistId);
      this.state.playlistTracks = this.state.playlistTracks.filter((t) => t.playlistId !== playlistId);
      this.saveJson();
      return;
    }
    this.sqlite.prepare("DELETE FROM playlists WHERE id = ?").run(playlistId);
  }

  renamePlaylist(playlistId: number, newName: string): void {
    const clean = newName.trim().slice(0, 64);
    if (!this.sqlite) {
      const pl = this.state.playlists.find((p) => p.id === playlistId);
      if (pl) {
        pl.name = clean;
        this.saveJson();
      }
      return;
    }
    this.sqlite.prepare("UPDATE playlists SET name = ? WHERE id = ?").run(clean, playlistId);
  }

  addPlaylistTracks(
    playlistId: number,
    tracks: Array<Omit<PlaylistTrackRecord, "id" | "playlistId" | "position">>
  ): number {
    if (!this.sqlite) {
      let pos = this.state.playlistTracks
        .filter((t) => t.playlistId === playlistId)
        .reduce((m, t) => Math.max(m, t.position), 0);
      for (const t of tracks) {
        pos += 1;
        this.state.playlistTracks.push({
          id: this.state.nextTrackId++,
          playlistId,
          position: pos,
          title: t.title.slice(0, 200),
          author: t.author.slice(0, 120),
          uri: t.uri,
          durationMs: Math.max(0, Math.floor(t.durationMs || 0)),
          artworkUrl: t.artworkUrl,
          sourceName: t.sourceName || "unknown",
        });
      }
      this.saveJson();
      return tracks.length;
    }

    const maxRow = this.sqlite
      .prepare("SELECT COALESCE(MAX(position), 0) AS max_pos FROM playlist_tracks WHERE playlist_id = ?")
      .get(playlistId) as { max_pos: number };
    let pos = Number(maxRow?.max_pos || 0);

    const stmt = this.sqlite.prepare(
      `INSERT INTO playlist_tracks (playlist_id, position, title, author, uri, duration_ms, artwork_url, source_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );

    this.sqlite.exec("BEGIN");
    try {
      for (const t of tracks) {
        pos += 1;
        stmt.run(
          playlistId,
          pos,
          t.title.slice(0, 200),
          t.author.slice(0, 120),
          t.uri,
          Math.max(0, Math.floor(t.durationMs || 0)),
          t.artworkUrl,
          t.sourceName || "unknown"
        );
      }
      this.sqlite.exec("COMMIT");
    } catch (err) {
      this.sqlite.exec("ROLLBACK");
      throw err;
    }
    return tracks.length;
  }

  getPlaylistTracks(playlistId: number): PlaylistTrackRecord[] {
    if (!this.sqlite) {
      return this.state.playlistTracks
        .filter((t) => t.playlistId === playlistId)
        .sort((a, b) => a.position - b.position);
    }
    const rows = this.sqlite
      .prepare("SELECT * FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC")
      .all(playlistId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      playlistId: Number(r.playlist_id),
      position: Number(r.position),
      title: String(r.title),
      author: String(r.author),
      uri: String(r.uri),
      durationMs: Number(r.duration_ms || 0),
      artworkUrl: r.artwork_url ? String(r.artwork_url) : null,
      sourceName: String(r.source_name || "unknown"),
    }));
  }

  removePlaylistTrackByIndex(playlistId: number, oneBasedIndex: number): PlaylistTrackRecord | null {
    const tracks = this.getPlaylistTracks(playlistId);
    const target = tracks[oneBasedIndex - 1];
    if (!target) return null;

    if (!this.sqlite) {
      this.state.playlistTracks = this.state.playlistTracks.filter((t) => t.id !== target.id);
      const remaining = this.getPlaylistTracks(playlistId);
      remaining.forEach((t, idx) => {
        t.position = idx + 1;
      });
      this.saveJson();
      return target;
    }

    this.sqlite.prepare("DELETE FROM playlist_tracks WHERE id = ?").run(target.id);
    const remaining = tracks.filter((t) => t.id !== target.id);
    const updateStmt = this.sqlite.prepare("UPDATE playlist_tracks SET position = ? WHERE id = ?");
    remaining.forEach((t, idx) => updateStmt.run(idx + 1, t.id));
    return target;
  }

  private mapPlaylistRow(row: Record<string, unknown>): PlaylistRecord {
    return {
      id: Number(row.id),
      ownerId: String(row.owner_id),
      guildId: row.guild_id ? String(row.guild_id) : null,
      name: String(row.name),
      isPublic: Boolean(row.is_public),
      createdAt: Number(row.created_at || 0),
      trackCount: Number(row.track_count ?? 0),
    };
  }

  // ===================== PLAY HISTORY =====================

  recordHistory(entry: Omit<PlayHistoryRecord, "id" | "playedAt">): void {
    if (!this.sqlite) {
      this.state.playHistory.unshift({
        id: this.state.nextHistoryId++,
        guildId: entry.guildId,
        title: entry.title.slice(0, 200),
        author: entry.author.slice(0, 120),
        uri: entry.uri,
        durationMs: Math.max(0, Math.floor(entry.durationMs || 0)),
        sourceName: entry.sourceName || "unknown",
        requestedBy: entry.requestedBy || "Unknown",
        playedAt: Date.now(),
      });
      // Keep latest 100 per guild
      let count = 0;
      this.state.playHistory = this.state.playHistory.filter((h) => {
        if (h.guildId !== entry.guildId) return true;
        count += 1;
        return count <= 100;
      });
      this.saveJson();
      return;
    }

    this.sqlite
      .prepare(
        `INSERT INTO play_history (guild_id, title, author, uri, duration_ms, source_name, requested_by, played_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.guildId,
        entry.title.slice(0, 200),
        entry.author.slice(0, 120),
        entry.uri,
        Math.max(0, Math.floor(entry.durationMs || 0)),
        entry.sourceName || "unknown",
        entry.requestedBy || "Unknown",
        Date.now()
      );

    this.sqlite
      .prepare(
        `DELETE FROM play_history WHERE guild_id = ? AND id NOT IN (
          SELECT id FROM play_history WHERE guild_id = ? ORDER BY played_at DESC LIMIT 100
        )`
      )
      .run(entry.guildId, entry.guildId);
  }

  getHistory(guildId: string, limit = 15): PlayHistoryRecord[] {
    if (!this.sqlite) {
      return this.state.playHistory.filter((h) => h.guildId === guildId).slice(0, limit);
    }
    const rows = this.sqlite
      .prepare("SELECT * FROM play_history WHERE guild_id = ? ORDER BY played_at DESC LIMIT ?")
      .all(guildId, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      guildId: String(r.guild_id),
      title: String(r.title),
      author: String(r.author),
      uri: String(r.uri),
      durationMs: Number(r.duration_ms || 0),
      sourceName: String(r.source_name || "unknown"),
      requestedBy: String(r.requested_by || "Unknown"),
      playedAt: Number(r.played_at || 0),
    }));
  }

  close(): void {
    this.sqlite?.close();
  }
}
