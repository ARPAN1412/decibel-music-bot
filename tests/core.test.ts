import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../src/config/env.js";
import { DecibelDatabase } from "../src/database/db.js";
import {
  clearNodeRateLimit,
  computeNodeLoadScore,
  isNodeRateLimited,
  markNodeRateLimited,
  resolveTrackFreshOnNode,
  switchPlayerNodeSafe,
} from "../src/music/LavalinkManager.js";
import { classifyInput, normalizeQueryInput, UniversalResolver } from "../src/music/UniversalResolver.js";
import { StreamProxyServer } from "../src/music/StreamProxyServer.js";
import { getCachedDnsAddresses, installResilientDns, prewarmAndKeepAliveNetwork, stopNetworkKeepAlive } from "../src/utils/network.js";
import { HealthHttpServer } from "../src/utils/healthServer.js";
import {
  detectSourceBadge,
  formatDuration,
  formatUptime,
  parseTimeToMs,
  renderProgressBar,
} from "../src/utils/format.js";
import { voteSkipManager } from "../src/utils/permissions.js";

test("Strict E-drive isolation paths resolve inside E:\\Decibel Music Bot", () => {
  const rootNorm = PATHS.root.toLowerCase();
  assert.ok(rootNorm.startsWith("e:\\decibel music bot"), `Unexpected root: ${PATHS.root}`);
  assert.ok(PATHS.tmpDir.toLowerCase().startsWith(rootNorm));
  assert.ok(PATHS.dbFile.toLowerCase().startsWith(rootNorm));
  assert.ok(PATHS.logsDir.toLowerCase().startsWith(rootNorm));
  assert.ok(PATHS.cacheYtdlp.toLowerCase().startsWith(rootNorm));
  assert.equal(process.env.TEMP?.toLowerCase(), PATHS.tmpDir.toLowerCase());
});

