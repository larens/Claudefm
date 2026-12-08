import assert from "node:assert/strict";
import test from "node:test";

import {
  applyRecommendationFilter,
  buildArtistAffinity,
  buildFeedbackSummary,
  buildProfileConstraints,
  buildRadioPolicy,
  buildRecommendationFeedback,
  effectiveMusicMode,
  recordPlaybackFeedback,
} from "./recommendation-feedback.js";

test("keeps generative non-default during the recovery window", () => {
  assert.equal(
    effectiveMusicMode({
      configuredMode: "generative",
      lastGenerativeFailureAt: Date.now() - 1000,
    }),
    "netease"
  );
  assert.equal(
    effectiveMusicMode({ configuredMode: "generative" }),
    "generative"
  );
  assert.equal(
    effectiveMusicMode({
      configuredMode: "generative",
      lastGenerativeFailureAt: Date.now() - 25 * 60 * 60 * 1000,
    }),
    "generative"
  );
  assert.equal(
    effectiveMusicMode({ configuredMode: "netease" }),
    "netease"
  );
});

test("records completed and skipped playback feedback", () => {
  const completed = recordPlaybackFeedback(
    { completed: [], skipped: [], recent: [] },
    { type: "completed", track: { name: "Song A", artist: "Artist A" }, at: 1000 }
  );
  assert.deepEqual(completed.completed[0], {
    name: "Song A",
    artist: "Artist A",
    at: 1000,
  });

  const skipped = recordPlaybackFeedback(completed, {
    type: "skipped",
    track: { name: "Song B", artist: "Artist B" },
    at: 2000,
    listenedMs: 3200,
  });
  assert.deepEqual(skipped.skipped[0], {
    name: "Song B",
    artist: "Artist B",
    at: 2000,
    listenedMs: 3200,
  });
});

test("builds recommendation feedback from votes and playback events", () => {
  const state = recordPlaybackFeedback(
    { completed: [], skipped: [], recent: [] },
    {
      type: "completed",
      track: { name: "Liked Song", artist: "Liked Artist" },
      at: 1000,
    }
  );
  const feedback = buildRecommendationFeedback(state, {
    "liked song|liked artist": 1,
    "skipped song|skipped artist": -1,
  });

  assert.deepEqual(feedback.likedTracks, [
    { name: "liked song", artist: "liked artist" },
  ]);
  assert.deepEqual(feedback.dislikedTracks, [
    { name: "skipped song", artist: "skipped artist" },
  ]);
  assert.deepEqual(feedback.recentCompletedTracks, [
    { name: "Liked Song", artist: "Liked Artist" },
  ]);
  assert.deepEqual(feedback.recentSkippedTracks, []);
});

test("filters votes, recent duplicates, queue duplicates and invalid tracks", () => {
  const tracks = [
    { name: "Keep", artist: "Artist" },
    { name: "Disliked", artist: "Artist" },
    { name: "Recent", artist: "Another Artist" },
    { name: "Queued", artist: "Queued Artist" },
    { name: "", artist: "Missing Name" },
  ];
  const filtered = applyRecommendationFilter(tracks, {
    votes: { "disliked|artist": -1 },
    recentTracks: [{ name: "Recent", artist: "Another Artist" }],
    queuedTracks: [{ name: "Queued", artist: "Queued Artist" }],
  });

  assert.deepEqual(filtered, [{ name: "Keep", artist: "Artist" }]);
});

test("builds a concise human-readable feedback summary", () => {
  const summary = buildFeedbackSummary({
    recentCompletedTracks: [
      { name: "Song A", artist: "Artist A" },
      { name: "Song B", artist: "Artist B" },
    ],
    recentSkippedTracks: [{ name: "Song C", artist: "Artist C" }],
  });

  assert.match(summary, /Song A - Artist A/);
  assert.match(summary, /Song C - Artist C/);
});

test("blocks artists skipped repeatedly but keeps a one-off skip eligible", () => {
  const filtered = applyRecommendationFilter(
    [
      { name: "New A", artist: "Often Skipped" },
      { name: "New B", artist: "Skipped Once" },
      { name: "New C", artist: "Fresh Artist" },
    ],
    {
      skippedTracks: [
        { name: "Old 1", artist: "Often Skipped" },
        { name: "Old 2", artist: "Often Skipped" },
        { name: "Old 3", artist: "Skipped Once" },
      ],
    }
  );

  assert.deepEqual(
    filtered.map((track) => track.name),
    ["New B", "New C"]
  );
});

