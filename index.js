/**
 * Universal Entrypoint for Wispbyte (Pterodactyl Linux containers) & Local Windows E:\
 * - If local portable Lavalink.jar + JRE exist AND LAVALINK_MODE !== 'remote', boots local launcher.mjs.
 * - On Wispbyte / Linux cloud hosting (512MB RAM), boots the lightweight Node.js bot directly!
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, ".env"), quiet: true });

const mode = (process.env.LAVALINK_MODE || "auto").toLowerCase();
const hasLocalLavalink = fs.existsSync(path.join(__dirname, "runtime", "lavalink", "Lavalink.jar"));
const shouldLaunchLocalLavalink =
  mode === "local" || (mode === "auto" && process.platform === "win32" && hasLocalLavalink);

if (shouldLaunchLocalLavalink) {
  await import(pathToFileURL(path.join(__dirname, "scripts", "launcher.mjs")).href);
} else {
  const distEntry = path.join(__dirname, "dist", "index.js");
  if (fs.existsSync(distEntry)) {
    await import(pathToFileURL(distEntry).href);
  } else {
    // Run TypeScript directly via bundled tsx (works cleanly on Wispbyte without a manual build step!)
    const tsxCli = path.join(__dirname, "node_modules", "tsx", "dist", "cli.mjs");
    const child = spawn(process.execPath, [tsxCli, path.join(__dirname, "src", "index.ts")], {
      cwd: __dirname,
      stdio: "inherit",
      env: process.env,
    });
    child.on("exit", (code) => process.exit(code ?? 0));
    process.on("SIGINT", () => child.kill("SIGINT"));
    process.on("SIGTERM", () => child.kill("SIGTERM"));
  }
}
