import type { SponsorBlockSegment } from "lavalink-client";

export const COLORS = {
  PRIMARY: 0x7c3aed, // Vibrant Decibel Violet
  PLAYING: 0x8b5cf6, // Electric Purple
  STANDBY_247: 0x10b981, // Emerald Green (24/7 Active)
  SUCCESS: 0x22c55e,
  WARN: 0xf59e0b,
  ERROR: 0xef4444,
  INFO: 0x3b82f6,
  SPOTIFY: 0x1db954,
  YOUTUBE: 0xff0033,
  SOUNDCLOUD: 0xff5500,
} as const;

export const EMOJI = {
  MUSIC: "🎵",
  PLAY: "▶️",
  PAUSE: "⏸️",
  RESUME: "⏯️",
  STOP: "⏹️",
  SKIP: "⏭️",
  PREV: "⏮️",
  SHUFFLE: "🔀",
  LOOP_OFF: "➡️",
  LOOP_TRACK: "🔂",
  LOOP_QUEUE: "🔁",
  VOL_DOWN: "🔉",
  VOL_UP: "🔊",
  MUTE: "🔇",
  AUTOPLAY: "📻",
  QUEUE: "📜",
  LYRICS: "🎤",
  HEART: "❤️",
  ADD: "➕",
  FILTER: "🎛️",
  REWIND: "⏪",
  FORWARD: "⏩",
  LIVE: "🔴",
  STAY_247: "🟢",
  CHECK: "✅",
  CROSS: "❌",
  WARN: "⚠️",
  LINK: "🔗",
  LOCK: "🔒",
  UNLOCK: "🔓",
  SPARKLES: "✨",
} as const;

export interface RadioStation {
  id: string;
  name: string;
  genre: string;
  url: string;
  description: string;
}

export const RADIO_STATIONS: RadioStation[] = [
  {
    id: "lofi",
    name: "Lofi Girl — Beats to Relax/Study",
    genre: "Lo-Fi Hip-Hop",
    url: "https://www.youtube.com/watch?v=jfKfPfyJRdk",
    description: "24/7 chill lo-fi hip-hop beats",
  },
  {
    id: "synthwave",
    name: "Lofi Girl — Synthwave Radio",
    genre: "Synthwave / Retrowave",
    url: "https://www.youtube.com/watch?v=4xDzrJKXOOY",
    description: "24/7 retro synthwave & chillwave",
  },
  {
    id: "chillhop",
    name: "SomaFM — Groove Salad",
    genre: "Ambient / Downtempo",
    url: "https://ice1.somafm.com/groovesalad-256-mp3",
    description: "Nicely chilled plate of ambient/downtempo beats (Direct 256kbps MP3)",
  },
  {
    id: "vapor",
    name: "SomaFM — Vaporwaves",
    genre: "Vaporwave / Future Funk",
    url: "https://ice1.somafm.com/vaporwaves-128-mp3",
    description: "All Vaporwave, locked in 24/7",
  },
  {
    id: "deephouse",
    name: "SomaFM — Lush",
    genre: "Electronic / Chill Vocals",
    url: "https://ice1.somafm.com/lush-128-mp3",
    description: "Sensuous and mellow electronic vocals",
  },
  {
    id: "space",
    name: "SomaFM — Drone Zone",
    genre: "Ambient / Focus",
    url: "https://ice1.somafm.com/dronezone-256-mp3",
    description: "Atmospheric textures for deep focus & sleep",
  },
  {
    id: "indie",
    name: "SomaFM — Indie Pop Rocks!",
    genre: "Indie Pop / Rock",
    url: "https://ice1.somafm.com/indiepop-128-mp3",
    description: "Classic and modern indie pop favorites",
  },
  {
    id: "hiphop",
    name: "SomaFM — Fluid",
    genre: "Instrumental Hip-Hop / Future Soul",
    url: "https://ice1.somafm.com/fluid-128-mp3",
    description: "Instrumental hip-hop, future soul & liquid trap",
  },
  {
    id: "jazz",
    name: "SomaFM — Sonic Universe",
    genre: "Nu-Jazz / Avant-Garde",
    url: "https://ice1.somafm.com/sonicuniverse-256-mp3",
    description: "Transcending the world of jazz",
  },
  {
    id: "cyber",
    name: "Nightride FM — Cyberpunk Synth",
    genre: "Darksynth / Cyberpunk",
    url: "https://stream.nightride.fm/nightride.mp3",
    description: "24/7 Synthwave & Darksynth direct stream",
  },
];

export const DEFAULT_SPONSORBLOCK_SEGMENTS: SponsorBlockSegment[] = [
  "sponsor",
  "selfpromo",
  "music_offtopic",
];

export const ALL_SPONSORBLOCK_SEGMENTS: SponsorBlockSegment[] = [
  "sponsor",
  "selfpromo",
  "interaction",
  "intro",
  "outro",
  "preview",
  "music_offtopic",
  "filler",
];