test("builds positive and negative artist affinity from playback signals", () => {
  const affinity = buildArtistAffinity({
    likedTracks: [{ name: "A", artist: "Fav" }],
    completedTracks: [{ name: "B", artist: "Fav" }],
    skippedTracks: [
      { name: "C", artist: "Meh" },
      { name: "D", artist: "Meh" },
    ],
  });

  assert.equal(affinity.score({ artist: "Fav" }), 3);
  assert.equal(affinity.score({ artist: "Meh" }), -2);
  assert.equal(affinity.familiarArtists.has("fav"), true);
  assert.equal(affinity.rejectedArtists.has("meh"), true);
});

test("keeps liked tracks eligible after recent play but still blocks queue duplicates", () => {
  const liked = { name: "Liked Song", artist: "Liked Artist" };
  const options = {
    likedTracks: [liked],
    recentTracks: [liked],
  };

  assert.deepEqual(applyRecommendationFilter([liked], options), [liked]);
  assert.deepEqual(
    applyRecommendationFilter([liked], { ...options, queuedTracks: [liked] }),
    []
  );
});

test("interleaves exploration tracks after familiar artists", () => {
  const filtered = applyRecommendationFilter(
    [
      { name: "F1", artist: "Fav" },
      { name: "F2", artist: "Fav" },
      { name: "F3", artist: "Fav" },
      { name: "F4", artist: "Fav" },
      { name: "E1", artist: "New One" },
      { name: "E2", artist: "New Two" },
    ],
    {
      completedTracks: [{ name: "Old", artist: "Fav" }],
      exploreRatio: 0.3,
    }
  );

  assert.deepEqual(
    filtered.map((track) => track.name),
    ["F1", "E1", "F2", "F3", "E2", "F4"]
  );
});

test("preserves original order when no preference signals exist", () => {
  const tracks = [
    { name: "One", artist: "A" },
    { name: "Two", artist: "B" },
    { name: "Three", artist: "C" },
  ];

  assert.deepEqual(applyRecommendationFilter(tracks), tracks);
});

test("builds bounded hard and soft constraints from musicProfileV2", () => {
  const constraints = buildProfileConstraints({
    version: 2,
    artists: { fav: 1.5, meh: 0.2 },
    genres: { chill: 1 },
    tempo: { slow: 0.2, medium: 0.5, fast: 2 },
    energy: 3,
    familiarity: -1,
    discovery: 0.4,
    scene: "night",
  });

  assert.equal(constraints.soft.artistScore({ artist: "Fav" }), 1);
  assert.equal(constraints.soft.artistScore({ artist: "Meh" }), 0.2);
  assert.equal(constraints.soft.artistScore({ artist: "Unknown" }), 0);
  assert.equal(constraints.soft.artists.fav, 1);
  assert.equal(constraints.soft.genres.chill, 1);
  assert.equal(constraints.soft.tempo.fast, 1);
  assert.equal(constraints.soft.energy, 1);
  assert.equal(constraints.soft.familiarity, 0);
  assert.equal(constraints.soft.discovery, 0.4);
  assert.equal(constraints.soft.scene, "night");
  assert.equal(constraints.hard.rejectedArtistKeys.size, 0);
});

test("musicProfileV2 cannot bypass a disliked vote", () => {
  const profile = { version: 2, artists: { "hated artist": 1 } };
  const result = applyRecommendationFilter(
    [{ name: "Song", artist: "Hated Artist" }],
    {
      votes: { "song|hatedartist": -1 },
      musicProfileV2: profile,
    }
  );

  assert.deepEqual(result, []);
});

test("musicProfileV2 cannot bypass repeated artist skips", () => {
  const profile = { version: 2, artists: { "often skipped": 1 } };
  const result = applyRecommendationFilter(
    [{ name: "New", artist: "Often Skipped" }],
    {
      skippedTracks: [
        { name: "Old 1", artist: "Often Skipped" },
        { name: "Old 2", artist: "Often Skipped" },
      ],
      musicProfileV2: profile,
    }
  );

  assert.deepEqual(result, []);
});

test("a single skip only reduces ranking, never blocks", () => {
  const ranked = applyRecommendationFilter(
    [
      { name: "Fresh", artist: "Fresh Artist" },
      { name: "OneSkip", artist: "Skipped Once" },
      { name: "Fav", artist: "Fav" },
      { name: "Fav2", artist: "Fav" },
    ],
    {
      skippedTracks: [{ name: "Old", artist: "Skipped Once" }],
      completedTracks: [{ name: "Old2", artist: "Fav" }],
      exploreRatio: 0,
    }
  );

  assert.deepEqual(
    ranked.map((track) => track.name).sort(),
    ["Fav", "Fav2", "Fresh", "OneSkip"]
  );
  const firstFav = Math.min(
    ranked.findIndex((track) => track.name === "Fav"),
    ranked.findIndex((track) => track.name === "Fav2")
  );
  const oneSkip = ranked.findIndex((track) => track.name === "OneSkip");
  assert.ok(oneSkip > firstFav);
});

