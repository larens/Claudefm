import { classifyPlaybackFailure, redactPlayerErrorPayload } from "./playback-diagnostics.js";

const PLAYER_STATE_CACHE_KEY = "playerStateCacheV1";

const audioA = new Audio();
const audioB = new Audio();
audioA.preload = "auto";
audioB.preload = "auto";

let queue = [];
let queueIndex = -1;
let interrupted = false;
let userPaused = false;
let segueSpokenInQueue = 0;
let speechActive = false;
let speechPaused = false;
let speechAudioEl = null;
let segmentTarget = 0;
let segmentTracks = [];
let interludeInFlight = false;
let nextBatchInFlight = false;
let activeAudio = audioA;
let preloadAudio = audioB;
let preloadIndex = -1;
let preloadStatus = "idle";
let preloadRequestToken = 0;
let playRequestToken = 0;
let playbackFailureCount = 0;
let playbackFailureIndex = -1;
let lastProgressBroadcastAt = 0;
let activePlaybackStartedAt = 0;
let activePlaybackFeedbackSent = false;
let playbackDiagnostic = null;

function cloneTrack(track) {
  if (!track || typeof track !== "object") return track;
  return {
    kind: track.kind || "",
    name: track.name || "",
    artist: track.artist || "",
    text: track.text || "",
    streamUrl: track.streamUrl || "",
    ttsAudioUrl: track.ttsAudioUrl || "",
    provider: track.provider || "",
    cover: track.cover || "",
    durationMs: track.durationMs || 0,
    role: track.role || "",
    reason: track.reason || "",
  };
}

function stateTrack(track) {
  const item = cloneTrack(track);
  if (item && typeof item === "object") delete item.ttsAudioUrl;
  return item;
}

function snapshotState() {
  const currentTrack = queueIndex >= 0 && queueIndex < queue.length ? stateTrack(queue[queueIndex]) : null;
  return {
    queue: queue.map(stateTrack),
    queueIndex,
    currentTrack,
    playing: speechActive ? !speechPaused : !activeAudio.paused && Boolean(activeAudio.src),
    currentTime: speechActive ? Number(speechAudioEl?.currentTime || 0) : Number(activeAudio.currentTime || 0),
    duration: speechActive ? Number(speechAudioEl?.duration || 0) : Number(activeAudio.duration || 0),
    interrupted,
    userPaused,
    speechActive,
    speechPaused,
    preloadIndex,
    preloadStatus,
    lastUpdatedAt: Date.now(),
  };
}

async function emitState(reason = "state") {
  const state = snapshotState();
  try {
    await chrome.runtime.sendMessage({ type: "player.stateBroadcast", state, reason, cacheKey: PLAYER_STATE_CACHE_KEY });
  } catch {}
  return state;
}

async function emitError(error, context = "") {
  const message = error?.message ? String(error.message) : String(error || "");
  try {
    const activeTrack = queueIndex >= 0 && queueIndex < queue.length ? queue[queueIndex] : null;
    const payload = redactPlayerErrorPayload({
      error: message,
      context,
      audioError: audioErrorDetails(),
      streamUrl: activeTrack?.streamUrl || "",
    });
    await chrome.runtime.sendMessage({
      type: "player.errorBroadcast",
      ...payload,
    });
  } catch {}
}

function audioErrorDetails() {
  const error = activeAudio.error;
  if (!error) return "";
  const codeNames = {
    1: "MEDIA_ERR_ABORTED",
    2: "MEDIA_ERR_NETWORK",
    3: "MEDIA_ERR_DECODE",
    4: "MEDIA_ERR_SRC_NOT_SUPPORTED",
  };
  return `${codeNames[error.code] || `MEDIA_ERR_${error.code || "UNKNOWN"}`} (${error.code || "unknown"})`;
}

async function sendPlaybackFeedback(event) {
  try {
    await chrome.runtime.sendMessage({ type: "playbackFeedback", event });
  } catch (error) {
    console.warn("[offscreen] playback feedback failed", error);
  }
}

function startPlaybackDiagnostic(track) {
  const name = String(track?.name || "").trim();
  const artist = String(track?.artist || "").trim();
  const retryCount =
    playbackDiagnostic &&
    playbackDiagnostic.track &&
    playbackDiagnostic.track.name === name &&
    playbackDiagnostic.track.artist === artist
      ? playbackDiagnostic.retryCount || 0
      : 0;
  playbackDiagnostic = {
    startedAt: Date.now(),
    track: { name, artist },
    stage: "resolve",
    preloadStatus,
    cacheHit: false,
    retryCount,
    resolvedAt: 0,
    loadedAt: 0,
    playedAt: 0,
  };
}

