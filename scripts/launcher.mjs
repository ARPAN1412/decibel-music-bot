/**
 * Decibel Music Bot — Unified E-Drive Process Supervisor
 * Boots Portable Temurin JRE 21 + Lavalink v4.3.0 (DAVE E2EE) strictly on E:,
 * waits for Lavalink REST health + plugins, then boots the Discord bot cleanly.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const PATHS = {
  envFile: path.join(ROOT, ".env"),
  jreDir: path.join(ROOT, "runtime", "jre"),
  lavalinkDir: path.join(ROOT, "runtime", "lavalink"),
  lavalinkJar: path.join(ROOT, "runtime", "lavalink", "Lavalink.jar"),
  lavalinkPlugins: path.join(ROOT, "runtime", "lavalink", "plugins"),
  ytdlpExe: path.join(ROOT, "runtime", "bin", "yt-dlp.exe"),
  ffmpegExe: path.join(ROOT, "runtime", "bin", "ffmpeg.exe"),
  tmpDir: path.join(ROOT, "runtime", "tmp"),
  homeDir: path.join(ROOT, "runtime", "home"),
  cacheDir: path.join(ROOT, "runtime", "cache"),
  logsDir: path.join(ROOT, "logs"),
  distEntry: path.join(ROOT, "dist", "index.js"),
};

for (const dir of [PATHS.tmpDir, PATHS.homeDir, PATHS.cacheDir, PATHS.logsDir, PATHS.lavalinkPlugins]) {
  fs.mkdirSync(dir, { recursive: true });
}

dotenv.config({ path: PATHS.envFile, quiet: true });

const ARGS = new Set(process.argv.slice(2));
const LAVALINK_ONLY = ARGS.has("--lavalink-only");
const LAVALINK_HOST = process.env.LAVALINK_HOST || "127.0.0.1";
const LAVALINK_PORT = Number(process.env.LAVALINK_PORT || 2333);
const LAVALINK_PASSWORD = process.env.LAVALINK_PASSWORD || "decibel_lavalink_secret_change_me";

function findFileRecursive(dir, filename) {
  if (!fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, filename);
      if (found) return found;
    } else if (entry.name.toLowerCase() === filename.toLowerCase()) {
      return full;
    }
  }
  return null;
}

function buildIsolatedEnv() {
  const hasSpotify = Boolean(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET);
  const hasApple = Boolean(process.env.APPLE_MUSIC_MEDIA_TOKEN);
  const hasDeezer = Boolean(process.env.DEEZER_MASTER_KEY && process.env.DEEZER_ARL);
  const hasYtOauth = Boolean(process.env.YOUTUBE_OAUTH_REFRESH_TOKEN);

  return {
    ...process.env,
    TEMP: PATHS.tmpDir,
    TMP: PATHS.tmpDir,
    XDG_CACHE_HOME: PATHS.cacheDir,
    npm_config_cache: path.join(PATHS.cacheDir, "npm"),
    USERPROFILE_ORIGINAL: process.env.USERPROFILE || "",
    LAVALINK_HOST,
    LAVALINK_PORT: String(LAVALINK_PORT),
    LAVALINK_PASSWORD,
    YOUTUBE_OAUTH_ENABLED: String(hasYtOauth),
    LAVASRC_SPOTIFY_ENABLED: String(hasSpotify),
    LAVASRC_APPLEMUSIC_ENABLED: String(hasApple),
    LAVASRC_DEEZER_ENABLED: String(hasDeezer),
  };
}

async function waitForLavalink(timeoutMs = 150_000) {
  const start = Date.now();
  const infoUrl = `http://${LAVALINK_HOST}:${LAVALINK_PORT}/v4/info`;

  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(infoUrl, {
        headers: { Authorization: LAVALINK_PASSWORD },
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Not listening yet
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Lavalink did not become ready at ${infoUrl} within ${timeoutMs / 1000}s`);
}

let lavalinkProc = null;
let botProc = null;
let shuttingDown = false;

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\n[Launcher] Shutting down Decibel Bot and Lavalink...");

  if (botProc && !botProc.killed) {
    try {
      botProc.kill("SIGTERM");
    } catch {}
  }
  if (lavalinkProc && !lavalinkProc.killed) {
    try {
      lavalinkProc.kill("SIGTERM");
    } catch {}
  }

  setTimeout(() => process.exit(code), 1500).unref();
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

async function main() {
  console.log("========================================================");
  console.log("  Decibel Music Bot — Unified E-Drive Launcher");
  console.log("========================================================");

  const javaExe = findFileRecursive(PATHS.jreDir, "java.exe");
  if (!javaExe || !fs.existsSync(PATHS.lavalinkJar) || !fs.existsSync(PATHS.ytdlpExe) || !fs.existsSync(PATHS.ffmpegExe)) {
    console.error("[Launcher] Missing portable runtimes inside E:\\Decibel Music Bot\\runtime\\");
    console.error("           Run setup.bat (or `node scripts/setup.mjs`) first.");
    process.exit(1);
  }

  const isolatedEnv = buildIsolatedEnv();

  // Check if Lavalink is already running on the configured port
  let info = null;
  try {
    const check = await fetch(`http://${LAVALINK_HOST}:${LAVALINK_PORT}/v4/info`, {
      headers: { Authorization: LAVALINK_PASSWORD },
      signal: AbortSignal.timeout(1500),
    });
    if (check.ok) {
      info = await check.json();
      console.log(`[Launcher] Reusing running Lavalink v${info?.version?.semver} on ${LAVALINK_HOST}:${LAVALINK_PORT}`);
    }
  } catch {
    // Expected when not already running
  }

  if (!info) {
    console.log(`[Launcher] Starting Lavalink v4.3+ using portable JRE 21...`);
    console.log(`  Java   : ${javaExe}`);
    console.log(`  Temp   : ${PATHS.tmpDir}`);
    console.log(`  Home   : ${PATHS.homeDir}`);

    const jvmArgs = [
      `-Djava.io.tmpdir=${PATHS.tmpDir}`,
      `-Duser.home=${PATHS.homeDir}`,
      "-Xmx768m",
      "-jar",
      PATHS.lavalinkJar,
    ];

    lavalinkProc = spawn(javaExe, jvmArgs, {
      cwd: PATHS.lavalinkDir,
      env: isolatedEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    lavalinkProc.stdout.on("data", (d) => {
      const text = d.toString("utf8").trimEnd();
      if (text) {
        for (const line of text.split(/\r?\n/)) {
          console.log(`[Lavalink] ${line}`);
        }
      }
    });
    lavalinkProc.stderr.on("data", (d) => {
      const text = d.toString("utf8").trimEnd();
      if (text) {
        for (const line of text.split(/\r?\n/)) {
          console.error(`[Lavalink:err] ${line}`);
        }
      }
    });
    lavalinkProc.on("exit", (code) => {
      if (!shuttingDown) {
        console.error(`[Launcher] Lavalink exited unexpectedly with code ${code}`);
        shutdown(code || 1);
      }
    });

    console.log("[Launcher] Waiting for Lavalink v4.3+ & plugins to finish initializing...");
    info = await waitForLavalink();
  }

  const pluginNames = (info?.plugins || []).map((p) => `${p.name}@${p.version}`).join(", ") || "none";
  const sourceNames = (info?.sourceManagers || []).join(", ") || "none";
  console.log(`\n[Launcher] Lavalink Ready!`);
  console.log(`  Version : ${info?.version?.semver || "unknown"} (JVM ${info?.jvm || "21"})`);
  console.log(`  Plugins : ${pluginNames}`);
  console.log(`  Sources : ${sourceNames}`);

  if (LAVALINK_ONLY) {
    console.log("\n[Launcher] --lavalink-only check succeeded. Shutting down cleanly.");
    shutdown(0);
    return;
  }

  // Verify Discord credentials before spawning the bot
  const token = process.env.DISCORD_TOKEN || "";
  const clientId = process.env.DISCORD_CLIENT_ID || "";
  if (!token || token === "your_discord_bot_token_here" || !clientId || clientId === "your_discord_application_client_id_here") {
    console.error("\n[Launcher] Discord credentials not configured yet!");
    console.error(`  1. Copy "${path.join(ROOT, ".env.example")}" -> "${PATHS.envFile}"`);
    console.error("  2. Fill in DISCORD_TOKEN and DISCORD_CLIENT_ID from https://discord.com/developers/applications");
    console.error("  3. Enable 'Message Content Intent' under Bot -> Privileged Gateway Intents");
    console.error("  4. Run start.bat again!\n");
    shutdown(1);
    return;
  }

  console.log("\n[Launcher] Starting Decibel Music Bot...");
  const useBuiltJs = fs.existsSync(PATHS.distEntry);
  const cmd = useBuiltJs ? process.execPath : path.join(ROOT, "node_modules", ".bin", "tsx.cmd");
  const args = useBuiltJs ? [PATHS.distEntry] : [path.join(ROOT, "src", "index.ts")];

  botProc = spawn(cmd, args, {
    cwd: ROOT,
    env: isolatedEnv,
    stdio: "inherit",
    shell: !useBuiltJs,
  });

  botProc.on("exit", (code) => {
    if (!shuttingDown) {
      console.log(`[Launcher] Bot process exited with code ${code}`);
      shutdown(code || 0);
    }
  });
}

main().catch((err) => {
  console.error("[Launcher Fatal]", err);
  shutdown(1);
});
