const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");

const source = fs.readFileSync(require.resolve("./host.cjs"), "utf8");

test("host prompts include playback feedback sections", () => {
  assert.match(source, /\[Completed Tracks\]/);
  assert.match(source, /\[Skipped Tracks\]/);
  assert.match(source, /\[Playback Feedback Summary\]/);
  assert.match(source, /recentCompletedTracks/);
  assert.match(source, /recentSkippedTracks/);
  assert.match(source, /feedbackSummary/);
  assert.match(source, /host\.djPlaybackLearning/);
});
