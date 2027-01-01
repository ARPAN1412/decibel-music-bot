import { FilterManager, type EQBand, type Player } from "lavalink-client";

export interface FilterPresetDefinition {
  id: string;
  label: string;
  emoji: string;
  description: string;
  apply: (player: Player) => Promise<void>;
}

const TREBLE_EQ: EQBand[] = [
  { band: 0, gain: -0.05 },
  { band: 1, gain: -0.05 },
  { band: 9, gain: 0.12 },
  { band: 10, gain: 0.18 },
  { band: 11, gain: 0.22 },
  { band: 12, gain: 0.24 },
  { band: 13, gain: 0.22 },
  { band: 14, gain: 0.18 },
];

const LOFI_EQ: EQBand[] = [
  { band: 0, gain: 0.14 },
  { band: 1, gain: 0.12 },
  { band: 2, gain: 0.08 },
  { band: 10, gain: -0.14 },
  { band: 11, gain: -0.18 },
  { band: 12, gain: -0.22 },
  { band: 13, gain: -0.24 },
  { band: 14, gain: -0.24 },
];

const RADIO_EQ: EQBand[] = [
  { band: 0, gain: -0.25 },
  { band: 1, gain: -0.25 },
  { band: 2, gain: -0.15 },
  { band: 5, gain: 0.2 },
  { band: 6, gain: 0.25 },
  { band: 7, gain: 0.2 },
  { band: 11, gain: -0.2 },
  { band: 12, gain: -0.25 },
  { band: 13, gain: -0.25 },
  { band: 14, gain: -0.25 },
];

export const FILTER_PRESETS: FilterPresetDefinition[] = [
  {
    id: "clear",
    label: "Off (Pure Lossless Audio)",
    emoji: "✨",
    description: "Clear all filters/EQ for pure native Opus passthrough quality",
    apply: async (player) => {
      await player.filterManager.clearEQ().catch(() => {});
      await player.filterManager.resetFilters();
      player.setData("activePreset", null);
    },
  },
  {
    id: "bassboost_low",
    label: "Bass Boost — Soft",
    emoji: "🔊",
    description: "Warm, punchy sub-bass lift without distortion",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.setEQ(FilterManager.EQList.BassboostLow);
      player.setData("activePreset", "Bass Boost (Soft)");
    },
  },
  {
    id: "bassboost_high",
    label: "Bass Boost — Heavy",
    emoji: "💥",
    description: "Deep club-style heavy bass boost",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.setEQ(FilterManager.EQList.BassboostHigh);
      player.setData("activePreset", "Bass Boost (Heavy)");
    },
  },
  {
    id: "nightcore",
    label: "Nightcore",
    emoji: "⚡",
    description: "Faster tempo & higher pitch (+15% speed, +15% pitch)",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.toggleNightcore(1.15, 1.15, 1.0);
      player.setData("activePreset", "Nightcore");
    },
  },
  {
    id: "vaporwave",
    label: "Vaporwave / Slowed",
    emoji: "🌆",
    description: "Dreamy slowed-down tempo and lowered pitch",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.toggleVaporwave(0.84, 0.86, 1.0);
      player.setData("activePreset", "Vaporwave / Slowed");
    },
  },
  {
    id: "8d",
    label: "8D Audio",
    emoji: "🎧",
    description: "Spatial 360-degree rotating stereo panning effect",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.toggleRotation(0.2);
      player.setData("activePreset", "8D Audio");
    },
  },
  {
    id: "karaoke",
    label: "Karaoke",
    emoji: "🎤",
    description: "Reduces center-panned lead vocals for sing-alongs",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.toggleKaraoke(1.0, 1.0, 220, 100);
      player.setData("activePreset", "Karaoke");
    },
  },
  {
    id: "lofi",
    label: "Lo-Fi / Soft",
    emoji: "☕",
    description: "Warm rolled-off highs and gentle low-pass chill tone",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.setEQ(LOFI_EQ);
      await player.filterManager.toggleLowPass(14);
      player.setData("activePreset", "Lo-Fi / Soft");
    },
  },
  {
    id: "tremolo",
    label: "Tremolo",
    emoji: "🌊",
    description: "Rhythmic oscillating volume wave effect",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.toggleTremolo(4.0, 0.55);
      player.setData("activePreset", "Tremolo");
    },
  },
  {
    id: "vibrato",
    label: "Vibrato",
    emoji: "〰️",
    description: "Warbly pitch oscillation effect",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.toggleVibrato(4.0, 0.5);
      player.setData("activePreset", "Vibrato");
    },
  },
  {
    id: "treble",
    label: "Treble Boost",
    emoji: "🔔",
    description: "Crisp sparkle on vocals, hi-hats, and acoustic strings",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.setEQ(TREBLE_EQ);
      player.setData("activePreset", "Treble Boost");
    },
  },
  {
    id: "pop",
    label: "Pop EQ",
    emoji: "🌟",
    description: "Polished vocal clarity and balanced modern pop punch",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.setEQ(FilterManager.EQList.Pop);
      player.setData("activePreset", "Pop EQ");
    },
  },
  {
    id: "rock",
    label: "Rock EQ",
    emoji: "🎸",
    description: "Enhanced guitars, snare punch, and driving lows",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.setEQ(FilterManager.EQList.Rock);
      player.setData("activePreset", "Rock EQ");
    },
  },
  {
    id: "electronic",
    label: "Electronic / EDM",
    emoji: "🎛️",
    description: "V-shaped club curve with crisp synths and deep sub",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.setEQ(FilterManager.EQList.Electronic);
      player.setData("activePreset", "Electronic / EDM");
    },
  },
  {
    id: "radio",
    label: "Vintage Radio",
    emoji: "📻",
    description: "Band-pass mid-focused retro AM radio sound",
    apply: async (player) => {
      await player.filterManager.resetFilters();
      await player.filterManager.setEQ(RADIO_EQ);
      player.setData("activePreset", "Vintage Radio");
    },
  },
];

export function getFilterPreset(id: string): FilterPresetDefinition | undefined {
  return FILTER_PRESETS.find((p) => p.id === id.toLowerCase());
}

export async function applyFilterPreset(player: Player, presetId: string): Promise<FilterPresetDefinition | null> {
  const preset = getFilterPreset(presetId);
  if (!preset) return null;
  await preset.apply(player);
  return preset;
}

export function getActiveFilterSummary(player: Player): string {
  const activePreset = player.getData<string | null>("activePreset");
  if (activePreset) return activePreset;

  const active: string[] = [];
  const f = player.filterManager.filters;
  if (f.nightcore) active.push("Nightcore");
  if (f.vaporwave) active.push("Vaporwave");
  if (f.custom) active.push("Custom Speed/Pitch");
  if (f.rotation) active.push("8D");
  if (f.karaoke) active.push("Karaoke");
  if (f.tremolo) active.push("Tremolo");
  if (f.vibrato) active.push("Vibrato");
  if (f.lowPass) active.push("LowPass");
  if (player.filterManager.equalizerBands.some((b) => Math.abs(b.gain) > 0.001)) {
    active.push("Custom EQ");
  }
  return active.length > 0 ? active.join(", ") : "None";
}