async function sendPlaybackDiagnostic(input) {
  try {
    const classified = classifyPlaybackFailure(input);
    await chrome.runtime.sendMessage({ type: "playbackDiagnostic", event: classified.event });
  } catch (error) {
    console.warn("[offscreen] playback diagnostic failed", error);
  }
}

function currentMusicTrack() {
  const track = queueIndex >= 0 && queueIndex < queue.length ? queue[queueIndex] : null;
  return track && !isSpeechItem(track) && track.name && track.artist
    ? { name: track.name, artist: track.artist, role: track.role || "" }
    : null;
}

function markPlaybackStarted() {
  const track = currentMusicTrack();
  if (!track) return;
  activePlaybackStartedAt = Date.now();
  activePlaybackFeedbackSent = false;
}

async function recordSkippedPlayback(nextIndex) {
  if (activePlaybackFeedbackSent || !activePlaybackStartedAt || activeAudio.error) return;
  const track = currentMusicTrack();
  if (!track || nextIndex === queueIndex) return;
  const listenedMs = Math.max(0, Date.now() - activePlaybackStartedAt);
  if (listenedMs >= 10000) {
    activePlaybackFeedbackSent = true;
    return;
  }
  await sendPlaybackFeedback({
    type: "skipped",
    track,
    listenedMs,
    playedSeconds: listenedMs / 1000,
    at: Date.now(),
  });
  activePlaybackFeedbackSent = true;
}

async function invalidateTrackPlayback(track) {
  const name = String(track?.name || "").trim();
  const artist = String(track?.artist || "").trim();
  if (!name || !artist) return;
  try {
    await chrome.runtime.sendMessage({
      type: "invalidateCache",
      track: { name, artist },
    });
  } catch {}
}

async function continueAfterPlaybackFailure(index, error, context) {
  if (index < 0 || index >= queue.length) return snapshotState();
  if (playbackFailureIndex === index) return snapshotState();
  playbackFailureIndex = index;
  const failedTrack = queue[index];
  const stage =
    context === "resolveTrack"
      ? "resolve"
      : context === "audio.play"
        ? "audio.play"
        : context === "audio.load" || context === "audio"
          ? "audio.load"
          : playbackDiagnostic?.stage || context;
  await sendPlaybackDiagnostic({
    ...(playbackDiagnostic || {}),
    track: {
      name: String(failedTrack?.name || "").trim(),
      artist: String(failedTrack?.artist || "").trim(),
    },
    stage,
    context,
    message: error?.message ? String(error.message) : String(error || ""),
    audioError: audioErrorDetails(),
    streamUrl: failedTrack?.streamUrl || "",
    preloadStatus,
    cacheHit: Boolean(playbackDiagnostic?.cacheHit),
    retryCount: Number(playbackDiagnostic?.retryCount || 0),
  });
  playbackDiagnostic = null;
  await invalidateTrackPlayback(failedTrack);
  if (index === queueIndex) {
    queueIndex = Math.max(-1, index - 1);
  }
  if (index < queue.length) queue.splice(index, 1);
  activePlaybackStartedAt = 0;
  activePlaybackFeedbackSent = false;
  resetAudioElement(activeAudio);
  await emitState("track:removed-unplayable");
  if (!queue.length) {
    playbackFailureCount = 0;
    playbackFailureIndex = -1;
    return snapshotState();
  }
  playbackFailureCount += 1;
  if (playbackFailureCount >= 5) {
    playbackFailureCount = 0;
    playbackFailureIndex = -1;
    return snapshotState();
  }
  playbackFailureIndex = -1;
  return playAt(Math.min(index, queue.length - 1));
}

function resetAudioElement(audio) {
  try {
    audio.pause();
  } catch {}
  try {
    audio.removeAttribute("src");
    audio.load();
    audio.currentTime = 0;
  } catch {}
}

