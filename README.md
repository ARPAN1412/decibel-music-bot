# Decibel Music Bot

An advanced Discord Music Bot built with **Node.js v24 + TypeScript + Discord.js v14 + Lavalink v4.3.0 (DAVE E2EE)** — strictly self-contained inside `E:\Decibel Music Bot\`.

## Key Features
- **Full Interactive Music Controller:** Live Now Playing embed with artwork, progress bar, 3 rows of buttons (`Prev`, `Pause/Resume`, `Skip`, `Stop`, `Shuffle`, `Loop`, `Vol ±10%`, `Autoplay`, `Queue`, `Seek ±15s`, `Lyrics`, `Save Playlist`, `Add Track Modal`), and a 15-preset **DSP Audio Filter** dropdown.
- **Dedicated Music Request Channel (`/setup channel`):** Drop any link, song name, or audio file into a dedicated text channel with a permanently pinned controller.
- **True 24/7 Permanent Voice Mode (`/247 on`):** Persisted in SQLite — never leaves the voice channel when the queue ends, when everyone leaves, after `/stop`, after disconnects/kicks, or even after a bot/PC restart. Supports `silent` standby, `autoplay`, and `radio` fallback modes, plus channel lock & Stage channel auto-unsuppress.
- **Every Link Supported (3-Tier Universal Resolver):**
  - **Tier 1 (Lavalink v4.3+ + Plugins):** YouTube (videos, Shorts, Music, playlists, mixes, live), SoundCloud, Bandcamp, Twitch, Vimeo, NicoNico, Direct `.mp3/.flac/.wav/.ogg/.m3u8`/Icecast radio streams, Discord file attachments, plus `LavaSrc`, `SponsorBlock`, and `LavaLyrics`.
  - **Tier 2 (Zero-Key Metadata Mirror):** Spotify, Apple Music, Deezer, Tidal, and Shazam links work out of the box without developer API keys (optional keys in `.env` unlock direct API/ISRC features).
  - **Tier 3 (Portable `yt-dlp` + Local Loopback `FFmpeg` Bridge):** TikTok, Instagram, X/Twitter, Reddit, Facebook, Bilibili, Mixcloud, Audiomack, Kick, Dailymotion, Podcasts, and **1,700+ other sites** — plus automatic YouTube failover — with full Lavalink volume, pause/resume, and DSP audio filters.
- **Strict E-Drive Isolation:** Portable Temurin JRE 21, Lavalink v4.3.0, plugins, `yt-dlp.exe`, `ffmpeg.exe`, npm cache, temp files, logs, and SQLite DB all stay inside `E:\Decibel Music Bot\`.

---

## Quick Start (3 Steps)

### 1. Create Your Discord Bot & Copy Credentials
1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and create a **New Application**.
2. Go to **General Information** → copy your **Application ID** (`DISCORD_CLIENT_ID`).
3. Go to **Bot** → click **Reset Token** → copy your **Bot Token** (`DISCORD_TOKEN`).
4. Under **Bot → Privileged Gateway Intents**, enable **Message Content Intent** (required for `/setup` Request Channel & `!` prefix commands).
5. Go to **OAuth2 → URL Generator**:
   - Scopes: `bot`, `applications.commands`
   - Bot Permissions: `View Channels`, `Send Messages`, `Manage Messages`, `Embed Links`, `Attach Files`, `Read Message History`, `Connect`, `Speak`, `Use Voice Activity`, `Manage Channels` (for `/setup`)
   - Open the generated URL to invite Decibel to your server.

### 2. Configure `.env`
Copy `.env.example` to `.env` inside `E:\Decibel Music Bot\` and fill in:
```env
DISCORD_TOKEN=your_actual_bot_token
DISCORD_CLIENT_ID=your_actual_application_id
```

### 3. Launch Decibel!
Double-click **`start.bat`** inside `E:\Decibel Music Bot\`.
It automatically boots portable Lavalink v4.3.0 (DAVE E2EE), verifies all plugins, registers slash commands, restores any 24/7 permanent voice sessions, and starts the bot!

## Maintenance
- **Update `yt-dlp` extractors anytime:** Double-click `update-extractors.bat`.
- **Re-run setup or repair portable runtimes:** Double-click `setup.bat`.
