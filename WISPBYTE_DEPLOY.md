# Deploying Decibel Music Bot to Wispbyte (512MB Free Tier)

Decibel Music Bot is cross-platform and automatically switches to **Cloud Multi-Node DAVE Lavalink** (`~70 MB RAM`, `~35 MB disk`) when deployed to a Linux Wispbyte container.

## 1. Push Code to Your New GitHub Repository (`ARPAN1412/decibel-music-bot`)
Run from `E:\Decibel Music Bot\` with a GitHub Personal Access Token (`repo` scope):
```powershell
$env:GITHUB_TOKEN = "your_github_pat"
node scripts/push-github.mjs ARPAN1412 decibel-music-bot
```
*(Automatically excludes `.env`, `.npmrc`, `runtime/` binaries, `node_modules/`, `data/`, and `logs/`—zero tokens or Windows files are ever uploaded, and any `Kanami` repo is strictly blocked.)*

## 2. Configure Wispbyte Server (Node.js)
1. Create a **Node.js** server on Wispbyte (recommended Node 20, 22, or 24 — `DecibelDatabase` auto-uses `node:sqlite` on Node 22.5+/24 and falls back to atomic JSON on Node 18–22).
2. In the **GitHub / Startup** tab:
   - **Git Repo Address:** `https://github.com/ARPAN1412/decibel-music-bot.git`
   - **Branch:** `main`
   - **Main File / Entrypoint:** `index.js`
   - **Keep files not in repository:** Enabled (keeps your `.env` and `data/` folder across git pulls!)
3. In **File Manager**, create a new file named **`.env`** in the root (`/home/container/.env`) and paste:
   ```env
   DISCORD_TOKEN=your_decibel_music_bot_token
   DISCORD_CLIENT_ID=1587951342851199039
   LAVALINK_MODE=remote
   DEFAULT_PREFIX=!
   DEFAULT_VOLUME=80
   ```
4. **Stop your local PC copy** (if running) so two instances don't reply twice, then click **Start** in Wispbyte!

## 3. Built-in Remote Lavalink v4.3+/v4.4 DAVE Failover Pool
When `LAVALINK_MODE=remote` is active, Decibel automatically connects with `autoMove: true` failover across 4 SSL DAVE-compliant public Lavalink v4 nodes (`triniumhost`, `vinster`, `serenetia`, `naig`) supporting YouTube, Spotify, Apple Music, Deezer, Tidal, SoundCloud, TikTok, Reddit, Bilibili, Mixcloud, Twitch, Vimeo, and HTTP streams.
You can also point to your own private/paid Wispbyte Lavalink node anytime by adding `LAVALINK_HOST`, `LAVALINK_PORT`, `LAVALINK_PASSWORD`, and `LAVALINK_SECURE=true` to `.env`.
