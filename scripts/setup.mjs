/**
 * Decibel Music Bot — Strict E-Drive Portable Runtime Bootstrapper
 * Downloads & verifies JRE 21 LTS, Lavalink v4.3.0, yt-dlp.exe, and FFmpeg
 * strictly inside E:\Decibel Music Bot\runtime\ with ZERO writes to C:\.
 */

import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const PATHS = {
  runtime: path.join(ROOT, "runtime"),
  jre: path.join(ROOT, "runtime", "jre"),
  lavalink: path.join(ROOT, "runtime", "lavalink"),
  lavalinkPlugins: path.join(ROOT, "runtime", "lavalink", "plugins"),
  bin: path.join(ROOT, "runtime", "bin"),
  cacheNpm: path.join(ROOT, "runtime", "cache", "npm"),
  cacheYtdlp: path.join(ROOT, "runtime", "cache", "yt-dlp"),
  cacheMaven: path.join(ROOT, "runtime", "cache", "maven"),
  home: path.join(ROOT, "runtime", "home"),
  tmp: path.join(ROOT, "runtime", "tmp"),
  data: path.join(ROOT, "data"),
  logs: path.join(ROOT, "logs"),
};

// Enforce E-drive temp/cache inside this process too
process.env.TEMP = PATHS.tmp;
process.env.TMP = PATHS.tmp;
process.env.XDG_CACHE_HOME = path.join(PATHS.runtime, "cache");
process.env.npm_config_cache = PATHS.cacheNpm;

const ARGS = new Set(process.argv.slice(2));
const FORCE = ARGS.has("--force");
const ONLY_YTDLP = ARGS.has("--update-ytdlp");

const LAVALINK_VERSION = "4.3.0";
const LAVALINK_URL = `https://github.com/lavalink-devs/Lavalink/releases/download/${LAVALINK_VERSION}/Lavalink.jar`;
const YTDLP_URL = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe";
const FFMPEG_URL = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip";
const ADOPTIUM_API = "https://api.adoptium.net/v3/assets/latest/21/hotspot?os=windows&architecture=x64&image_type=jre";

function ensureDirs() {
  for (const dir of Object.values(PATHS)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

async function downloadFile(url, destPath, label) {
  console.log(`\n[Download] ${label}`);
  console.log(`  URL : ${url}`);
  console.log(`  Dest: ${destPath}`);

  const res = await fetch(url, {
    headers: { "User-Agent": "DecibelMusicBot-Setup/1.0" },
    redirect: "follow",
  });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} ${res.statusText} downloading ${label}`);
  }

  const totalBytes = Number(res.headers.get("content-length") || 0);
  let downloaded = 0;
  let lastPrint = 0;

  const tmpDest = `${destPath}.part`;
  const fileStream = fs.createWriteStream(tmpDest);

  const reader = res.body.getReader();
  const nodeReadable = new Readable({
    async read() {
      try {
        const { done, value } = await reader.read();
        if (done) {
          this.push(null);
          return;
        }
        downloaded += value.byteLength;
        const now = Date.now();
        if (now - lastPrint > 600) {
          lastPrint = now;
          const mb = (downloaded / 1024 / 1024).toFixed(1);
          const pct = totalBytes > 0 ? ` (${Math.round((downloaded / totalBytes) * 100)}%)` : "";
          process.stdout.write(`\r  Progress: ${mb} MB${pct}   `);
        }
        this.push(Buffer.from(value));
      } catch (err) {
        this.destroy(err);
      }
    },
  });

  await pipeline(nodeReadable, fileStream);
  process.stdout.write(`\r  Completed: ${(downloaded / 1024 / 1024).toFixed(2)} MB          \n`);

  if (fs.existsSync(destPath)) {
    fs.unlinkSync(destPath);
  }
  fs.renameSync(tmpDest, destPath);
}

function extractZipOnEDrive(zipPath, targetDir) {
  console.log(`  Extracting ${path.basename(zipPath)} -> ${targetDir}`);
  fs.mkdirSync(targetDir, { recursive: true });
  // Use Windows built-in tar.exe (libarchive) which handles zip super fast without loading PowerShell temp modules
  const tarResult = spawnSync("tar.exe", ["-xf", zipPath, "-C", targetDir], {
    stdio: "inherit",
    env: { ...process.env, TEMP: PATHS.tmp, TMP: PATHS.tmp },
  });
  if (tarResult.status === 0) return;

  // Fallback to PowerShell Expand-Archive strictly with E:\ TEMP
  const psResult = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force`,
    ],
    {
      stdio: "inherit",
      env: { ...process.env, TEMP: PATHS.tmp, TMP: PATHS.tmp },
    }
  );
  if (psResult.status !== 0) {
    throw new Error(`Failed to extract ${zipPath}`);
  }
}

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

