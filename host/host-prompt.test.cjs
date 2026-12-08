const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");

const source = fs.readFileSync(require.resolve("./host.cjs"), "utf8");
const i18nSource = fs.readFileSync(require.resolve("./i18n-host.cjs"), "utf8");

// host.cjs attaches a native-messaging stdin listener at require time; stub it
// so the test process does not hang on an open stdin handle.
const originalStdinOn = process.stdin.on;
process.stdin.on = function noopStdinOn() {
  return process.stdin;
};
const host = require("./host.cjs");
process.stdin.on = originalStdinOn;

test("host prompts include playback feedback sections", () => {
  assert.match(source, /\[Completed Tracks\]/);
  assert.match(source, /\[Skipped Tracks\]/);
  assert.match(source, /\[Playback Feedback Summary\]/);
  assert.match(source, /recentCompletedTracks/);
  assert.match(source, /recentSkippedTracks/);
  assert.match(source, /feedbackSummary/);
  assert.match(source, /host\.djPlaybackLearning/);
});

test("host schema supports optional role and reason per candidate", () => {
  assert.match(source, /role:\s*\{\s*type:\s*"string",\s*enum:/);
  assert.match(source, /reason:\s*\{\s*type:\s*"string"\s*\}/);
  assert.match(source, /"familiar",\s*"similar",\s*"exploration",\s*"closer"/);
});

test("host prompts ask for real, role-labeled candidates", () => {
  assert.match(source, /host\.djRoleAssign/);
  assert.match(source, /host\.djNoFabricatedUrl/);
  assert.match(source, /host\.nextBatch\.roleExplain/);
});

test("i18n copy provides explainable role labels in zh and en", () => {
  assert.match(i18nSource, /"host\.djRoleAssign"/);
  assert.match(i18nSource, /"host\.djRoleAssign\.en"/);
  assert.match(i18nSource, /"host\.djNoFabricatedUrl"/);
  assert.match(i18nSource, /"host\.djNoFabricatedUrl\.en"/);
  assert.match(i18nSource, /"host\.nextBatch\.roleExplain"/);
  assert.match(i18nSource, /"host\.nextBatch\.roleExplain\.en"/);
});

test("normal recommendations replace raw history with a bounded profile when present", () => {
  const profile = {
    version: 2,
    scene: "night",
    artists: { "周杰伦": 0.8, "五月天": 0.4 },
    genres: { chill: 0.9 },
    tempo: { slow: 0.2, medium: 0.5, fast: 0.3 },
    familiarity: 0.6,
    discovery: 0.4,
  };

  const withProfile = host
    .buildProfileContextBlocks(profile, "RAW LIST MD", "RAW MUSIC MD", "zh", "（暂无）")
    .join("\n");
  assert.match(withProfile, /【音乐画像（musicProfileV2）】/);
  assert.match(withProfile, /周杰伦/);
  assert.doesNotMatch(withProfile, /RAW LIST MD/);
  assert.doesNotMatch(withProfile, /RAW MUSIC MD/);

  const fallback = host
    .buildProfileContextBlocks(null, "RAW LIST MD", "RAW MUSIC MD", "zh", "（暂无）")
    .join("\n");
  assert.match(fallback, /RAW LIST MD/);
  assert.match(fallback, /RAW MUSIC MD/);
});

test("explicit dislikes remain and musicProfileV2 is wired into prompts", () => {
  assert.match(source, /musicProfileV2/);
  assert.match(source, /\[dislikedTracks \(disliked\)\]/);
  assert.match(source, /host\.djDislikedConstraint/);
});

test("the 70/30 instruction is fallback-only and profile guidance stays bounded", () => {
  const withProfile = host.playbackLearningLine({ musicProfileV2: { discovery: 1 } }, "zh");
  assert.match(withProfile, /50%/);
  assert.doesNotMatch(withProfile, /70%/);

  const fallback = host.playbackLearningLine({}, "zh");
  assert.match(fallback, /70%/);
});
