import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyPlaybackFailure,
  normalizeDiagnostic,
  redactPlayerErrorPayload,
  redactStreamUrl,
  summarizeDiagnostic,
} from "./playback-diagnostics.js";

test("separates missing track, missing URL and audio decode failures", () => {
  assert.equal(classifyPlaybackFailure({ stage: "resolve", message: "no result" }).classification, "no-track");
  assert.equal(classifyPlaybackFailure({ stage: "resolve", message: "missing streamUrl" }).classification, "no-url");
  assert.equal(classifyPlaybackFailure({ stage: "audio.load", audioError: "MEDIA_ERR_SRC_NOT_SUPPORTED (4)" }).classification, "audio-load");
  assert.equal(classifyPlaybackFailure({ stage: "audio.load", audioError: "MEDIA_ERR_DECODE (3)" }).classification, "audio-decode");
});

test("classifies insecure remote URLs as url-http but allows local MusicDL proxy", () => {
  assert.equal(
    classifyPlaybackFailure({ stage: "resolve", streamUrl: "http://example.com/audio/proxy?url=https%3A%2F%2Fsong" }).classification,
    "url-http"
  );
  assert.notEqual(
    classifyPlaybackFailure({ stage: "resolve", streamUrl: "http://localhost:3001/audio/proxy?url=https%3A%2F%2Fsong" }).classification,
    "url-http"
  );
  assert.notEqual(
    classifyPlaybackFailure({ stage: "resolve", streamUrl: "http://127.0.0.1:3001/audio/proxy?url=https%3A%2F%2Fsong" }).classification,
    "url-http"
  );
});

test("classifies generic play failures as audio-other", () => {
  assert.equal(
    classifyPlaybackFailure({ stage: "audio.play", message: "NotAllowedError: play() failed" }).classification,
    "audio-other"
  );
  assert.equal(
    classifyPlaybackFailure({ stage: "audio", audioError: "MEDIA_ERR_ABORTED (1)" }).classification,
    "audio-other"
  );
});

test("assigns retry policy per classification", () => {
  assert.equal(classifyPlaybackFailure({ stage: "resolve", message: "no result" }).canRetry, true);
  assert.equal(classifyPlaybackFailure({ stage: "resolve", message: "missing streamUrl" }).canRetry, true);
  assert.equal(classifyPlaybackFailure({ stage: "resolve", streamUrl: "http://example.com/audio/proxy?url=x" }).canRetry, false);
  assert.equal(classifyPlaybackFailure({ stage: "audio.load", audioError: "MEDIA_ERR_NETWORK (2)" }).canRetry, true);
  assert.equal(classifyPlaybackFailure({ stage: "audio.load", audioError: "MEDIA_ERR_SRC_NOT_SUPPORTED (4)" }).canRetry, false);
  assert.equal(classifyPlaybackFailure({ stage: "audio.load", audioError: "MEDIA_ERR_DECODE (3)" }).canRetry, false);
  assert.equal(classifyPlaybackFailure({ stage: "audio.play", message: "NotAllowedError" }).canRetry, false);
});

test("always produces a user-facing message and a normalized event", () => {
  const result = classifyPlaybackFailure({ stage: "audio.load", audioError: "MEDIA_ERR_DECODE (3)" });
  assert.equal(typeof result.publicMessage, "string");
  assert.ok(result.publicMessage.length > 0);
  assert.equal(result.event.classification, "audio-decode");
  assert.equal(result.event.audioError, "MEDIA_ERR_DECODE (3)");
});

test("normalizeDiagnostic redacts proxy query strings to the MusicDL base", () => {
  const event = normalizeDiagnostic({
    streamUrl: "http://localhost:3001/audio/proxy?url=https%3A%2F%2Fsong.example%2Fsong.mp3%3Ftoken%3Dsecret",
    track: { name: "Song", artist: "Artist" },
    retryCount: -1,
  });
  assert.equal(event.streamUrl, "http://localhost:3001/audio/proxy");
  assert.ok(!event.streamUrl.includes("url="));
  assert.ok(!event.streamUrl.includes("token"));
  assert.deepEqual(event.track, { name: "Song", artist: "Artist" });
  assert.equal(event.retryCount, 0);
});

test("redactStreamUrl keeps query-free URLs intact", () => {
  assert.equal(redactStreamUrl(""), "");
  assert.equal(redactStreamUrl("https://example.com/audio.mp3"), "https://example.com/audio.mp3");
  assert.equal(redactStreamUrl("http://localhost:3001/audio/proxy"), "http://localhost:3001/audio/proxy");
});

test("routed player.error payloads never leak url= or query parameters", () => {
  const routed = redactPlayerErrorPayload({
    context: "prefetchTrackAt",
    error: "Failed to load",
    audioError: "MEDIA_ERR_SRC_NOT_SUPPORTED (4)",
    streamUrl: "http://localhost:3001/audio/proxy?url=https%3A%2F%2Fsong.example%2Fsong.mp3%3Ftoken%3Dsecret&x=1",
  });
  assert.equal(routed.error, "Failed to load");
  assert.equal(routed.context, "prefetchTrackAt");
  assert.equal(routed.audioError, "MEDIA_ERR_SRC_NOT_SUPPORTED (4)");
  assert.equal(routed.streamUrl, "http://localhost:3001/audio/proxy");
  assert.ok(!routed.streamUrl.includes("url="));
  assert.ok(!routed.streamUrl.includes("?"));
  assert.ok(!routed.streamUrl.includes("token"));
});

test("summarizeDiagnostic reports classification and track without leaking the URL", () => {
  const summary = summarizeDiagnostic({
    classification: "audio-decode",
    track: { name: "Song", artist: "Artist" },
    stage: "audio.load",
    streamUrl: "http://localhost:3001/audio/proxy?url=secret",
  });
  assert.match(summary, /audio-decode/);
  assert.match(summary, /Song/);
  assert.ok(!summary.includes("url="));
  assert.ok(!summary.includes("secret"));
});