test("UniversalResolver classifies all link tiers accurately", () => {
  assert.equal(classifyInput("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "youtube");
  assert.equal(classifyInput("https://youtu.be/dQw4w9WgXcQ?t=42"), "youtube");
  assert.equal(classifyInput("https://music.youtube.com/watch?v=abc12345678"), "youtube");
  assert.equal(classifyInput("https://www.youtube.com/shorts/abc12345678"), "youtube");

  assert.equal(classifyInput("https://soundcloud.com/artist/track-name"), "native_lavalink");
  assert.equal(classifyInput("https://artist.bandcamp.com/track/demo"), "native_lavalink");
  assert.equal(classifyInput("https://www.twitch.tv/monstercat"), "native_lavalink");
  assert.equal(classifyInput("https://vimeo.com/123456789"), "native_lavalink");

  assert.equal(classifyInput("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT"), "lavasrc_mirror");
  assert.equal(classifyInput("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"), "lavasrc_mirror");
  assert.equal(classifyInput("https://spoti.fi/3abcXYZ"), "lavasrc_mirror");
  assert.equal(classifyInput("spotify:track:0VjIjW4GlUZAMYd2vXMi3b"), "lavasrc_mirror");
  assert.equal(classifyInput("<https://youtu.be/dQw4w9WgXcQ>"), "youtube");
  assert.equal(normalizeQueryInput("<https://youtu.be/dQw4w9WgXcQ>"), "https://youtu.be/dQw4w9WgXcQ");
  assert.equal(
    normalizeQueryInput("spotify:track:0VjIjW4GlUZAMYd2vXMi3b"),
    "https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b"
  );
  assert.equal(classifyInput("https://music.apple.com/us/album/example/12345"), "lavasrc_mirror");
  assert.equal(classifyInput("https://www.deezer.com/track/3135556"), "lavasrc_mirror");
  assert.equal(classifyInput("https://tidal.com/browse/track/12345"), "lavasrc_mirror");

  assert.equal(classifyInput("https://ice1.somafm.com/groovesalad-256-mp3"), "direct_media");
  assert.equal(classifyInput("https://example.com/audio/song.mp3"), "direct_media");
  assert.equal(classifyInput("https://cdn.discordapp.com/attachments/1/2/song.ogg"), "direct_media");

  assert.equal(classifyInput("https://www.tiktok.com/@user/video/7300000000000000000"), "exotic_url");
  assert.equal(classifyInput("https://www.instagram.com/reel/Cxyz123/"), "exotic_url");
  assert.equal(classifyInput("https://x.com/user/status/1234567890"), "exotic_url");
  assert.equal(classifyInput("https://www.bilibili.com/video/BV1xx411c7mD"), "exotic_url");
  assert.equal(classifyInput("https://www.mixcloud.com/dj/mix/"), "exotic_url");

  assert.equal(classifyInput("daft punk get lucky"), "search");
});

test("Time formatting, parsing, progress bar, and source badges", () => {
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(65_000), "1:05");
  assert.equal(formatDuration(3_661_000), "1:01:01");
  assert.equal(formatDuration(999, true), "LIVE");

  assert.equal(parseTimeToMs("90"), 90_000);
  assert.equal(parseTimeToMs("1:30"), 90_000);
  assert.equal(parseTimeToMs("1:02:03"), 3_723_000);
  assert.equal(parseTimeToMs("2m15s"), 135_000);
  assert.equal(parseTimeToMs("invalid"), null);

  assert.ok(renderProgressBar(30_000, 120_000, false, 10).includes("🔘"));
  assert.ok(renderProgressBar(0, 0, true, 10).includes("LIVE"));
  assert.equal(formatUptime(90_061_000), "1d 1h 1m 1s");

  assert.equal(detectSourceBadge("youtube", "https://music.youtube.com/watch?v=1").name, "YouTube Music");
  assert.equal(detectSourceBadge("tiktok", "https://www.tiktok.com/@a/video/1").name, "TikTok");
});

test("SQLite DecibelDatabase handles settings, 24/7 permanent VC config, playlists, and history", () => {
  const testDbPath = path.join(PATHS.tmpDir, `decibel-unit-${Date.now()}.sqlite`);
  const db = new DecibelDatabase(testDbPath);

  try {
    // Guild settings
    const defaults = db.getGuildSettings("guild-1");
    assert.equal(defaults.prefix, "!");
    const updated = db.updateGuildSettings("guild-1", {
      prefix: "?",
      defaultVolume: 95,
      djRoleId: "role-99",
      dedupeQueue: true,
    });
    assert.equal(updated.prefix, "?");
    assert.equal(updated.defaultVolume, 95);
    assert.equal(updated.djRoleId, "role-99");
    assert.equal(updated.dedupeQueue, true);

    // 24/7 permanent voice config
    db.upsert247Config({
      guildId: "guild-1",
      enabled: true,
      voiceChannelId: "vc-123",
      textChannelId: "tc-456",
      idleMode: "radio",
      radioStation: "lofi",
      pauseWhenEmpty: false,
      lockChannel: true,
      autoRejoin: true,
      updatedBy: "user-1",
      updatedAt: Date.now(),
    });
    const enabled247 = db.getAllEnabled247Configs();
    assert.equal(enabled247.length, 1);
    assert.equal(enabled247[0].voiceChannelId, "vc-123");
    assert.equal(enabled247[0].idleMode, "radio");
    assert.equal(enabled247[0].lockChannel, true);

    db.disable247("guild-1", "user-1");
    assert.equal(db.getAllEnabled247Configs().length, 0);
    assert.equal(db.get247Config("guild-1")?.enabled, false);

    // Request channel
    db.setRequestChannel("guild-1", "tc-req", "msg-req");
    assert.equal(db.getRequestChannel("guild-1")?.messageId, "msg-req");
    db.deleteRequestChannel("guild-1");
    assert.equal(db.getRequestChannel("guild-1"), null);

    // Playlists CRUD
    const pl = db.createPlaylist("user-1", "Chill Mix", "guild-1");
    db.addPlaylistTracks(pl.id, [
      { title: "Track A", author: "Artist A", uri: "https://youtu.be/a", durationMs: 180_000, artworkUrl: null, sourceName: "youtube" },
      { title: "Track B", author: "Artist B", uri: "https://youtu.be/b", durationMs: 210_000, artworkUrl: null, sourceName: "youtube" },
    ]);
    assert.equal(db.getPlaylistTracks(pl.id).length, 2);
    const removed = db.removePlaylistTrackByIndex(pl.id, 1);
    assert.equal(removed?.title, "Track A");
    const afterRemove = db.getPlaylistTracks(pl.id);
    assert.equal(afterRemove.length, 1);
    assert.equal(afterRemove[0].position, 1);
    assert.equal(afterRemove[0].title, "Track B");
    db.renamePlaylist(pl.id, "Night Mix");
    assert.equal(db.getPlaylistByName("user-1", "night mix")?.name, "Night Mix");
    db.deletePlaylist(pl.id);
    assert.equal(db.listUserPlaylists("user-1").length, 0);

    // History
    db.recordHistory({
      guildId: "guild-1",
      title: "Played Song",
      author: "Band",
      uri: "https://youtu.be/z",
      durationMs: 200_000,
      sourceName: "youtube",
      requestedBy: "Alice",
    });
    assert.equal(db.getHistory("guild-1", 5)[0].title, "Played Song");
  } finally {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      if (fs.existsSync(`${testDbPath}${suffix}`)) {
        fs.unlinkSync(`${testDbPath}${suffix}`);
      }
    }
  }
});