test("repeated plays cannot boost beyond the maximum profile score", () => {
  const constraints = buildProfileConstraints({
    version: 2,
    artists: { fav: 99 },
    tempo: { slow: 0, medium: 0, fast: 0 },
  });
  assert.equal(constraints.soft.artistScore({ artist: "Fav" }), 1);

  const result = applyRecommendationFilter(
    [{ name: "Repeat", artist: "Fav" }],
    {
      likedTracks: [{ name: "Repeat", artist: "Fav" }],
      recentTracks: [{ name: "Repeat", artist: "Fav" }],
      musicProfileV2: { version: 2, artists: { fav: 1 } },
    }
  );
  assert.deepEqual(result.map((track) => track.name), ["Repeat"]);
});

test("profile soft ranking orders candidates after hard filters", () => {
  const profile = {
    version: 2,
    artists: { "new one": 0.9, "new two": 0.1 },
    tempo: { slow: 0, medium: 0, fast: 0 },
  };
  const result = applyRecommendationFilter(
    [
      { name: "Low", artist: "New Two" },
      { name: "High", artist: "New One" },
    ],
    { musicProfileV2: profile }
  );

  assert.deepEqual(result.map((track) => track.name), ["High", "Low"]);
});

test("radio policy defaults to a 0.30 exploration ratio", () => {
  const policy = buildRadioPolicy();
  assert.equal(policy.explorationRatio, 0.3);
});

test("two consecutive completions raise exploration ratio by 0.05 each", () => {
  const first = buildRadioPolicy({ event: { type: "completed", at: 1 } });
  const second = buildRadioPolicy({
    previous: first,
    event: { type: "completed", at: 2 },
  });

  assert.equal(first.explorationRatio, 0.35);
  assert.equal(second.explorationRatio, 0.4);
});

test("completions clamp the exploration ratio at 0.50", () => {
  const policy = buildRadioPolicy({
    previous: { explorationRatio: 0.45 },
    event: { type: "completed" },
  });

  assert.equal(policy.explorationRatio, 0.5);
});

test("two consecutive skips lower exploration ratio by 0.10 each", () => {
  const first = buildRadioPolicy({ event: { type: "skipped", at: 1 } });
  const second = buildRadioPolicy({
    previous: first,
    event: { type: "skipped", at: 2 },
  });

  assert.equal(first.explorationRatio, 0.2);
  assert.equal(second.explorationRatio, 0.1);
});

test("skips clamp the exploration ratio at 0.00", () => {
  const policy = buildRadioPolicy({
    previous: { explorationRatio: 0.05 },
    event: { type: "skipped" },
  });

  assert.equal(policy.explorationRatio, 0);
});

test("explicit like adds 0.10 and explicit dislike subtracts 0.20", () => {
  const liked = buildRadioPolicy({ event: { type: "liked" } });
  const disliked = buildRadioPolicy({
    previous: liked,
    event: { type: "disliked" },
  });

  assert.equal(liked.explorationRatio, 0.4);
  assert.equal(disliked.explorationRatio, 0.2);
});

test("scene discover starts the exploration ratio at 0.45", () => {
  const policy = buildRadioPolicy({ scene: "discover" });
  assert.equal(policy.explorationRatio, 0.45);
});

test("discover start stays bounded by the 0.50 cap", () => {
  const policy = buildRadioPolicy({
    scene: "discover",
    event: { type: "completed" },
  });

  assert.equal(policy.explorationRatio, 0.5);
});

test("radio policy accumulates role-aware played/completed/skipped seconds", () => {
  const policy = buildRadioPolicy({
    events: [
      { type: "completed", playedSeconds: 180, role: "familiar", at: 1 },
      { type: "skipped", playedSeconds: 6, role: "exploration", at: 2 },
    ],
  });

  assert.equal(policy.playedSeconds, 186);
  assert.equal(policy.completedSeconds, 180);
  assert.equal(policy.skippedSeconds, 6);
  assert.equal(policy.roles.familiar.completed, 180);
  assert.equal(policy.roles.exploration.skipped, 6);
});

test("discover-derived exploration ratio still blocks rejected artists", () => {
  const policy = buildRadioPolicy({ scene: "discover" });
  const result = applyRecommendationFilter(
    [
      { name: "New A", artist: "Often Skipped" },
      { name: "New B", artist: "Fresh" },
    ],
    {
      skippedTracks: [
        { name: "Old 1", artist: "Often Skipped" },
        { name: "Old 2", artist: "Often Skipped" },
      ],
      exploreRatio: policy.explorationRatio,
    }
  );

  assert.deepEqual(result.map((track) => track.name), ["New B"]);
});
