import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";
import type { LavalinkNodeOptions } from "lavalink-client";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..", "..");
const isWin = process.platform === "win32";

export const PATHS = {
  root: ROOT_DIR,
  envFile: path.join(ROOT_DIR, ".env"),
  runtime: path.join(ROOT_DIR, "runtime"),
  jre: path.join(ROOT_DIR, "runtime", "jre"),
  lavalinkDir: path.join(ROOT_DIR, "runtime", "lavalink"),
  lavalinkJar: path.join(ROOT_DIR, "runtime", "lavalink", "Lavalink.jar"),
  binDir: path.join(ROOT_DIR, "runtime", "bin"),
  ytdlpExe: path.join(ROOT_DIR, "runtime", "bin", isWin ? "yt-dlp.exe" : "yt-dlp"),
  ffmpegExe: path.join(ROOT_DIR, "runtime", "bin", isWin ? "ffmpeg.exe" : "ffmpeg"),
  ffprobeExe: path.join(ROOT_DIR, "runtime", "bin", isWin ? "ffprobe.exe" : "ffprobe"),
  cacheDir: path.join(ROOT_DIR, "runtime", "cache"),
  cacheYtdlp: path.join(ROOT_DIR, "runtime", "cache", "yt-dlp"),
  homeDir: path.join(ROOT_DIR, "runtime", "home"),
  tmpDir: path.join(ROOT_DIR, "runtime", "tmp"),
  dataDir: path.join(ROOT_DIR, "data"),
  dbFile: path.join(ROOT_DIR, "data", "decibel.sqlite"),
  jsonDbFile: path.join(ROOT_DIR, "data", "decibel-store.json"),
  logsDir: path.join(ROOT_DIR, "logs"),
} as const;

// Ensure essential data/log/tmp directories exist strictly inside ROOT_DIR (E:\ locally, /home/container on Wispbyte)
for (const dir of [PATHS.tmpDir, PATHS.cacheYtdlp, PATHS.dataDir, PATHS.logsDir, PATHS.homeDir]) {
  fs.mkdirSync(dir, { recursive: true });
}
if (isWin) {
  process.env.TEMP = PATHS.tmpDir;
  process.env.TMP = PATHS.tmpDir;
  process.env.XDG_CACHE_HOME = PATHS.cacheDir;
}

dotenv.config({ path: PATHS.envFile, quiet: true });