async function setupJre() {
  const existingJava = findFileRecursive(PATHS.jre, "java.exe");
  if (existingJava && !FORCE) {
    console.log(`[Skip] Portable JRE 21 already installed at ${existingJava}`);
    return existingJava;
  }

  console.log("\n[Step 1/4] Fetching Adoptium Temurin JRE 21 LTS metadata...");
  const metaRes = await fetch(ADOPTIUM_API, {
    headers: { "User-Agent": "DecibelMusicBot-Setup/1.0" },
  });
  if (!metaRes.ok) {
    throw new Error(`Failed to query Adoptium API: HTTP ${metaRes.status}`);
  }
  const assets = await metaRes.json();
  const pkg = assets?.[0]?.binary?.package;
  if (!pkg?.link) {
    throw new Error("Could not locate Temurin JRE 21 Windows x64 zip download link.");
  }

  const zipPath = path.join(PATHS.tmp, pkg.name || "temurin-jre21.zip");
  await downloadFile(pkg.link, zipPath, `Adoptium Temurin JRE 21 LTS (${pkg.name})`);

  // Clean old JRE folder before extracting
  if (fs.existsSync(PATHS.jre)) {
    fs.rmSync(PATHS.jre, { recursive: true, force: true });
  }
  fs.mkdirSync(PATHS.jre, { recursive: true });
  extractZipOnEDrive(zipPath, PATHS.jre);
  fs.rmSync(zipPath, { force: true });

  const javaExe = findFileRecursive(PATHS.jre, "java.exe");
  if (!javaExe) throw new Error("java.exe not found after extracting JRE archive!");
  console.log(`[OK] Portable Java ready: ${javaExe}`);
  return javaExe;
}

async function setupLavalink() {
  const jarPath = path.join(PATHS.lavalink, "Lavalink.jar");
  if (fs.existsSync(jarPath) && !FORCE) {
    console.log(`[Skip] Lavalink.jar already present at ${jarPath}`);
    return jarPath;
  }
  console.log(`\n[Step 2/4] Downloading Lavalink v${LAVALINK_VERSION} (DAVE E2EE Ready)...`);
  await downloadFile(LAVALINK_URL, jarPath, `Lavalink v${LAVALINK_VERSION}`);
  console.log(`[OK] Lavalink ready: ${jarPath}`);
  return jarPath;
}

async function setupYtdlp() {
  const ytdlpPath = path.join(PATHS.bin, "yt-dlp.exe");
  if (fs.existsSync(ytdlpPath) && !FORCE && !ONLY_YTDLP) {
    console.log(`[Skip] yt-dlp.exe already present at ${ytdlpPath}`);
    return ytdlpPath;
  }
  console.log("\n[Step 3/4] Downloading portable yt-dlp.exe (1,700+ sites)...");
  await downloadFile(YTDLP_URL, ytdlpPath, "yt-dlp.exe (latest)");
  console.log(`[OK] yt-dlp ready: ${ytdlpPath}`);
  return ytdlpPath;
}

