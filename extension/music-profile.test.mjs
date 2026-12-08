import assert from "node:assert/strict";
import test from "node:test";

import {
  buildMusicProfile,
  parseListExposure,
  parseMemoryPreferences,
  SIGNAL_WEIGHTS,
} from "./music-profile.js";

function approx(actual, expected, epsilon = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `expected ${actual} to be within ${epsilon} of ${expected}`
  );
}

test("builds bounded artist affinity from explicit and implicit signals", () => {
  const profile = buildMusicProfile({
    votes: { "song|artist": 1 },
    feedback: {
      completedTracks: [{ name: "song", artist: "artist" }],
      skippedTracks: [{ name: "other", artist: "artist" }],
    },
    scene: "night",
  });
  assert.equal(profile.version, 2);
  assert.ok(profile.artists.artist >= 0 && profile.artists.artist <= 1);
  assert.equal(profile.scene, "night");
});

test("exposes the exact signal weight table", () => {
  assert.deepEqual(SIGNAL_WEIGHTS, {
    explicitLike: 3,
    completion: 2,
    noImmediateSkip: 1,
    explicitDislike: -3,
    skipWithin10Seconds: -2,
    repeatPlay: 2,
    recommendedNeverPlayed: -1,
  });
});

test("orders positive artist signals by strength", () => {
  const liked = buildMusicProfile({
    votes: { "a|Like": 1 },
  }).artists.like;
  const completed = buildMusicProfile({
    feedback: { completedTracks: [{ name: "a", artist: "Done" }] },
  }).artists.done;
  const listened = buildMusicProfile({
    feedback: {
      skippedTracks: [{ name: "a", artist: "Kept", listenedMs: 30000 }],
    },
  }).artists.kept;

  approx(liked, 1);
  approx(completed, 5 / 6);
  approx(listened, 4 / 6);
  assert.ok(liked > completed && completed > listened);
});

test("orders negative artist signals below neutral", () => {
  const disliked = buildMusicProfile({
    votes: { "a|Nope": -1 },
  }).artists.nope;
  const earlySkip = buildMusicProfile({
    feedback: {
      skippedTracks: [{ name: "a", artist: "Early", listenedMs: 3000 }],
    },
  }).artists.early;

  approx(disliked, 0);
  approx(earlySkip, 1 / 6);
  assert.ok(earlySkip > disliked);
});

test("clamps artist scores to 0-1 under many opposing signals", () => {
  const votes = {};
  for (let i = 0; i < 20; i++) votes[`song${i}|Heavy`] = 1;
  const profile = buildMusicProfile({
    votes,
    feedback: {
      completedTracks: Array.from({ length: 20 }, (_, i) => ({
        name: `song${i}`,
        artist: "Heavy",
      })),
    },
  });
  assert.equal(profile.artists.heavy, 1);

  const disliked = buildMusicProfile({
    votes: { "a|Hated": -1, "b|Hated": -1, "c|Hated": -1 },
  });
  assert.equal(disliked.artists.hated, 0);
});

test("merges the previous profile with exponential moving average decay 0.92", () => {
  const previous = {
    version: 2,
    artists: { merged: 0.9 },
    genres: {},
    tempo: { slow: 0, medium: 0, fast: 0 },
  };
  const profile = buildMusicProfile({
    votes: { "a|Merged": 1 },
    previous,
  });
  const fresh = 1;
  approx(profile.artists.merged, 0.92 * 0.9 + 0.08 * fresh);
});

test("keeps previous-only artists when no fresh signal arrives", () => {
  const profile = buildMusicProfile({
    votes: { "a|Fresh": 1 },
    previous: {
      version: 2,
      artists: { retained: 0.7 },
      genres: {},
      tempo: { slow: 0, medium: 0, fast: 0 },
    },
  });
  assert.equal(profile.artists.retained, 0.7);
  assert.equal(profile.artists.fresh, 1);
});

