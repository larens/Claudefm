import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_EXPLORE_RATIO,
  buildRadioBatch,
  buildSlotPlan,
} from "./radio-batch.js";

const track = (name, artist) => ({ name, artist });

const CANDIDATES = [
  track("A1", "Alpha"),
  track("B1", "Bravo"),
  track("C1", "Charlie"),
  track("D1", "Delta"),
  track("E1", "Echo"),
  track("F1", "Foxtrot"),
  track("G1", "Golf"),
  track("H1", "Hotel"),
];

const PROFILE = {
  version: 2,
  artists: {
    alpha: 0.9,
    bravo: 0.7,
    charlie: 0.5,
    delta: 0.35,
    echo: 0.15,
    foxtrot: 0,
    golf: 0,
    hotel: 0.05,
  },
  genres: {},
  tempo: { slow: 0, medium: 0, fast: 0 },
  energy: 0.5,
  familiarity: 0.5,
  discovery: 0.5,
  scene: "night",
  updatedAt: 0,
  sourceCounts: {},
};

const roleCounts = (play) => {
  const counts = { familiar: 0, similar: 0, exploration: 0, closer: 0 };
  for (const item of play) counts[item.role] = (counts[item.role] || 0) + 1;
  return counts;
};

test("normal 5-track batch assigns one familiar, two similar, one exploration, one closer", () => {
  const result = buildRadioBatch({
    candidates: CANDIDATES,
    profile: PROFILE,
    queue: [],
    recentTracks: [],
    exploreRatio: DEFAULT_EXPLORE_RATIO,
  });

  assert.equal(result.play.length, 5);
  assert.deepEqual(
    result.play.map((item) => item.role),
    ["familiar", "similar", "exploration", "similar", "closer"]
  );
  const summary = result.batchSummary;
  assert.equal(summary.familiar, 1);
  assert.equal(summary.similar, 2);
  assert.equal(summary.exploration, 1);
  assert.equal(result.play.at(-1).role, "closer");
  assert.equal(typeof summary.explanation, "string");
  assert.ok(summary.explanation.length > 0);
  assert.equal(typeof result.segue, "string");
  assert.ok(result.segue.length > 0);
});

test("skip-heavy batch gets 4 familiar and 1 exploration", () => {
  const result = buildRadioBatch({
    candidates: CANDIDATES,
    profile: PROFILE,
    queue: [],
    recentTracks: [],
    exploreRatio: 0,
  });

  const counts = roleCounts(result.play);
  assert.equal(result.play.length, 5);
  assert.equal(counts.familiar, 4);
  assert.equal(counts.exploration, 1);
  assert.equal(counts.similar, 0);
  assert.equal(counts.closer, 0);
});

test("completion-heavy batch gets 2 familiar and 3 exploration", () => {
  const result = buildRadioBatch({
    candidates: CANDIDATES,
    profile: PROFILE,
    queue: [],
    recentTracks: [],
    exploreRatio: 0.5,
  });

  const counts = roleCounts(result.play);
  assert.equal(result.play.length, 5);
  assert.equal(counts.familiar, 2);
  assert.equal(counts.exploration, 3);
  assert.equal(counts.similar, 0);
  assert.equal(counts.closer, 0);
});

test("explicit change of exploration ratio is deterministic", () => {
  const normal = buildRadioBatch({
    candidates: CANDIDATES,
    profile: PROFILE,
    queue: [],
    recentTracks: [],
    exploreRatio: 0.3,
  });
  const normalAgain = buildRadioBatch({
    candidates: CANDIDATES,
    profile: PROFILE,
    queue: [],
    recentTracks: [],
    exploreRatio: 0.3,
  });
  const heavier = buildRadioBatch({
    candidates: CANDIDATES,
    profile: PROFILE,
    queue: [],
    recentTracks: [],
    exploreRatio: 0.5,
  });

  assert.deepEqual(
    normal.play.map((item) => `${item.name}|${item.artist}|${item.role}`),
    normalAgain.play.map((item) => `${item.name}|${item.artist}|${item.role}`)
  );
  assert.equal(normal.batchSummary.exploration, 1);
  assert.equal(heavier.batchSummary.exploration, 3);
});

test("explicit discover scene raises exploration and never includes rejected artists", () => {
  const result = buildRadioBatch({
    candidates: CANDIDATES,
    profile: { ...PROFILE, scene: "discover" },
    queue: [],
    recentTracks: [],
    exploreRatio: DEFAULT_EXPLORE_RATIO,
    rejectedArtists: ["Bravo"],
  });

  const counts = roleCounts(result.play);
  assert.equal(counts.exploration, 3);
  assert.ok(counts.exploration > 1, "discover raises exploration above the normal single slot");
  assert.ok(
    result.play.every((item) => item.artist.toLowerCase() !== "bravo"),
    "rejected artist must never enter a role"
  );
});