function mergeResolvedTrack(track, resolved) {
  const streamUrl = (resolved?.streamUrl || "").replace(/`/g, "").trim();
  return {
    ...track,
    ...(resolved?.track || {}),
    streamUrl,
    provider: resolved?.provider || track.provider || "resolved",
    cover: resolved?.cover || track.cover || "",
    durationMs: resolved?.durationMs || track.durationMs || 0,
  };
}

function isPreloadedTrack(index) {
  return preloadIndex === index && preloadStatus === "ready" && Boolean(preloadAudio.src);
}

async function clearPreload(reason = "reset") {
  preloadRequestToken += 1;
  preloadIndex = -1;
  preloadStatus = "idle";
  resetAudioElement(preloadAudio);
  await emitState(`preload:${reason}`);
}

function base64ToBlob(b64, mime) {
  const raw = atob(b64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) arr[i] = raw.charCodeAt(i);
  return new Blob([arr], { type: mime || "audio/mpeg" });
}

async function requestTtsAudio(text) {
  try {
    console.log("[offscreen] requestTtsAudio sending, text=" + text.slice(0, 40));
    const resp = await chrome.runtime.sendMessage({ type: "tts", text });
    console.log("[offscreen] requestTtsAudio response:", JSON.stringify({ ok: resp?.ok, provider: resp?.provider, error: resp?.error, hasAudio: !!(resp?.audio?.base64), hasUrl: !!resp?.audioUrl }));
    if (resp && resp.ok) {
      if (resp.audioUrl) {
        const fetched = await fetch(resp.audioUrl);
        if (!fetched.ok) return null;
        const blob = await fetched.blob();
        return { blob };
      }
      if (resp.audio && resp.audio.base64) {
        return resp.audio;
      }
    }
  } catch (e) {
    console.log("[offscreen] requestTtsAudio error:", e?.message || e);
  }
  return null;
}

async function playTtsFromUrl(audioUrl, token) {
  try {
    console.log("[offscreen] playTtsFromUrl fetching:", audioUrl);
    const resp = await fetch(audioUrl);
    if (!resp.ok) { console.warn("[offscreen] playTtsFromUrl fetch failed:", resp.status); return false; }
    if (token !== playRequestToken) return true;
    const blob = await resp.blob();
    console.log("[offscreen] playTtsFromUrl blob size:", blob.size);
    if (!blob.size) return false;
    const url = URL.createObjectURL(blob);
    const el = new Audio();
    el.preload = "auto";
    el.src = url;
    speechAudioEl = el;

    let played = false;
    await emitState("speech:start");
    await new Promise((resolve) => {
      el.oncanplaythrough = () => {
        el.play().then(() => { played = true; console.log("[offscreen] playTtsFromUrl play() ok, duration=" + el.duration); }).catch((e) => { console.warn("[offscreen] playTtsFromUrl play() failed:", e); }).finally(() => resolve());
      };
      el.onerror = (e) => { console.warn("[offscreen] playTtsFromUrl audio error:", e); resolve(); };
      setTimeout(() => { console.warn("[offscreen] playTtsFromUrl canplaythrough timeout"); resolve(); }, 10000);
    });
    if (!played) {
      console.warn("[offscreen] playTtsFromUrl not played, returning false");
      speechAudioEl = null;
      try { URL.revokeObjectURL(url); } catch {}
      return false;
    }
    // Periodically emit progress while playing
    const progressInterval = setInterval(() => { emitState("speech:progress").catch(() => {}); }, 200);
    await new Promise((resolve) => {
      el.onended = () => { console.log("[offscreen] playTtsFromUrl ended"); resolve(); };
      el.onerror = (e) => { console.warn("[offscreen] playTtsFromUrl playback error:", e); resolve(); };
      const dur = Number(el.duration || 0);
      const timeout = isFinite(dur) && dur > 0 ? Math.max(dur * 1000 + 10000, 60000) : 120000;
      console.log("[offscreen] playTtsFromUrl waiting for end, duration=" + dur + ", timeout=" + timeout);
      setTimeout(() => { console.warn("[offscreen] playTtsFromUrl ended-by-timeout"); resolve(); }, timeout);
    });
    clearInterval(progressInterval);
    speechAudioEl = null;
    try { URL.revokeObjectURL(url); } catch {}
    return true;
  } catch (e) {
    console.warn("[offscreen] playTtsFromUrl exception:", e);
    return false;
  }
}

async function playTtsAudio(text, token) {
  const audio = await requestTtsAudio(text);
  if (!audio) { console.warn("[offscreen] playTtsAudio: no audio returned"); return false; }
  if (token !== playRequestToken) return true;

  const blob = audio.blob || base64ToBlob(audio.base64, audio.mime);
  if (!blob || !blob.size) { console.warn("[offscreen] playTtsAudio: empty blob"); return false; }
  const url = URL.createObjectURL(blob);
  const el = new Audio();
  el.preload = "auto";
  el.src = url;
  speechAudioEl = el;

  let played = false;
  await emitState("speech:start");
  await new Promise((resolve) => {
    el.oncanplaythrough = () => {
      el.play().then(() => { played = true; console.log("[offscreen] playTtsAudio play() ok, duration=" + el.duration); }).catch((e) => { console.warn("[offscreen] playTtsAudio play() failed:", e); }).finally(() => resolve());
    };
    el.onerror = (e) => { console.warn("[offscreen] playTtsAudio audio error:", e); resolve(); };
    setTimeout(() => { console.warn("[offscreen] playTtsAudio canplaythrough timeout"); resolve(); }, 10000);
  });
  if (!played) {
    console.warn("[offscreen] playTtsAudio not played");
    speechAudioEl = null;
    try { URL.revokeObjectURL(url); } catch {}
    return false;
  }
  const progressInterval = setInterval(() => { emitState("speech:progress").catch(() => {}); }, 200);
  await new Promise((resolve) => {
    el.onended = () => { console.log("[offscreen] playTtsAudio ended"); resolve(); };
    el.onerror = (e) => { console.warn("[offscreen] playTtsAudio playback error:", e); resolve(); };
    const dur = Number(el.duration || 0);
    const timeout = isFinite(dur) && dur > 0 ? Math.max(dur * 1000 + 10000, 60000) : 120000;
    console.log("[offscreen] playTtsAudio waiting for end, duration=" + dur + ", timeout=" + timeout);
    setTimeout(() => { console.warn("[offscreen] playTtsAudio ended-by-timeout"); resolve(); }, timeout);
  });
  clearInterval(progressInterval);
  speechAudioEl = null;
  try { URL.revokeObjectURL(url); } catch {}
  return true;
}

function randomInt(minInclusive, maxInclusive) {
  const min = Number(minInclusive);
  const max = Number(maxInclusive);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) return minInclusive;
  return Math.floor(min + Math.random() * (max - min + 1));
}

function resetLyricSegment() {
  segmentTracks = [];
  segmentTarget = randomInt(3, 5);
  interludeInFlight = false;
}

function isSpeechItem(track) {
  return track && typeof track === "object" && track.kind === "speech";
}

async function getPlayerPreferences() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: "player.getPreferences" });
    return resp?.ok ? resp.prefs || {} : {};
  } catch {
    return {};
  }
}

async function resolveTrack(track) {
  const cachedStreamUrl = (track?.streamUrl || "").replace(/`/g, "").trim();
  if (cachedStreamUrl) {
    return {
      provider: track?.provider || "cached",
      track: { name: track?.name || "", artist: track?.artist || "" },
      streamUrl: cachedStreamUrl,
      cover: track?.cover || "",
      durationMs: track?.durationMs || 0,
    };
  }
  const res = await chrome.runtime.sendMessage({ type: "resolveTrack", track });
  if (!res) throw new Error("no result");
  if (!res.streamUrl) throw new Error("missing streamUrl");
  return res;
}