async function setupFfmpeg() {
  const ffmpegPath = path.join(PATHS.bin, "ffmpeg.exe");
  const ffprobePath = path.join(PATHS.bin, "ffprobe.exe");
  if (fs.existsSync(ffmpegPath) && fs.existsSync(ffprobePath) && !FORCE) {
    console.log(`[Skip] FFmpeg & FFprobe already present in ${PATHS.bin}`);
    return ffmpegPath;
  }

  console.log("\n[Step 4/4] Downloading portable FFmpeg Win64 static build...");
  const zipPath = path.join(PATHS.tmp, "ffmpeg-win64-gpl.zip");
  const extractDir = path.join(PATHS.tmp, "ffmpeg-extract");
  if (fs.existsSync(extractDir)) fs.rmSync(extractDir, { recursive: true, force: true });

  await downloadFile(FFMPEG_URL, zipPath, "FFmpeg Win64 GPL Static");
  extractZipOnEDrive(zipPath, extractDir);

  const srcFfmpeg = findFileRecursive(extractDir, "ffmpeg.exe");
  const srcFfprobe = findFileRecursive(extractDir, "ffprobe.exe");
  if (!srcFfmpeg || !srcFfprobe) {
    throw new Error("Could not locate ffmpeg.exe / ffprobe.exe inside downloaded zip!");
  }

  fs.copyFileSync(srcFfmpeg, ffmpegPath);
  fs.copyFileSync(srcFfprobe, ffprobePath);

  // Clean up temporary archive and extracted extras to save space
  fs.rmSync(zipPath, { force: true });
  fs.rmSync(extractDir, { recursive: true, force: true });

  console.log(`[OK] FFmpeg ready: ${ffmpegPath}`);
  return ffmpegPath;
}

function verifyBinaries(javaExe) {
  console.log("\n================ Verification ================");
  const env = { ...process.env, TEMP: PATHS.tmp, TMP: PATHS.tmp };

  if (javaExe) {
    const javaOut = spawnSync(javaExe, ["-version"], { encoding: "utf8", env });
    const firstLine = (javaOut.stderr || javaOut.stdout || "").split(/\r?\n/)[0];
    console.log(`  Java     : ${firstLine}`);
  }

  const ytdlpPath = path.join(PATHS.bin, "yt-dlp.exe");
  if (fs.existsSync(ytdlpPath)) {
    const ver = execFileSync(ytdlpPath, ["--version"], { encoding: "utf8", env }).trim();
    console.log(`  yt-dlp   : ${ver}`);
  }

  const ffmpegPath = path.join(PATHS.bin, "ffmpeg.exe");
  if (fs.existsSync(ffmpegPath)) {
    const ver = execFileSync(ffmpegPath, ["-version"], { encoding: "utf8", env }).split(/\r?\n/)[0];
    console.log(`  FFmpeg   : ${ver}`);
  }

  const jarPath = path.join(PATHS.lavalink, "Lavalink.jar");
  if (fs.existsSync(jarPath)) {
    const sizeMb = (fs.statSync(jarPath).size / 1024 / 1024).toFixed(2);
    console.log(`  Lavalink : v${LAVALINK_VERSION} (${sizeMb} MB)`);
  }

  console.log(`  Root Dir : ${ROOT}`);
  console.log(`  Temp Dir : ${PATHS.tmp}`);
  console.log("==============================================");
}

async function main() {
  console.log("========================================================");
  console.log("  Decibel Music Bot — Strict E-Drive Portable Setup");
  console.log("========================================================");
  ensureDirs();

  if (ONLY_YTDLP) {
    await setupYtdlp();
    verifyBinaries(findFileRecursive(PATHS.jre, "java.exe"));
    return;
  }

  const javaExe = await setupJre();
  await setupLavalink();
  await setupYtdlp();
  await setupFfmpeg();
  verifyBinaries(javaExe);
  console.log("\nAll portable runtimes are installed strictly inside E:\\Decibel Music Bot\\runtime\\");
}

main().catch((err) => {
  console.error("\n[Setup Error]", err);
  process.exit(1);
});