test("parses only explicit genre labels and never invents genres from prose", () => {
  const memoryContent = [
    "### 风格流派",
    "- 偏好：民谣、爵士",
    "- 排斥：电子",
    "- 备注：最近喜欢在雨天听安静的吉他",
    "",
    "我喜欢周杰伦",
  ].join("\n");
  const profile = buildMusicProfile({ memoryContent });

  assert.equal(profile.genres["民谣"], 1);
  assert.equal(profile.genres["爵士"], 1);
  assert.equal(profile.genres["电子"], 0);
  assert.equal(profile.genres["吉他"], undefined);
  assert.equal(profile.genres["周杰伦"], undefined);
});

test("parses explicit artist and tempo labels from memory", () => {
  const memoryContent = [
    "### 歌手&语种",
    "- 常驻喜欢歌手：张三",
    "- 排斥歌手/语种：李四",
    "### 节奏&曲风特质",
    "- 节奏偏好：慢节奏、快节奏",
  ].join("\n");
  const profile = buildMusicProfile({ memoryContent });

  assert.equal(profile.artists["张三"], 1);
  assert.equal(profile.artists["李四"], 0);
  approx(profile.tempo.slow, 1);
  approx(profile.tempo.fast, 1);
  approx(profile.tempo.medium, 0);
  assert.ok(profile.energy >= 0 && profile.energy <= 1);
});

test("parseMemoryPreferences returns the structured label buckets", () => {
  const parsed = parseMemoryPreferences(
    [
      "- 偏好：摇滚",
      "- 排斥：电音",
      "- 常驻喜欢歌手：张三",
      "- 节奏偏好：中速",
    ].join("\n")
  );
  assert.deepEqual(parsed.likedGenres, ["摇滚"]);
  assert.deepEqual(parsed.dislikedGenres, ["电音"]);
  assert.deepEqual(parsed.likedArtists, ["张三"]);
  assert.deepEqual(parsed.likedTempo, ["中速"]);
});

test("counts list exposure and caps recent exposure at 20 tracks", () => {
  const lines = [];
  for (let i = 0; i < 25; i++) lines.push(`- Song ${i} - Artist ${i}`);
  const exposure = parseListExposure(lines.join("\n"));
  assert.equal(exposure.recentTracks.length, 20);
  assert.equal(exposure.recentTracks[0].name, "Song 0");
  assert.equal(exposure.recentTracks[19].name, "Song 19");
  assert.equal(exposure.recommendationCounts["song24|artist24"], 1);
});

test("applies repeat play and recommended-never-played signals from exposure", () => {
  const listContent = [
    "- Again - Repeated",
    "- Again - Repeated",
    "- Ghost - Ignored",
    "- Ghost - Ignored",
    "- Ghost - Ignored",
  ].join("\n");

  const repeatProfile = buildMusicProfile({
    listContent,
    feedback: {
      recentTracks: [{ name: "Again", artist: "Repeated" }],
    },
  });
  approx(repeatProfile.artists.repeated, 5 / 6);

  const ignoredProfile = buildMusicProfile({ listContent });
  approx(ignoredProfile.artists.ignored, 1 / 3);
  approx(ignoredProfile.artists.repeated, 1 / 3);
});

test("falls back to a neutral scene and records source counts", () => {
  const profile = buildMusicProfile({
    votes: { "a|A": 1, "b|B": -1 },
    feedback: {
      completedTracks: [{ name: "c", artist: "C" }],
      skippedTracks: [{ name: "d", artist: "D", listenedMs: 2000 }],
    },
    scene: "unknown-scene",
    profileSummary: "user likes jazz",
    now: 12345,
  });
  assert.equal(profile.scene, "relax");
  assert.equal(profile.updatedAt, 12345);
  assert.equal(profile.sourceCounts.explicitLike, 1);
  assert.equal(profile.sourceCounts.explicitDislike, 1);
  assert.equal(profile.sourceCounts.completion, 1);
  assert.equal(profile.sourceCounts.skipWithin10Seconds, 1);
  assert.equal(profile.sourceCounts.profileSummaryPresent, 1);
  assert.ok(profile.familiarity >= 0 && profile.familiarity <= 1);
  assert.ok(profile.discovery >= 0 && profile.discovery <= 1);
});