async function prefetchTrackAt(index) {
  if (index < 0 || index >= queue.length) return;
  if (index === queueIndex) return;
  if (preloadIndex === index && (preloadStatus === "resolving" || preloadStatus === "loading" || preloadStatus === "ready")) {
    return;
  }
  const track = queue[index];
  if (!track || isSpeechItem(track)) return;

  const token = ++preloadRequestToken;
  preloadIndex = index;
  preloadStatus = "resolving";
  await emitState("preload:start");

  try {
    const resolved = await resolveTrack(track);
    if (token !== preloadRequestToken) return;
    const streamUrl = (resolved?.streamUrl || "").replace(/`/g, "").trim();
    if (!streamUrl) throw new Error("prefetch resolve missing streamUrl");
    queue[index] = mergeResolvedTrack(track, resolved);
    preloadStatus = "loading";
    resetAudioElement(preloadAudio);
    preloadAudio.src = streamUrl;
    preloadAudio.load();
    await emitState("preload:loading");
  } catch (error) {
    if (token !== preloadRequestToken) return;
    preloadIndex = -1;
    preloadStatus = "error";
    if (track?.streamUrl) {
      queue[index] = { ...track, streamUrl: "" };
      await invalidateTrackPlayback(track);
    }
    resetAudioElement(preloadAudio);
    await emitError(error, "prefetchTrackAt");
    await emitState("preload:error");
  }
}

function schedulePreloadForNextTrack() {
  for (let i = queueIndex + 1; i >= 0 && i < queue.length; i += 1) {
    const track = queue[i];
    if (!track || isSpeechItem(track)) continue;
    void prefetchTrackAt(i);
    return;
  }
  void clearPreload("no-next-track");
}

async function activatePreloadedTrack(index) {
  if (!isPreloadedTrack(index)) return false;
  const previousAudio = activeAudio;
  const nextAudio = preloadAudio;

  try {
    previousAudio.pause();
  } catch {}

  activeAudio = nextAudio;
  preloadAudio = previousAudio;
  preloadIndex = -1;
  preloadStatus = "idle";

  try {
    await activeAudio.play();
  } catch (error) {
    activeAudio = previousAudio;
    preloadAudio = nextAudio;
    const staleTrack = queue[index];
    if (staleTrack?.streamUrl) {
      queue[index] = { ...staleTrack, streamUrl: "" };
      await invalidateTrackPlayback(staleTrack);
    }
    await emitError(error, "audio.play");
    return false;
  }

  resetAudioElement(preloadAudio);
  schedulePreloadForNextTrack();
  await emitState("track:activated-preload");
  return true;
}

async function requestLyricInterlude(tracks) {
  const list = Array.isArray(tracks) ? tracks : [];
  const cleaned = list
    .map((t) => ({ name: String(t?.name || "").trim(), artist: String(t?.artist || "").trim() }))
    .filter((t) => t.name && t.artist)
    .slice(0, 5);
  if (cleaned.length < 3) return { ok: true, skipped: true, error: "insufficient tracks" };

  const timeoutMs = 12000;
  const timeoutResp = new Promise((resolve) => {
    setTimeout(() => resolve({ ok: true, skipped: true, error: "timeout" }), timeoutMs);
  });
  try {
    const resp = await Promise.race([
      chrome.runtime.sendMessage({ type: "lyricInterlude", tracks: cleaned }),
      timeoutResp,
    ]);
    return resp ?? { ok: true, skipped: true, error: "empty response" };
  } catch (error) {
    const message = error?.message ? String(error.message) : String(error);
    return { ok: false, error: message };
  }
}

async function playAt(index) {
  const token = ++playRequestToken;
  let track = queue[index];
  if (!track) return snapshotState();
  const hadCachedStreamUrl = Boolean(String(track?.streamUrl || "").trim());

  const previousIndex = queueIndex;
  if (previousIndex !== index) await recordSkippedPlayback(index);
  activePlaybackStartedAt = 0;
  activePlaybackFeedbackSent = false;
  playbackFailureIndex = -1;
  queueIndex = index;
  userPaused = false;

  try {
    activeAudio.pause();
  } catch {}
  if ("speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {}
  }
  speechActive = false;
  speechPaused = false;
  speechAudioEl = null;
  await emitState("track:selected");

  if (isSpeechItem(track)) {
    await clearPreload("speech");
    resetAudioElement(activeAudio);
    const text = track?.text ? String(track.text).trim() : "";
    if (!text) {
      await emitState("speech:empty");
      return snapshotState();
    }
    speechActive = true;
    speechPaused = false;
    schedulePreloadForNextTrack();

    // 使用预生成的 TTS 音频 URL；失败时不阻塞后面的歌曲。
    let ttsPlayed = false;
    if (track.ttsAudioUrl) {
      ttsPlayed = await playTtsFromUrl(track.ttsAudioUrl, token);
      console.log(`[offscreen] playAt(${index}) playTtsFromUrl returned: ${ttsPlayed}, token=${token}, playRequestToken=${playRequestToken}`);
    }
    if (!ttsPlayed && token === playRequestToken) {
      ttsPlayed = await playTtsAudio(text, token);
      console.log(`[offscreen] playAt(${index}) playTtsAudio returned: ${ttsPlayed}, token=${token}, playRequestToken=${playRequestToken}`);
    }
    if (token !== playRequestToken) { console.log(`[offscreen] playAt(${index}) token mismatch, skipping playNext`); return snapshotState(); }

    speechActive = false;
    speechPaused = false;
    speechAudioEl = null;
    await emitState("speech:end");
    console.log(`[offscreen] playAt(${index}) calling playNext, queueLen=${queue.length}`);
    await playNext();
    return snapshotState();
  }

  startPlaybackDiagnostic(track);

  if (await activatePreloadedTrack(index)) {
    playbackFailureCount = 0;
    markPlaybackStarted();
    playbackDiagnostic = null;
    return snapshotState();
  }
  track = queue[index];

  let resolved;
  try {
    resolved = await resolveTrack(track);
  } catch (error) {
    if (token === playRequestToken) {
      return continueAfterPlaybackFailure(index, error, "resolveTrack");
    }
    return snapshotState();
  }
  if (token !== playRequestToken) return snapshotState();

  if (playbackDiagnostic) {
    playbackDiagnostic.resolvedAt = Date.now();
    playbackDiagnostic.cacheHit = Boolean(resolved?.provider === "cached") || hadCachedStreamUrl;
    playbackDiagnostic.stage = "audio.load";
  }

  const streamUrl = (resolved?.streamUrl || "").replace(/`/g, "").trim();
  if (!streamUrl) {
    return continueAfterPlaybackFailure(index, new Error("missing streamUrl"), "resolveTrack");
  }

  queue[index] = mergeResolvedTrack(track, resolved);
  await clearPreload("manual-play");
  if (token !== playRequestToken) return snapshotState();

  activeAudio.src = streamUrl;
  activeAudio.currentTime = 0;
  activeAudio.load();

  const canPlay = await new Promise((resolve) => {
    const onOk = () => {
      if (playbackDiagnostic) playbackDiagnostic.loadedAt = Date.now();
      cleanup();
      resolve(true);
    };
    const onErr = () => { cleanup(); resolve(false); };
    const cleanup = () => {
      activeAudio.removeEventListener("canplaythrough", onOk);
      activeAudio.removeEventListener("error", onErr);
    };
    activeAudio.addEventListener("canplaythrough", onOk, { once: true });
    activeAudio.addEventListener("error", onErr, { once: true });
    setTimeout(() => { cleanup(); resolve(false); }, 8000);
  });

  if (!canPlay || token !== playRequestToken) {
    if (token === playRequestToken) {
      if (hadCachedStreamUrl) {
        queue[index] = { ...queue[index], streamUrl: "" };
        await invalidateTrackPlayback(track);
        await emitState("track:retry-resolve");
        if (playbackDiagnostic) playbackDiagnostic.retryCount += 1;
        return playAt(index);
      }
      return continueAfterPlaybackFailure(index, new Error("audio source load failed"), "audio.load");
    }
    return snapshotState();
  }

  try {
    await activeAudio.play();
  } catch (error) {
    return continueAfterPlaybackFailure(index, error, "audio.play");
  }
  if (token !== playRequestToken) return snapshotState();
  if (playbackDiagnostic) playbackDiagnostic.playedAt = Date.now();
  playbackDiagnostic = null;
  playbackFailureCount = 0;
  markPlaybackStarted();
  schedulePreloadForNextTrack();
  await emitState("track:play");
  return snapshotState();
}

async function playNext() {
  if (!queue.length) { console.log("[offscreen] playNext: empty queue"); return snapshotState(); }
  const next = Math.min(queueIndex + 1, queue.length - 1);
  console.log(`[offscreen] playNext: queueIndex=${queueIndex}, next=${next}, queueLen=${queue.length}`);
  if (next === queueIndex) { console.log("[offscreen] playNext: already at end"); return snapshotState(); }
  return await playAt(next);
}

async function playPrev() {
  if (!queue.length) return snapshotState();
  const prev = Math.max(queueIndex - 1, 0);
  if (prev === queueIndex) return snapshotState();
  return await playAt(prev);
}

async function commandPlay() {
  if (speechActive && "speechSynthesis" in window) {
    speechPaused = false;
    try {
      window.speechSynthesis.resume();
    } catch {}
    await emitState("speech:resume");
    return snapshotState();
  }
  if (!activeAudio.src) {
    if (queue.length) return await playAt(Math.max(queueIndex, 0));
    return snapshotState();
  }
  userPaused = false;
  try {
    await activeAudio.play();
    markPlaybackStarted();
  } catch (error) {
    await emitError(error, "commandPlay");
  }
  await emitState("player:play");
  return snapshotState();
}

async function commandPause(reason = "pause") {
  if (speechActive && "speechSynthesis" in window) {
    speechPaused = true;
    try {
      window.speechSynthesis.pause();
    } catch {}
    await emitState(`speech:${reason}`);
    return snapshotState();
  }
  userPaused = reason !== "interrupt";
  try {
    await activeAudio.pause();
  } catch {}
  await emitState(`player:${reason}`);
  return snapshotState();
}

async function interruptStart() {
  if (speechActive && !speechPaused) {
    interrupted = true;
    speechPaused = true;
    try {
      window.speechSynthesis.pause();
    } catch {}
    await emitState("interrupt:start");
    return snapshotState();
  }
  if (!activeAudio.paused) {
    interrupted = true;
    userPaused = false;
    try {
      await activeAudio.pause();
    } catch {}
    await emitState("interrupt:start");
  }
  return snapshotState();
}

async function interruptEnd() {
  if (!interrupted || userPaused) {
    interrupted = false;
    await emitState("interrupt:end-noop");
    return snapshotState();
  }
  interrupted = false;
  if (speechActive && speechPaused) {
    speechPaused = false;
    try {
      window.speechSynthesis.resume();
    } catch {}
    await emitState("interrupt:end");
    return snapshotState();
  }
  try {
    await activeAudio.play();
  } catch (error) {
    await emitError(error, "interruptEnd");
  }
  await emitState("interrupt:end");
  return snapshotState();
}

async function replaceQueueAndPlay(nextQueue, startIndex = 0) {
  const list = Array.isArray(nextQueue) ? nextQueue.map(cloneTrack) : [];
  queue = list;
  queueIndex = -1;
  userPaused = false;
  segueSpokenInQueue = 0;
  nextBatchInFlight = false;
  resetLyricSegment();
  await clearPreload("replace-queue");
  await emitState("queue:replace");
  if (!queue.length) return snapshotState();
  return await playAt(Math.max(0, Math.min(startIndex, queue.length - 1)));
}

async function insertTrackAtAndPlay(track, index) {
  const item = cloneTrack(track);
  if (!item?.name || !item?.artist) return snapshotState();
  const insertAt = Math.max(0, Math.min(Number(index) || 0, queue.length));
  queue.splice(insertAt, 0, item);
  await emitState("queue:insert");
  return await playAt(insertAt);
}

async function appendQueue(newItems) {
  if (!Array.isArray(newItems) || !newItems.length) return snapshotState();
  queue.push(...newItems.map(cloneTrack));
  await emitState("queue:append-next-batch");
  schedulePreloadForNextTrack();
  return snapshotState();
}

function requestNextBatch() {
  if (nextBatchInFlight) return;
  nextBatchInFlight = true;
  const musicTracks = queue
    .filter(t => !isSpeechItem(t) && t.name && t.artist)
    .slice(-8)
    .map(t => ({ name: t.name, artist: t.artist }));
  chrome.runtime.sendMessage({ type: "nextBatch", recentTracks: musicTracks });
}

async function seekTo(seconds) {
  if (speechActive) return snapshotState();
  const nextTime = Number(seconds);
  if (!Number.isFinite(nextTime) || nextTime < 0) return snapshotState();
  try {
    activeAudio.currentTime = nextTime;
  } catch {}
  await emitState("player:seek");
  return snapshotState();
}

async function resetPlayer() {
  try {
    activeAudio.pause();
  } catch {}
  try {
    activeAudio.currentTime = 0;
  } catch {}
  // 停止 TTS 推荐语音频，防止与新会话重叠
  ++playRequestToken;
  if (speechAudioEl) {
    try { speechAudioEl.pause(); } catch {}
    try { speechAudioEl.currentTime = 0; } catch {}
    try { speechAudioEl.src = ""; speechAudioEl.load(); } catch {}
    speechAudioEl = null;
  }
  resetAudioElement(activeAudio);
  resetAudioElement(preloadAudio);
  if ("speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {}
  }
  queue = [];
  queueIndex = -1;
  interrupted = false;
  nextBatchInFlight = false;
  userPaused = false;
  speechActive = false;
  speechPaused = false;
  preloadIndex = -1;
  preloadStatus = "idle";
  segueSpokenInQueue = 0;
  playbackDiagnostic = null;
  resetLyricSegment();
  await emitState("player:reset");
  return snapshotState();
}

function bindAudioEvents(audio) {
  audio.addEventListener("play", () => {
    if (audio !== activeAudio) return;
    void emitState("audio:play");
  });
  audio.addEventListener("pause", () => {
    if (audio !== activeAudio) return;
    void emitState("audio:pause");
  });
  audio.addEventListener("loadedmetadata", () => {
    if (audio !== activeAudio) return;
    void emitState("audio:loadedmetadata");
  });
  audio.addEventListener("canplay", () => {
    if (audio === preloadAudio && preloadStatus === "loading") {
      preloadStatus = "ready";
      void emitState("preload:ready");
    }
  });
  audio.addEventListener("durationchange", () => {
    if (audio !== activeAudio) return;
    void emitState("audio:durationchange");
  });
  audio.addEventListener("timeupdate", () => {
    if (audio !== activeAudio) return;
    const now = Date.now();
    if (now - lastProgressBroadcastAt < 500) return;
    lastProgressBroadcastAt = now;
    void emitState("audio:progress");
  });
  audio.addEventListener("ended", async () => {
    if (audio !== activeAudio) return;
    const stableToken = playRequestToken;
    const finishedIndex = queueIndex;
    const finished = queue[finishedIndex];
    const track = finished && !isSpeechItem(finished) && finished.name && finished.artist
      ? { name: finished.name, artist: finished.artist, role: finished.role || "" }
      : null;
    if (track && !activePlaybackFeedbackSent) {
      activePlaybackFeedbackSent = true;
      const playedSeconds =
        Number.isFinite(activeAudio.duration) && activeAudio.duration > 0
          ? Number(activeAudio.duration)
          : Number(finished?.durationMs || 0) / 1000;
      await sendPlaybackFeedback({
        type: "completed",
        track,
        playedSeconds,
        at: Date.now(),
      });
    }
    if (segmentTarget <= 0) resetLyricSegment();
    if (finished && !isSpeechItem(finished)) {
      const name = String(finished?.name || "").trim();
      const artist = String(finished?.artist || "").trim();
      if (name && artist) segmentTracks.push({ name, artist });
      if (!interludeInFlight && segmentTracks.length >= segmentTarget) {
        interludeInFlight = true;
        const snapshot = segmentTracks.slice(0, 5);
        const resp = await requestLyricInterlude(snapshot);
        if (stableToken !== playRequestToken) return;
        const text = resp?.ok && resp?.result?.text ? String(resp.result.text).trim() : "";
        if (text && !resp?.skipped) {
          queue.splice(finishedIndex + 1, 0, {
            kind: "speech",
            name: `插播：歌词情绪解读（${snapshot.length} 首）`,
            artist: "",
            text,
          });
          await emitState("queue:insert-interlude");
        }
        resetLyricSegment();
      }
    }
    const remainingTracks = queue.slice(finishedIndex + 1);
    const remainingMusicTracks = remainingTracks.filter(t => !isSpeechItem(t));
    // Only request next batch if there are non-speech tracks ahead (not during podcast playback)
    if (remainingMusicTracks.length <= 2 && remainingTracks.length <= remainingMusicTracks.length) {
      requestNextBatch();
    }
    await playNext();
  });
  audio.addEventListener("error", async () => {
    if (audio !== activeAudio) return;
    if (!activePlaybackStartedAt) return;
    await continueAfterPlaybackFailure(queueIndex, audio.error || new Error("audio error"), "audio");
  });
}

bindAudioEvents(audioA);
bindAudioEvents(audioB);
resetLyricSegment();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object" || msg.target !== "offscreen") return undefined;
  (async () => {
    try {
      if (msg.command === "player.getState") {
        sendResponse({ ok: true, state: snapshotState() });
        return;
      }
      if (msg.command === "player.playAt") {
        sendResponse({ ok: true, state: await playAt(Number(msg.index)) });
        return;
      }
      if (msg.command === "player.play") {
        sendResponse({ ok: true, state: await commandPlay() });
        return;
      }
      if (msg.command === "player.pause") {
        sendResponse({ ok: true, state: await commandPause("pause") });
        return;
      }
      if (msg.command === "player.next") {
        sendResponse({ ok: true, state: await playNext() });
        return;
      }
      if (msg.command === "player.prev") {
        sendResponse({ ok: true, state: await playPrev() });
        return;
      }
      if (msg.command === "player.seek") {
        sendResponse({ ok: true, state: await seekTo(msg.time) });
        return;
      }
      if (msg.command === "player.replaceQueueAndPlay") {
        sendResponse({ ok: true, state: await replaceQueueAndPlay(msg.queue, Number(msg.startIndex) || 0) });
        return;
      }
      if (msg.command === "player.insertTrackAtAndPlay") {
        sendResponse({ ok: true, state: await insertTrackAtAndPlay(msg.track, Number(msg.index) || 0) });
        return;
      }
      if (msg.command === "player.appendQueue") {
        const items = Array.isArray(msg.items) ? msg.items : [];
        await appendQueue(items);
        sendResponse({ ok: true, state: snapshotState() });
        return;
      }
      if (msg.command === "player.nextBatchResult") {
        nextBatchInFlight = false;
        // Skip if pending speech items remain after current position — don't mix in music mid-segue
        const hasPendingSpeech = queue.slice(queueIndex + 1).some(t => isSpeechItem(t));
        if (hasPendingSpeech) {
          sendResponse({ ok: true });
          return;
        }
        const result = msg.result;
        if (!result?.play?.length) {
          // Queue exhausted with no new tracks — schedule a retry
          if (queueIndex >= queue.length - 1 && !userPaused) {
            setTimeout(() => { if (!nextBatchInFlight) requestNextBatch(); }, 5000);
          }
          sendResponse({ ok: true });
          return;
        }
        const newItems = [];
        const segueText = result.segue ? String(result.segue).trim() : "";
        if (segueText) {
          newItems.push({
            kind: "speech",
            name: "DJ 推荐语",
            artist: "",
            text: segueText,
            ttsAudioUrl: msg.ttsAudioUrl || "",
          });
          segueSpokenInQueue += 1;
        }
        newItems.push(...result.play.map(t => ({
          ...t,
          streamUrl: (t?.streamUrl || "").replace(/`/g, "").trim(),
          provider: t?.provider || "pending",
        })));
        // Capture queue state before append to detect idle
        const wasIdle = activeAudio.paused && queueIndex >= queue.length - 1;
        const startIndex = queue.length;
        await appendQueue(newItems);
        // Auto-resume if player was idle (not playing, at end of queue) and user hasn't paused
        if (wasIdle && !userPaused) {
          await playAt(startIndex);
        }
        sendResponse({ ok: true, state: snapshotState() });
        return;
      }
      if (msg.command === "player.reset") {
        sendResponse({ ok: true, state: await resetPlayer() });
        return;
      }
      if (msg.command === "player.interruptStart") {
        sendResponse({ ok: true, state: await interruptStart() });
        return;
      }
      if (msg.command === "player.interruptEnd") {
        sendResponse({ ok: true, state: await interruptEnd() });
        return;
      }
      if (msg.command === "player.setPreferences") {
        sendResponse({ ok: true, state: await emitState("player:set-preferences") });
        return;
      }
      sendResponse({ ok: false, error: `unknown command: ${msg.command || ""}` });
    } catch (error) {
      await emitError(error, msg.command || "offscreen.command");
      sendResponse({ ok: false, error: error?.message ? String(error.message) : String(error) });
    }
  })();
  return true;
});

(async () => {
  await getPlayerPreferences();
  await emitState("offscreen:init");
})();

// ---------------------------------------------------------------------------
// Speech Recognition (runs in offscreen document with MICROPHONE reason)