const envSchema = z.object({
  DISCORD_TOKEN: z.string().default(""),
  DISCORD_CLIENT_ID: z.string().default(""),
  DISCORD_DEV_GUILD_ID: z.string().default(""),

  DEFAULT_PREFIX: z.string().min(1).max(5).default("!"),
  DEFAULT_VOLUME: z.coerce.number().int().min(1).max(150).default(100),
  MAX_QUEUE_SIZE: z.coerce.number().int().min(10).max(5000).default(500),
  IDLE_DISCONNECT_SECONDS: z.coerce.number().int().min(15).max(3600).default(120),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  BOT_OWNERS: z.string().default(""),

  // "auto" uses local Lavalink on Windows when runtime/lavalink/Lavalink.jar exists,
  // and automatically uses Remote DAVE Lavalink v4.3+ nodes on Linux / Wispbyte!
  LAVALINK_MODE: z.enum(["auto", "local", "remote"]).default("auto"),
  LAVALINK_HOST: z.string().default("127.0.0.1"),
  LAVALINK_PORT: z.coerce.number().int().min(1).max(65535).default(2333),
  LAVALINK_PASSWORD: z.string().min(1).default("decibel_lavalink_secret_change_me"),
  LAVALINK_SECURE: z
    .union([z.boolean(), z.string()])
    .transform((v) => v === true || String(v).toLowerCase() === "true")
    .default(false),
  // Optional JSON array of extra/custom remote Lavalink v4 nodes for automatic failover
  LAVALINK_NODES: z.string().default(""),

  STREAM_PROXY_HOST: z.string().default("127.0.0.1"),
  STREAM_PROXY_PORT: z.coerce.number().int().min(1).max(65535).default(2334),
  YTDLP_TIMEOUT_MS: z.coerce.number().int().min(5000).max(120000).default(25000),

  YOUTUBE_OAUTH_REFRESH_TOKEN: z.string().default(""),
  SPOTIFY_CLIENT_ID: z.string().default(""),
  SPOTIFY_CLIENT_SECRET: z.string().default(""),
  APPLE_MUSIC_MEDIA_TOKEN: z.string().default(""),
  DEEZER_ARL: z.string().default(""),
  DEEZER_MASTER_KEY: z.string().default(""),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("[Config] Invalid environment variables:", parsed.error.issues);
  process.exit(1);
}
const cfg = parsed.data;

const hasLocalLavalinkJar = fs.existsSync(PATHS.lavalinkJar);
const isRemoteLavalink =
  cfg.LAVALINK_MODE === "remote" ||
  (cfg.LAVALINK_MODE === "auto" &&
    (!hasLocalLavalinkJar || (cfg.LAVALINK_HOST !== "127.0.0.1" && cfg.LAVALINK_HOST !== "localhost")));

const hasLocalStreamBinaries =
  !isRemoteLavalink && fs.existsSync(PATHS.ytdlpExe) && fs.existsSync(PATHS.ffmpegExe);

/**
 * Verified fast public Lavalink v4.3+/v4.4 SSL (DAVE E2EE) pool for cloud hosting.
 * Ordered fastest & most reliable first (vinster: <1s YT+Spotify+Search; trinium: v4.3.0 backup).
 */
/**
 * Verified low-load public Lavalink v4.3+/v4.4 SSL (DAVE E2EE) pool for cloud hosting.
 * Live health-scored by pickHealthyNode() (CPU load, playingPlayers, frame deficits):
 * 1. cloud-serenetia (Rust Marian v4.4.51 — ZERO Java GC stutters, ~9% CPU, ~4 playing players, 30+ sources)
 * 2. cloud-cratehost (India v4.3.0 — low-latency Asia routing, ~22% CPU, ~7 playing players)
 * 3. cloud-vinster   (v4.3.0 — last-resort backup only when #1 and #2 are unavailable)
 */
export const DEFAULT_CLOUD_LAVALINK_NODES: LavalinkNodeOptions[] = [
  {
    id: "cloud-serenetia",
    host: "lavalinkv4.serenetia.com",
    port: 443,
    authorization: "https://seretia.link/discord",
    secure: true,
    retryAmount: 30,
    retryDelay: 15_000,
    requestSignalTimeoutMS: 25_000,
    heartBeatInterval: 60_000,
    enablePingOnStatsCheck: false,
    autoChecks: { pluginValidations: false, sourcesValidations: false },
  },
  {
    id: "cloud-cratehost",
    host: "lavalink-free.cratehost.in",
    port: 443,
    authorization: "https://cratehost.in",
    secure: true,
    retryAmount: 30,
    retryDelay: 15_000,
    requestSignalTimeoutMS: 25_000,
    heartBeatInterval: 60_000,
    enablePingOnStatsCheck: false,
    autoChecks: { pluginValidations: false, sourcesValidations: false },
  },
  {
    id: "cloud-vinster",
    host: "freelavalinkvinster.in",
    port: 443,
    authorization: "youshallnotpass",
    secure: true,
    retryAmount: 20,
    retryDelay: 25_000,
    requestSignalTimeoutMS: 25_000,
    heartBeatInterval: 60_000,
    enablePingOnStatsCheck: false,
    autoChecks: { pluginValidations: false, sourcesValidations: false },
  },
];

export function resolveLavalinkNodes(): LavalinkNodeOptions[] {
  // 1. Explicit JSON list in LAVALINK_NODES takes highest priority
  if (cfg.LAVALINK_NODES.trim()) {
    try {
      const list = JSON.parse(cfg.LAVALINK_NODES);
      if (Array.isArray(list) && list.length > 0) {
        return list.map((n: any, idx: number) => ({
          id: String(n.id || `node-${idx + 1}`),
          host: String(n.host),
          port: Number(n.port || 443),
          authorization: String(n.authorization || n.password || "youshallnotpass"),
          secure: Boolean(n.secure),
          retryAmount: 30,
          retryDelay: 5_000,
          heartBeatInterval: 30_000,
          enablePingOnStatsCheck: true,
          autoChecks: { pluginValidations: false, sourcesValidations: false },
        }));
      }
    } catch (err) {
      console.warn("[Config] Invalid LAVALINK_NODES JSON, falling back to defaults:", err);
    }
  }

  // 2. Custom remote LAVALINK_HOST specified (e.g. paid Wispbyte Lavalink node)
  if (
    isRemoteLavalink &&
    cfg.LAVALINK_HOST !== "127.0.0.1" &&
    cfg.LAVALINK_HOST !== "localhost"
  ) {
    return [
      {
        id: "decibel-remote",
        host: cfg.LAVALINK_HOST,
        port: cfg.LAVALINK_PORT,
        authorization: cfg.LAVALINK_PASSWORD,
        secure: cfg.LAVALINK_SECURE,
        retryAmount: 50,
        retryDelay: 5_000,
        heartBeatInterval: 30_000,
        enablePingOnStatsCheck: true,
        autoChecks: { pluginValidations: false, sourcesValidations: false },
      },
      ...DEFAULT_CLOUD_LAVALINK_NODES,
    ];
  }

  // 3. Remote / Wispbyte free mode -> multi-node DAVE SSL cloud pool!
  if (isRemoteLavalink) {
    return DEFAULT_CLOUD_LAVALINK_NODES;
  }

  // 4. Local Windows E:\ mode -> portable Lavalink v4.3.0 on 127.0.0.1:2333
  return [
    {
      id: "decibel-local",
      host: cfg.LAVALINK_HOST,
      port: cfg.LAVALINK_PORT,
      authorization: cfg.LAVALINK_PASSWORD,
      secure: cfg.LAVALINK_SECURE,
      retryAmount: 50,
      retryDelay: 5_000,
      heartBeatInterval: 30_000,
      enablePingOnStatsCheck: true,
      autoChecks: { pluginValidations: true, sourcesValidations: false },
    },
  ];
}

export const env = {
  ...cfg,
  isRemoteLavalink,
  hasLocalStreamBinaries,
  ownerIds: new Set(
    cfg.BOT_OWNERS.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  ),
};

export function assertBotCredentials(): void {
  const missing: string[] = [];
  if (!env.DISCORD_TOKEN || env.DISCORD_TOKEN === "your_discord_bot_token_here") {
    missing.push("DISCORD_TOKEN");
  }
  if (!env.DISCORD_CLIENT_ID || env.DISCORD_CLIENT_ID === "your_discord_application_client_id_here") {
    missing.push("DISCORD_CLIENT_ID");
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required credentials in ${PATHS.envFile} (or environment variables): ${missing.join(", ")}.`
    );
  }
}
