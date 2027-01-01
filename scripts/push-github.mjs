/**
 * Decibel Music Bot — Zero-Install GitHub Repository Uploader
 * Pushes all clean source files to a NEW GitHub repository (never touches Kanami,
 * never uploads .env / tokens / node_modules / runtime / data / logs).
 *
 * Usage:
 *   GITHUB_TOKEN=ghp_xxx node scripts/push-github.mjs ARPAN1412 decibel-music-bot
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const OWNER = process.argv[2] || "ARPAN1412";
const REPO = process.argv[3] || "decibel-music-bot";
const TOKEN = process.env.GITHUB_TOKEN || "";

if (/kanami/i.test(REPO)) {
  console.error("[Safety Guard] Refusing to touch any repository related to Kanami!");
  process.exit(1);
}

if (!TOKEN) {
  console.error("Missing GITHUB_TOKEN environment variable.");
  console.error("Usage: $env:GITHUB_TOKEN='ghp_...'; node scripts/push-github.mjs ARPAN1412 decibel-music-bot");
  process.exit(1);
}

const EXCLUDED_DIRS = new Set(["node_modules", "dist", "data", "logs", ".git"]);
const EXCLUDED_FILES = new Set([".env", ".npmrc", "decibel-music-bot-clean.zip"]);
const COMMIT_MESSAGE =
  process.env.COMMIT_MESSAGE ||
  process.argv[4] ||
  "Update Decibel Music Bot (low-load audio nodes, lossless Opus, /fix & Kerit Cloud ready)";

function collectCleanFiles(dir = ROOT, relBase = "") {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      // Under runtime/, ONLY include runtime/lavalink/application.yml (no JRE/jars/exes/cache/tmp!)
      if (rel === "runtime") {
        const appYml = path.join(ROOT, "runtime", "lavalink", "application.yml");
        if (fs.existsSync(appYml)) {
          results.push({ rel: "runtime/lavalink/application.yml", full: appYml });
        }
        continue;
      }
      results.push(...collectCleanFiles(full, rel));
    } else {
      if (
        EXCLUDED_FILES.has(entry.name) ||
        entry.name.endsWith(".log") ||
        entry.name.endsWith(".sqlite") ||
        entry.name.endsWith(".zip")
      ) {
        continue;
      }
      results.push({ rel, full });
    }
  }
  return results;
}

async function gh(endpoint, options = {}) {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "DecibelMusicBot-Deployer/1.0",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { ok: res.ok, status: res.status, data: json };
}

async function main() {
  const files = collectCleanFiles();
  console.log(`Collected ${files.length} clean project files (strictly excluding .env, .npmrc, runtime binaries, node_modules, data, logs).`);

  // Ensure repo exists (create if 404)
  const repoCheck = await gh(`/repos/${OWNER}/${REPO}`);
  if (repoCheck.status === 404) {
    console.log(`Creating brand-new private repository ${OWNER}/${REPO}...`);
    const created = await gh("/user/repos", {
      method: "POST",
      body: JSON.stringify({
        name: REPO,
        description: "Decibel Music Bot — Advanced Discord Music Bot with Full Controller, 24/7 Permanent VC Mode & Wispbyte Support",
        private: true,
        auto_init: true,
      }),
    });
    if (!created.ok) {
      throw new Error(`Failed creating repo: HTTP ${created.status} ${JSON.stringify(created.data)}`);
    }
    // Wait briefly for GitHub to finish initial commit on main
    await new Promise((r) => setTimeout(r, 2000));
  } else if (!repoCheck.ok) {
    throw new Error(`Failed accessing repo ${OWNER}/${REPO}: HTTP ${repoCheck.status} ${JSON.stringify(repoCheck.data)}`);
  }

  // Get default branch ref
  const repoInfo = (await gh(`/repos/${OWNER}/${REPO}`)).data;
  const branch = repoInfo.default_branch || "main";
  const refRes = await gh(`/repos/${OWNER}/${REPO}/git/ref/heads/${branch}`);

  let parentSha = null;
  let baseTreeSha = null;

  if (refRes.ok) {
    parentSha = refRes.data.object.sha;
    const commitRes = await gh(`/repos/${OWNER}/${REPO}/git/commits/${parentSha}`);
    baseTreeSha = commitRes.data?.tree?.sha ?? null;
  } else {
    // Empty repo with 0 commits: bootstrap README.md via contents API first
    console.log("Initializing empty repository on branch main...");
    const readmeContent = fs.readFileSync(path.join(ROOT, "README.md")).toString("base64");
    const initRes = await gh(`/repos/${OWNER}/${REPO}/contents/README.md`, {
      method: "PUT",
      body: JSON.stringify({ message: "Initial commit", content: readmeContent, branch: "main" }),
    });
    if (!initRes.ok) {
      throw new Error(`Failed initializing empty repo: HTTP ${initRes.status} ${JSON.stringify(initRes.data)}`);
    }
    parentSha = initRes.data.commit.sha;
    baseTreeSha = initRes.data.commit.tree.sha;
  }

  console.log(`Uploading ${files.length} files to ${OWNER}/${REPO}@${branch}...`);
  const treeItems = [];
  for (const f of files) {
    const contentB64 = fs.readFileSync(f.full).toString("base64");
    const blobRes = await gh(`/repos/${OWNER}/${REPO}/git/blobs`, {
      method: "POST",
      body: JSON.stringify({ content: contentB64, encoding: "base64" }),
    });
    if (!blobRes.ok) {
      throw new Error(`Failed uploading blob ${f.rel}: HTTP ${blobRes.status}`);
    }
    treeItems.push({
      path: f.rel,
      mode: "100644",
      type: "blob",
      sha: blobRes.data.sha,
    });
  }

  const treeRes = await gh(`/repos/${OWNER}/${REPO}/git/trees`, {
    method: "POST",
    body: JSON.stringify({ tree: treeItems }),
  });
  if (!treeRes.ok) {
    throw new Error(`Failed creating git tree: HTTP ${treeRes.status} ${JSON.stringify(treeRes.data)}`);
  }

  const commitRes = await gh(`/repos/${OWNER}/${REPO}/git/commits`, {
    method: "POST",
    body: JSON.stringify({
      message: COMMIT_MESSAGE,
      tree: treeRes.data.sha,
      parents: parentSha ? [parentSha] : [],
    }),
  });
  if (!commitRes.ok) {
    throw new Error(`Failed creating commit: HTTP ${commitRes.status} ${JSON.stringify(commitRes.data)}`);
  }

  const updateRef = await gh(`/repos/${OWNER}/${REPO}/git/refs/heads/${branch}`, {
    method: "PATCH",
    body: JSON.stringify({ sha: commitRes.data.sha, force: true }),
  });
  if (!updateRef.ok) {
    throw new Error(`Failed updating ref ${branch}: HTTP ${updateRef.status} ${JSON.stringify(updateRef.data)}`);
  }

  console.log(`\n[SUCCESS] Pushed ${files.length} files to https://github.com/${OWNER}/${REPO}`);
  console.log(`  Commit: ${commitRes.data.sha}`);
  console.log(`  Clone : https://github.com/${OWNER}/${REPO}.git`);
}

main().catch((err) => {
  console.error("[GitHub Push Error]", err);
  process.exit(1);
});