test("hard-rejected artists never enter any role", () => {
  const result = buildRadioBatch({
    candidates: CANDIDATES,
    profile: PROFILE,
    queue: [],
    recentTracks: [],
    exploreRatio: DEFAULT_EXPLORE_RATIO,
    rejectedArtists: ["Alpha", "Delta", "Echo"],
  });

  assert.equal(result.play.length, 5);
  const artists = new Set(result.play.map((item) => item.artist.toLowerCase()));
  assert.ok(!artists.has("alpha"));
  assert.ok(!artists.has("delta"));
  assert.ok(!artists.has("echo"));
});

test("never repeats queue or recent-20 tracks unless explicitly liked", () => {
  const blocked = buildRadioBatch({
    candidates: CANDIDATES,
    profile: PROFILE,
    queue: [track("A1", "Alpha")],
    recentTracks: [track("B1", "Bravo")],
    exploreRatio: DEFAULT_EXPLORE_RATIO,
  });

  const names = new Set(blocked.play.map((item) => item.name));
  assert.ok(!names.has("A1"), "queued track must not repeat");
  assert.ok(!names.has("B1"), "recent track must not repeat");

  const liked = buildRadioBatch({
    candidates: CANDIDATES,
    profile: PROFILE,
    queue: [track("A1", "Alpha")],
    recentTracks: [track("B1", "Bravo")],
    exploreRatio: DEFAULT_EXPLORE_RATIO,
    likedTracks: [track("A1", "Alpha")],
  });

  assert.ok(
    liked.play.some((item) => item.name === "A1"),
    "explicitly liked track may repeat despite being queued"
  );
  assert.ok(!liked.play.some((item) => item.name === "B1"));
});

test("preserves candidate fields and tolerates nested track shape", () => {
  const nested = {
    provider: "netease",
    track: { name: "A1", artist: "Alpha" },
    streamUrl: "http://example.test/a.mp3",
    ncmId: 1,
    similarity: 0.99,
  };
  const result = buildRadioBatch({
    candidates: [nested],
    profile: PROFILE,
    queue: [],
    recentTracks: [],
    exploreRatio: DEFAULT_EXPLORE_RATIO,
  });

  assert.equal(result.play.length, 1);
  assert.equal(result.play[0].provider, "netease");
  assert.equal(result.play[0].track.name, "A1");
  assert.equal(result.play[0].track.artist, "Alpha");
  assert.equal(result.play[0].role, "familiar");
  assert.equal(result.play[0].streamUrl, "http://example.test/a.mp3");
  assert.equal(result.play[0].ncmId, 1);
  assert.equal(result.play[0].similarity, 0.99);
});

test("empty candidate pool returns an empty batch without crashing", () => {
  const result = buildRadioBatch({
    candidates: [],
    profile: PROFILE,
    queue: [],
    recentTracks: [],
    exploreRatio: DEFAULT_EXPLORE_RATIO,
  });

  assert.deepEqual(result.play, []);
  assert.equal(result.batchSummary.familiar, 0);
  assert.equal(result.batchSummary.similar, 0);
  assert.equal(result.batchSummary.exploration, 0);
});

test("accepts the documented musicProfileV2 input key", () => {
  const result = buildRadioBatch({
    candidates: CANDIDATES,
    musicProfileV2: PROFILE,
    queue: [],
    recentTracks: [],
    exploreRatio: DEFAULT_EXPLORE_RATIO,
  });

  assert.equal(result.play.length, 5);
  assert.deepEqual(
    result.play.map((item) => item.role),
    ["familiar", "similar", "exploration", "similar", "closer"]
  );
});

test("slot plan supports 3-5 tracks and keeps the normal closer last", () => {
  assert.deepEqual(
    buildSlotPlan({ exploreRatio: 0.3, scene: "night", size: 5 }),
    ["familiar", "similar", "exploration", "similar", "closer"]
  );
  assert.deepEqual(
    buildSlotPlan({ exploreRatio: 0.3, scene: "night", size: 4 }),
    ["familiar", "similar", "exploration", "closer"]
  );
  assert.deepEqual(
    buildSlotPlan({ exploreRatio: 0.3, scene: "night", size: 3 }),
    ["familiar", "exploration", "closer"]
  );
});