test("VoteSkipManager tracks unique voters and clears on pass", () => {
  voteSkipManager.clear("g-vote");
  const v1 = voteSkipManager.registerVote("g-vote", "track-1", "u1", 4, 0.5);
  assert.equal(v1.required, 2);
  assert.equal(v1.count, 1);
  assert.equal(v1.passed, false);

  const dup = voteSkipManager.registerVote("g-vote", "track-1", "u1", 4, 0.5);
  assert.equal(dup.alreadyVoted, true);
  assert.equal(dup.count, 1);

  const v2 = voteSkipManager.registerVote("g-vote", "track-1", "u2", 4, 0.5);
  assert.equal(v2.passed, true);
  assert.equal(v2.count, 2);
});

test("StreamProxyServer starts, serves health/HEAD probes, and stops cleanly", async () => {
  const proxy = new StreamProxyServer();
  await proxy.start(0);
  try {
    const healthRes = await fetch(`${proxy.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const body = (await healthRes.json()) as { ok: boolean };
    assert.equal(body.ok, true);

    const streamUrl = proxy.register({
      originalUrl: "https://example.com/video",
      title: "Test Media",
      author: "Tester",
      durationMs: 10_000,
      artworkUrl: null,
      sourceName: "test",
      isLive: false,
    });
    const headRes = await fetch(streamUrl, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-type"), "audio/mpeg");

    const missingRes = await fetch(`${proxy.baseUrl}/stream/deadbeefdeadbeef.mp3`, { method: "HEAD" });
    assert.equal(missingRes.status, 410);
  } finally {
    await proxy.stop();
  }
});

test("Rate-limited (HTTP 429) Lavalink nodes are immediately cooled down and failed over across nodes", async () => {
  clearNodeRateLimit("node-429");
  clearNodeRateLimit("node-ok");

  const fakeTrack = {
    encoded: "FAKE_ENCODED_TRACK",
    info: { title: "Blinding Lights", author: "The Weeknd", duration: 200_000, isStream: false, sourceName: "youtube" },
  };

  const nodeNoSession: any = {
    id: "node-no-session",
    connected: true,
    sessionId: null,
    info: { sourceManagers: ["youtube"] },
    stats: { cpu: { systemLoad: 0.01, lavalinkLoad: 0.01 }, playingPlayers: 0, players: 0 },
    async search() {
      throw new Error("Should never pick a node without sessionId");
    },
  };

  const node429: any = {
    id: "node-429",
    connected: true,
    sessionId: "sess-429",
    info: { sourceManagers: ["youtube", "spotify", "soundcloud", "deezer"] },
    stats: { cpu: { systemLoad: 0.1, lavalinkLoad: 0.05 }, playingPlayers: 5, players: 20 },
    async search() {
      // Simulates lavalink-client behavior on HTTP 429: loadType is undefined, tracks is []
      return { loadType: undefined, exception: null, tracks: [] };
    },
  };

  const nodeOk: any = {
    id: "node-ok",
    connected: true,
    sessionId: "sess-ok",
    info: { sourceManagers: ["youtube", "spotify", "soundcloud", "deezer"] },
    stats: { cpu: { systemLoad: 0.25, lavalinkLoad: 0.18 }, playingPlayers: 15, players: 120 },
    async search() {
      return { loadType: "search", exception: null, tracks: [fakeTrack] };
    },
  };

  const fakePlayer: any = {
    node: node429,
    LavalinkManager: {
      nodeManager: {
        nodes: new Map([
          ["node-no-session", nodeNoSession],
          ["node-429", node429],
          ["node-ok", nodeOk],
        ]),
      },
    },
  };

  const resolver = new UniversalResolver(new StreamProxyServer());
  const res = await resolver.resolve(fakePlayer, "blinding lights", { id: "1", username: "tester" });

  assert.equal(res.tracks.length, 1);
  assert.equal(res.tracks[0].info.title, "Blinding Lights");
  assert.equal(res.resolvedNodeId, "node-ok");
  assert.equal(isNodeRateLimited("node-429"), true);
  assert.equal(isNodeRateLimited("node-ok"), false);
  assert.ok(computeNodeLoadScore(node429, 0) > computeNodeLoadScore(nodeOk, 1));

  // Verify manual mark/clear works
  markNodeRateLimited("node-ok", 60_000);
  assert.equal(isNodeRateLimited("node-ok"), true);
  clearNodeRateLimit("node-429");
  clearNodeRateLimit("node-ok");
});

test("Resilient DNS cache resolves and caches discord.com with IPv4 addresses", async () => {
  installResilientDns();
  try {
    await prewarmAndKeepAliveNetwork(["lavalink-free.cratehost.in"]);
    const discordAddrs = getCachedDnsAddresses("discord.com");
    assert.ok(discordAddrs && discordAddrs.length > 0, "discord.com should be cached");
    assert.equal(discordAddrs[0].family, 4);
  } finally {
    stopNetworkKeepAlive();
  }
});

test("HealthHttpServer responds 200 OK on /health and HEAD / without exposing secrets", async () => {
  const srv = new HealthHttpServer();
  const port = await srv.start(() => null, 0);
  assert.ok(port > 0);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string; service: string; discordReady: boolean };
    assert.equal(body.status, "ok");
    assert.equal(body.service, "decibel-music-bot");
    assert.equal(body.discordReady, false);

    const head = await fetch(`http://127.0.0.1:${port}/`, { method: "HEAD" });
    assert.equal(head.status, 200);
  } finally {
    await srv.stop();
  }
});

test("Primary Cratehost stays preferred over Marian (lavalinkLoad=0) and switchPlayerNodeSafe never hangs on stalled nodes", async () => {
  const cratehost: any = {
    id: "cloud-cratehost",
    connected: true,
    sessionId: "sess-c",
    info: { sourceManagers: ["youtube", "spotify"] },
    stats: { cpu: { systemLoad: 0.27, lavalinkLoad: 0.24 }, playingPlayers: 18, players: 200 },
    async updatePlayer() {
      return { ok: true };
    },
  };
  const marian: any = {
    id: "cloud-serenetia",
    connected: true,
    sessionId: "sess-s",
    info: { sourceManagers: ["youtube", "spotify"] },
    stats: { cpu: { systemLoad: 0.11, lavalinkLoad: 0 }, playingPlayers: 47, players: 600 },
    // Simulate hung/503 old node whose destroyPlayer never resolves
    destroyPlayer() {
      return new Promise(() => {});
    },
  };

  assert.ok(
    computeNodeLoadScore(cratehost, 0) < computeNodeLoadScore(marian, 1),
    "Cratehost (index 0) must outrank Marian (index 1, lavalinkLoad=0)"
  );

  let voiceSynced = false;
  cratehost.updatePlayer = async () => {
    voiceSynced = true;
    return { ok: true };
  };

  const fakePlayer: any = {
    guildId: "g-test",
    node: marian,
    voice: { token: "t", endpoint: "ep", sessionId: "vs", channelId: "vc" },
    async connect() {},
  };

  const t0 = Date.now();
  const ok = await switchPlayerNodeSafe(fakePlayer, cratehost);
  const elapsed = Date.now() - t0;

  assert.equal(ok, true);
  assert.equal(fakePlayer.node.id, "cloud-cratehost");
  assert.equal(voiceSynced, true);
  assert.ok(elapsed < 4000, `switchPlayerNodeSafe should cap hung DELETE at ~1.5s, took ${elapsed}ms`);
});

test("resolveTrackFreshOnNode skips failed 0s track IDs and picks an alternate working stream instead of looping", async () => {
  const brokenTrack: any = {
    encoded: "BROKEN_BLOB",
    info: {
      identifier: "8BiLurrzFRw",
      uri: "https://www.youtube.com/watch?v=8BiLurrzFRw",
      title: "Night Changes",
      author: "One Direction",
      sourceName: "youtube",
    },
  };
  const workingTrack: any = {
    encoded: "WORKING_BLOB",
    info: {
      identifier: "syFZfO_wfMQ",
      uri: "https://www.youtube.com/watch?v=syFZfO_wfMQ",
      title: "One Direction - Night Changes",
      author: "One Direction",
      sourceName: "youtube",
    },
  };

  const searchedSources: string[] = [];
  const fakeNode: any = {
    id: "cloud-cratehost",
    connected: true,
    sessionId: "sess-c",
    info: { sourceManagers: ["youtube", "spotify"] },
    async search(q: { query: string; source?: string }) {
      searchedSources.push(q.source || "url");
      return { loadType: "search", tracks: [brokenTrack, workingTrack] };
    },
  };

  const fresh = await resolveTrackFreshOnNode(
    fakeNode,
    brokenTrack,
    { id: "1", username: "tester" },
    { excludeIds: new Set(["8BiLurrzFRw", brokenTrack.info.uri]), skipDirectUrl: true, preferAltYoutube: true }
  );

  assert.ok(fresh, "Should find an alternate working track");
  assert.equal(fresh.info.identifier, "syFZfO_wfMQ");
  assert.equal(searchedSources[0], "ytsearch");
});

test("buildQueueView produces 5 strictly unique button custom_ids even on single-page queues", async () => {
  const { ControllerManager } = await import("../src/music/ControllerManager.js");
  const fakeClient: any = { db: { get247Config: () => null } };
  const ctrl = new ControllerManager(fakeClient);
  const fakePlayer: any = {
    position: 10_000,
    repeatMode: "off",
    queue: {
      current: { info: { title: "Now", author: "A", duration: 180_000, isStream: false, uri: "https://youtu.be/1" } },
      tracks: [
        { info: { title: "Next", author: "B", duration: 200_000, isStream: false, uri: "https://youtu.be/2" } },
      ],
      utils: { totalDuration: () => 200_000 },
    },
  };
  const view = ctrl.buildQueueView(fakePlayer, 1);
  const ids = view.components[0].components.map((b) => (b.toJSON() as { custom_id?: string }).custom_id);
  assert.equal(ids.length, 5);
  assert.equal(new Set(ids).size, 5, `Duplicate custom_ids detected: ${ids.join(", ")}`);
});
