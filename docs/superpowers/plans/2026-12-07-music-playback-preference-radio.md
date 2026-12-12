# Music Playback And Preference Radio Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the existing playable NCM path into a reliable radio with observable failures, one structured preference profile, verified playable candidates, and familiar/similar/exploration batch orchestration.

**Architecture:** Phase 1 keeps the existing `services/ncm-api` proxy and offscreen player while making failure stages observable. Phase 2 reads `music.md`, `list.md`, `trackVotesV1`, and playback feedback into one bounded profile. Phase 3 asks the host for real searchable candidates, verifies and filters them, then assigns familiar/similar/exploration roles while measuring completion and skip ratios.

**Tech Stack:** Chrome extension MV3 service worker, offscreen audio playback, Node 18 Native Messaging host, NeteaseCloudMusicApi on `localhost:3000`, Node built-in test runner.

**Spec:** `docs/superpowers/specs/music_user_memory.md`; user proposal: repair playback first, then preference signals, then dynamic radio orchestration.

## Global Constraints

- Start by preserving the existing 9 feedback tests, 1 host prompt test, and `git diff --check`; the current worktree already contains a large uncommitted playback/feedback implementation that this plan reviews and extends rather than replacing wholesale.
- Default source is NCM; generative MiniMax mode is fallback-only and must not be the default while it returns `HTTP 410 / status_code 2153`.
- No secrets are stored in extension storage; host remains the only owner of credentials.
- Never invent a playable `streamUrl`: candidates must pass an NCM search/song-url/proxy validation before queueing.
- Keep each batch at 3-5 tracks and make the roles `familiar`, `similar`, and `exploration`; do not build a general recommendation framework.
- Keep the default exploration ratio at 0.3, bounded to 0.0-0.5. Explicit likes, completions, skips, dislikes, repeated plays, and recent exposure are bounded inputs to this ratio rather than open-ended machine learning.
- User-scoped acceptance data must be local: `chrome.storage.local` for votes/feedback/profile and existing `music.md`/`list.md` for durable history. Do not add a database, telemetry service, or remote profile.
- The existing uncommitted implementation is the baseline for Phase 1 and the first part of Phase 2. If a task changes shared files, preserve unrelated worktree changes and commit only files named in that task.

## File Structure

- Create `extension/playback-diagnostics.js`: pure failure classification, stage timestamps, bounded diagnostic event formatting, and failure-stage mapping.
- Modify `extension/playback-diagnostics.test.mjs` (new): deterministic unit tests for stage-specific failures.
- Modify `extension/offscreen.js`: record resolve/cache/proxy/load/play/started timestamps, classify `audio.error.code`, send `playbackDiagnostic` only for terminal failures, and retain existing auto-advance behavior.
- Modify `extension/background.js`: route diagnostics, expose a bounded `playbackDiagnosticsV1` snapshot, disable generative as the effective default when its configured source fails, and keep NCM fallback behavior.
- Modify `extension/i18n.js` and `extension/sidepanel.js`: show actionable stage-specific playback errors without exposing long URLs or host paths.
- Create `extension/music-profile.js`: normalize and score local signals into a versioned bounded `musicProfileV2`; extract structured preferences without rewriting the source Markdown.
- Modify `extension/music-profile.test.mjs` (new): tests for votes, playback feedback, explicit preferences, scene, recent exposure, score bounds, and migration/version handling.
- Modify `extension/background.js`: read `music.md`, `list.md`, votes, and playback feedback, produce `musicProfileV2`, cache it with a 24-hour TTL, and pass it to all recommendation entry points.
- Modify `extension/recommendation-feedback.js`: accept `musicProfileV2` and keep hard filtering; preserve the current `applyRecommendationFilter` interface.
- Modify `extension/recommendation-feedback.test.mjs`: add profile-aware constraints and dynamic exploration tests.
- Create `extension/ncm-candidate.js`: search, score candidates, request song URL, proxy audio, validate range/type, and return only verified playable candidates.
- Modify `extension/ncm-candidate.test.mjs` (new): mocked fetch tests for search, proxy, empty URL, status/content-type, and retries.
- Modify `extension/background.js`: ask NCM for 3-5 real candidates after model suggestions, map suggestions to verified candidates, replace unverified suggestions, and keep fallback behavior if all candidates fail.
- Modify `host/host.cjs`, `host/host-prompt.test.cjs`, and `host/i18n-host.cjs`: make the host prompt request role-labeled real candidates and explainable DJ reasons; preserve strict play schema.
- Create `extension/radio-batch.js`: assign role slots, balance familiar/similar/exploration, avoid recent/queue duplicates, apply skip feedback, and compute an explainable role summary.
- Modify `extension/radio-batch.test.mjs` (new): deterministic batch role tests for normal, skip-heavy, completion-heavy, explicit-change, and explicit-explore inputs.
- Modify `extension/offscreen.js`: report played/completed/skipped seconds for role analysis; keep existing `playbackFeedback` events.
- Modify `extension/background.js`: update bounded exploration ratio from consecutive completion/skip events, explicit likes/dislikes, and active scene; cap all adjustments.
- Modify `extension/sidepanel.js`: display the profile summary and batch role rationale in DJ output without adding a settings subsystem.

