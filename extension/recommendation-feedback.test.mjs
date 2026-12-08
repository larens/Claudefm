import assert from "node:assert/strict";
import test from "node:test";

import {
  applyRecommendationFilter,
  buildArtistAffinity,
  buildFeedbackSummary,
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