## Phase 1: Make Playback Stable And Diagnosable

### Task 1: Freeze the playable NCM baseline

**Files:** `services/ncm-api/start.cjs`, `extension/background.js`, `README.md`, `extension/manifest.json`.

**Interfaces:**
- Consumes: local `NeteaseCloudMusicApi` on `http://localhost:3000`.
- Produces: `/audio/proxy` streaming endpoint; NCM `streamUrl` is `http://localhost:3000/audio/proxy?...`.

- [ ] **Step 1: Verify NCM before touching extension code**

Run `curl -sS -o /dev/null -w '%{http_code}\n' http://localhost:3000/`. Expected: HTTP `200`. If not, run `npm start` in `services/ncm-api` and stop only that NCM process when the check is complete; do not kill unrelated processes.

- [ ] **Step 2: Confirm the current diff is playable code, not a rewrite target**

Run `git diff --stat` and `git diff --check`. Expected: the existing uncommitted playback changes are present and `git diff --check` is clean. Do not discard them.

- [ ] **Step 3: Add the NCM health check to the verification checklist**

Update `README.md` troubleshooting with this exact shell snippet:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' http://localhost:3000/
node --test extension/recommendation-feedback.test.mjs
node --test host/host-prompt.test.cjs
git diff --check
```

Expected README text says HTTP `200` means the local NCM service is reachable, and a non-200 means run `npm start` before playback testing.

- [ ] **Step 4: Run the focused baseline**

Run the README commands above. Expected: `200`, 9 feedback tests pass, 1 host test passes, and no whitespace errors.

- [ ] **Step 5: Commit the baseline documentation only**

Run `git add README.md && git commit -m "docs: add NCM playback health check"`. Do not commit unrelated existing changes.

### Task 2: Classify playback failures by stage

**Files:** Create `extension/playback-diagnostics.js`; Modify `extension/offscreen.js`, `extension/background.js`, `extension/i18n.js`, `extension/sidepanel.js`; Create `extension/playback-diagnostics.test.mjs`.

**Interfaces:**
- Consumes: `{ context, message, audioError, streamUrl, track, stage, startedAt, resolvedAt, loadedAt, playedAt, preloadStatus, cacheHit, retryCount }`.
- Produces: `{ classification: "no-track" | "no-url" | "url-http" | "audio-load" | "audio-decode" | "audio-other", canRetry: boolean, publicMessage: string, event: object }`.

- [ ] **Step 1: Write failing tests for each failure family**

```javascript
import assert from "node:assert/strict";
import test from "node:test";
import { classifyPlaybackFailure } from "./playback-diagnostics.js";

test("separates missing track, missing URL and audio decode failures", () => {
  assert.equal(classifyPlaybackFailure({ stage: "resolve", message: "no result" }).classification, "no-track");
  assert.equal(classifyPlaybackFailure({ stage: "resolve", message: "missing streamUrl" }).classification, "no-url");
  assert.equal(classifyPlaybackFailure({ stage: "audio.load", audioError: "MEDIA_ERR_SRC_NOT_SUPPORTED (4)" }).classification, "audio-load");
  assert.equal(classifyPlaybackFailure({ stage: "audio.load", audioError: "MEDIA_ERR_DECODE (3)" }).classification, "audio-decode");
});
```

- [ ] **Step 2: Run the new test and confirm it fails**

Run `node --test extension/playback-diagnostics.test.mjs`. Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the bounded classifier**

Create `extension/playback-diagnostics.js` with `classifyPlaybackFailure`, `normalizeDiagnostic`, and `summarizeDiagnostic`. It must never log or broadcast a URL containing query parameters; redact it to the NCM base plus `/audio/proxy`.

- [ ] **Step 4: Wire offscreen timestamps and terminal events**

In `extension/offscreen.js`, set `stage` and timestamps at `resolve`, cached hit, proxy validation, load can-play, and successful `play()`. Call `sendPlaybackDiagnostic` only after retries are exhausted. Preserve the existing five-failure stop and continue to the next track.

- [ ] **Step 5: Route and display diagnostics**

In `extension/background.js`, save only the last 100 normalized events under `playbackDiagnosticsV1`. In `extension/i18n.js` and `extension/sidepanel.js`, map each classification to the existing Chinese and English user-facing failure copy, with `canRetry` controlling whether retry is offered.

- [ ] **Step 6: Run tests and the extension smoke test**

Run `node --test extension/playback-diagnostics.test.mjs extension/recommendation-feedback.test.mjs host/host-prompt.test.cjs`. Expected: all tests pass. Load the unpacked extension, play one NCM track, close the side panel, and verify background playback continues.

- [ ] **Step 7: Commit only this task**

Run `git add extension/playback-diagnostics.js extension/playback-diagnostics.test.mjs extension/offscreen.js extension/background.js extension/i18n.js extension/sidepanel.js && git commit -m "feat: classify playback failures by stage"`.

### Task 3: Keep generative music non-default and recover through NCM

**Files:** Modify `extension/background.js`, `extension/i18n.js`, `extension/sidepanel.js`.

**Interfaces:**
- Consumes: current `musicMode`, MiniMax response status, NCM fallback, and `musicProfileV2`.
- Produces: a local `musicModeRecoveryV1` record with `lastFailureAt`, `reason`, and `fallbackMode`; no new UI mode.

- [ ] **Step 1: Write a test for effective source selection**

Create a small pure helper in `extension/recommendation-feedback.js` named `effectiveMusicMode({ configuredMode, lastGenerativeFailureAt })`. Test that a `generative` config with a failure within 24 hours resolves to `netease`, while an unfailed config resolves to `generative`.

- [ ] **Step 2: Run and confirm the helper fails**

Run `node --test extension/recommendation-feedback.test.mjs`. Expected: FAIL until the helper is added.

- [ ] **Step 3: Add source recovery to the background service worker**

Record MiniMax `HTTP 410` or `status_code 2153` under `musicModeRecoveryV1`; route every recommendation through NCM for the recovery window. Do not change the setting UI or silently alter the stored preference.

- [ ] **Step 4: Run tests and one manual fallback**

Run all focused tests, then force MiniMax failure in a temporary test harness rather than production settings. Expected: NCM candidates receive the queue; the side panel reports a temporary NCM fallback rather than a MiniMax default.

- [ ] **Step 5: Commit only this task**

Run `git add extension/background.js extension/i18n.js extension/sidepanel.js extension/recommendation-feedback.js extension/recommendation-feedback.test.mjs && git commit -m "feat: recover generative failures through NCM"`.

## Phase 2: Build One Bounded Music Profile

### Task 4: Normalize all existing signals into `musicProfileV2`

**Files:** Create `extension/music-profile.js`; Create `extension/music-profile.test.mjs`; Modify `extension/background.js`; Modify `docs/superpowers/specs/music_user_memory.md`.

**Interfaces:**
- Consumes: `music.md`, `list.md`, `trackVotesV1`, `playbackFeedbackV1`, `profileSummary`, scene (`morning`, `commute`, `work`, `night`, `rain`, `relax`, `discover`), and recommendation exposure.
- Produces: `{ version: 2, genres: {name: number}, artists: {name: number}, tempo: {slow|medium|fast: number}, energy: number, familiarity: number, discovery: number, scene, updatedAt, sourceCounts }` where every score is 0-1.

- [ ] **Step 1: Write profile tests for weights and bounds**

```javascript
import assert from "node:assert/strict";
import test from "node:test";
import { buildMusicProfile } from "./music-profile.js";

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
```

- [ ] **Step 2: Run and confirm the profile test fails**

Run `node --test extension/music-profile.test.mjs`. Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement bounded signal normalization**

Implement the exact user weights in a pure scoring table: explicit like +3, completion +2, no-immediate-skip +1, explicit dislike -3, skip within 10 seconds -2, repeat play +2, repeatedly recommended but never played -1. Apply exponential moving average per artist/genre with decay `0.92`, clamp to 0-1, and cap recent exposure at 20 tracks. Do not parse natural-language preferences into invented genres.

- [ ] **Step 4: Read existing local inputs at recommendation time**

In `extension/background.js`, call existing host `readMemoryFile` and `readListFile`, parse only explicit `偏好` / `喜欢` / `排斥` / `不喜欢` labels from `music.md`, and use `list.md` only for recent exposure counts. Cache the profile for 24 hours, keyed by a content hash of those inputs; invalidate on votes, feedback, scene, or profile changes.

- [ ] **Step 5: Add the profile to every recommendation entry point**

Pass `musicProfileV2` to `onChat`, welcome recommendations, and `nextBatch`. Keep `trackVotesV1` as the hard-filter authority; the profile is a soft ranking input.

- [ ] **Step 6: Run tests and verify local data shape**

Run all focused tests. Inspect `chrome.storage.local` in DevTools and confirm only `musicProfileV2`, existing votes, feedback, and diagnostics are present; no host path, API key, or raw full Markdown is copied into the extension.

- [ ] **Step 7: Commit only this task**

Run `git add extension/music-profile.js extension/music-profile.test.mjs extension/background.js docs/superpowers/specs/music_user_memory.md && git commit -m "feat: build bounded music profile from local signals"`.

### Task 5: Make profile-aware filtering explicit and hard-safe

**Files:** Modify `extension/recommendation-feedback.js`; Modify `extension/recommendation-feedback.test.mjs`; Modify `host/host.cjs`, `host/host-prompt.test.cjs`.

**Interfaces:**
- Consumes: `musicProfileV2`, `trackVotesV1`, `playbackFeedbackV1`, `queuedTracks`, `recentTracks`.
- Produces: unchanged `applyRecommendationFilter(tracks, options)` plus new `buildProfileConstraints(profile)` returning hard and soft constraints.

- [ ] **Step 1: Write failing tests for hard and soft constraints**

Add tests asserting that explicit dislikes and repeated artist skips always filter candidates; that one skip only reduces ranking; that repeated plays cannot boost beyond the current maximum; and that `musicProfileV2` cannot bypass `trackVotesV1`.

- [ ] **Step 2: Run and confirm failure**

Run `node --test extension/recommendation-feedback.test.mjs`. Expected: FAIL.

- [ ] **Step 3: Implement profile constraints**

Add `buildProfileConstraints`; preserve current normalization and queue/recent duplicate rules. Use profile scores only for ranking after hard filters.

- [ ] **Step 4: Feed constraints to host recommendations**

In `host/host.cjs`, replace raw `music.md`/`list.md` prompt blocks for normal recommendations with a bounded `musicProfileV2` block plus the current explicit disliked constraints. Keep the current 70/30 instruction only as a fallback when no profile exists.

- [ ] **Step 5: Run tests and inspect prompt**

Run focused tests. Add a host test that asserts `musicProfileV2` is present, raw full history is absent from the normal recommendation prompt, and explicit dislikes remain present.

- [ ] **Step 6: Commit only this task**

Run `git add extension/recommendation-feedback.js extension/recommendation-feedback.test.mjs host/host.cjs host/host-prompt.test.cjs && git commit -m "feat: apply profile-aware recommendation constraints"`.

## Phase 3: Dynamic Radio Orchestration

### Task 6: Verify real NCM candidates before queueing

**Files:** Create `extension/ncm-candidate.js`; Create `extension/ncm-candidate.test.mjs`; Modify `extension/background.js`.

**Interfaces:**
- Consumes: `ncmApiBase`, model-provided `{name, artist, query}`, `musicProfileV2`, votes, recent tracks, and queue.
- Produces: verified `{provider:"netease", track:{name,artist}, streamUrl, ncmId, similarity, role}` items; only these may enter `result.play`.

- [ ] **Step 1: Write mocked-fetch candidate tests**

Test: NCM search empty -> `no-track`; song URL empty -> `no-url`; proxy HTTP 404 -> `url-http`; proxy `Content-Type: text/html` -> `url-http`; valid 206 audio -> playable; and model suggestion without an NCM match is discarded rather than queued.

- [ ] **Step 2: Run and confirm failure**

Run `node --test extension/ncm-candidate.test.mjs`. Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement search-to-stream verification**

Use `GET /cloudsearch?keywords=...&limit=10&type=1`, score normalized title/artist/album similarity, request `/song/url?id=`, wrap with `/audio/proxy?url=`, then validate HTTP 200/206, audio or octet-stream type, and a 32-byte range response. Cache only verified resolved URLs through the existing host cache.

- [ ] **Step 4: Replace unverified suggestions**

In `extension/background.js`, run candidate verification after model output and before `applyRecommendationFilter`. If zero valid tracks remain, request one bounded host retry; if that also fails, broadcast the Phase 1 diagnostic rather than an empty mystery queue.

- [ ] **Step 5: Run tests and one real NCM smoke test**

Run focused tests, then use a known free NCM song in the extension. Expected: the track reaches `track:play`; the diagnostics record includes `cacheHit` and elapsed resolve/load/play timings.

- [ ] **Step 6: Commit only this task**

Run `git add extension/ncm-candidate.js extension/ncm-candidate.test.mjs extension/background.js && git commit -m "feat: verify NCM candidates before queueing"`.

### Task 7: Generate explainable familiar/similar/exploration batches

**Files:** Create `extension/radio-batch.js`; Create `extension/radio-batch.test.mjs`; Modify `extension/background.js`; Modify `host/host.cjs`, `host/i18n-host.cjs`, `host/host-prompt.test.cjs`.

**Interfaces:**
- Consumes: verified candidates, `musicProfileV2`, current queue, recent 20 tracks, and dynamic exploration ratio.
- Produces: `{ play: [{...candidate, role}], batchSummary: {familiar, similar, exploration, explanation}, segue }`.

- [ ] **Step 1: Write failing batch tests**

Test a 5-track normal batch gets one familiar, two similar, one exploration, and one contextual closer; test skip-heavy batches get 4 familiar and 1 exploration; test completion-heavy batches get 2 familiar and 3 exploration; test explicit `discover` raises exploration but never includes rejected artists.

- [ ] **Step 2: Run and confirm failure**

Run `node --test extension/radio-batch.test.mjs`. Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement deterministic role assignment**

Assign slots in this order: familiar opener, similar deepening, light exploration, energy transition, contextual closer. Use affinity and scene to choose within a role. Never put a rejected artist in any role; never repeat a queue or recent-20 track unless it is an explicit like.

- [ ] **Step 4: Ask the host for real role-labeled candidates**

Update `host/host.cjs` schema with optional `role` (`familiar`/`similar`/`exploration`/`closer`) and `reason` per candidate, and require 3-5 real NCM candidates plus a 100-200-character segue. The host must not return fabricated `streamUrl`; extension verification remains authoritative.

- [ ] **Step 5: Wire role summaries into DJ speech**

Modify `extension/background.js` so the DJ explains only observable choices: familiar count, exploration count, scene, and recent feedback. Modify `host/i18n-host.cjs` for Chinese and English copy. Do not expose internal scores.

- [ ] **Step 6: Run tests and verify a real batch**

Run all focused tests and play two consecutive batches. Expected: roles are visible in DevTools state, the second batch does not repeat the first, and the DJ speech reflects the actual batch roles.

- [ ] **Step 7: Commit only this task**

Run `git add extension/radio-batch.js extension/radio-batch.test.mjs extension/background.js host/host.cjs host/i18n-host.cjs host/host-prompt.test.cjs && git commit -m "feat: orchestrate explainable radio batches"`.

### Task 8: Adapt exploration from playback feedback

**Files:** Modify `extension/offscreen.js`, `extension/background.js`, `extension/recommendation-feedback.js`; Modify `extension/recommendation-feedback.test.mjs`.

**Interfaces:**
- Consumes: current `explorationRatio`, `completed`, `skipped`, explicit votes, active scene, and batch roles.
- Produces: bounded `explorationRatio` stored in `radioPolicyV1`.

- [ ] **Step 1: Write policy tests**

Test defaults to 0.30; two consecutive completions raise it by 0.05 each to a maximum of 0.50; two consecutive skips lower it by 0.10 each to a minimum of 0.00; explicit like adds 0.10 to that style; explicit dislike subtracts 0.20 from that artist/style; scene `discover` starts at 0.45 but rejected artists remain blocked.

- [ ] **Step 2: Run and confirm failure**

Run `node --test extension/recommendation-feedback.test.mjs`. Expected: FAIL until the policy function is added.

- [ ] **Step 3: Implement bounded policy updates**

Store the ratio only after a completed or skipped event, not every timer tick. Preserve the current `recordPlaybackFeedback` state and add role-aware stats: played seconds, completed flag, skip flag, and scene.

- [ ] **Step 4: Wire policy into batching**

Pass the policy ratio to `radio-batch.js` and `applyRecommendationFilter`. Keep hard filters independent of the ratio.

- [ ] **Step 5: Run all tests and perform a feedback loop smoke test**

Run `node --test extension/*.test.mjs host/host-prompt.test.cjs`. Play one completion and one under-10-second skip; confirm `radioPolicyV1.explorationRatio` changes only after those events and remains bounded.

- [ ] **Step 6: Commit only this task**

Run `git add extension/offscreen.js extension/background.js extension/recommendation-feedback.js extension/recommendation-feedback.test.mjs && git commit -m "feat: adapt exploration from playback feedback"`.

## Rollout And Acceptance

- [ ] **Step 1: Run the complete focused suite**

Run `node --test extension/*.test.mjs host/host-prompt.test.cjs && git diff --check`. Expected: all tests pass and the diff is whitespace-clean.

- [ ] **Step 2: Validate the three gates**

Gate 1: start NCM, play a known free song, close the side panel, and verify it continues; force each failure family and verify a distinct diagnostic. Gate 2: add a vote, complete a song, skip one under 10 seconds, and verify `musicProfileV2` scores change without storing secrets. Gate 3: play two batches and verify real NCM URLs, role labels, no recent-20 duplicates, and no rejected artists.

- [ ] **Step 3: Update the operating notes**

Update `README.md` with NCM startup, diagnostic lookup, local profile storage, and the three acceptance gates. Keep the MiniMax limitation explicit.

- [ ] **Step 4: Stop at the chosen checkpoint**

Do not merge or push unless the user explicitly asks. Report the exact phase, tests, manual checks, and any unverified NCM song requiring login.

## Self-Review

- Coverage: playback repair and diagnostics are Tasks 1-3; profile signals and hard-safe filtering are Tasks 4-5; real-candidate verification, batch roles, and feedback adaptation are Tasks 6-8.
- No placeholders: every code step has an exact interface, test command, expected result, and commit scope.
- Type consistency: `musicProfileV2`, `radioPolicyV1`, `musicModeRecoveryV1`, and `playbackDiagnosticsV1` are stable names across tasks; `applyRecommendationFilter` remains compatible.
