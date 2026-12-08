import {
  applyRecommendationFilter,
  buildArtistAffinity,
  buildFeedbackSummary,
  buildRadioPolicy,
  buildRecommendationFeedback,
  effectiveMusicMode,
  recordPlaybackFeedback,
} from "./recommendation-feedback.js";
import { classifyPlaybackFailure, redactPlayerErrorPayload } from "./playback-diagnostics.js";
import { buildMusicProfile } from "./music-profile.js";
import { verifyNcmCandidates } from "./ncm-candidate.js";
import { buildRadioBatch } from "./radio-batch.js";

const HOST_NAME = "com.claudefm.host";
const MEMORY_TEMPLATE_PATH = "";
const PLAYBACK_FEEDBACK_KEY = "playbackFeedbackV1";
const PLAYBACK_DIAGNOSTICS_KEY = "playbackDiagnosticsV1";
const MUSIC_MODE_RECOVERY_KEY = "musicModeRecoveryV1";
const RADIO_POLICY_KEY = "radioPolicyV1";
const MUSIC_PROFILE_KEY = "musicProfileV2";
const MUSIC_PROFILE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_FEEDBACK_STATE_SIZE = 200;
const MAX_PLAYBACK_DIAGNOSTICS = 100;
const NCM_CANDIDATE_CLASSIFICATIONS = new Set(["no-track", "no-url", "url-http"]);

const ports = new Set();
const pendingLocationResolvers = new Map();

let externalInterruptActive = false;
let welcomeInFlight = false;
let autoRecommendDone = false;
let welcomeGeneration = 0;
let currentLang = "zh";
let musicProfileCache = null;

function bgT(zh, en) {
  return currentLang === "en" ? en : zh;
}
let creatingOffscreen = null;
let playerStateCache = {
  queue: [],
  queueIndex: -1,
  currentTrack: null,
  playing: false,
  currentTime: 0,
  duration: 0,
  interrupted: false,
  userPaused: false,
  speechActive: false,
  speechPaused: false,
  preloadIndex: -1,
  preloadStatus: "idle",
  lastUpdatedAt: 0,
};

async function getPreferences() {
  const { preferences } = await chrome.storage.local.get("preferences");
  return {
    interruptAware: preferences?.interruptAware ?? true,
    ...preferences,
  };
}

async function getPlaybackFeedbackState() {
  const stored = await chrome.storage.local.get(PLAYBACK_FEEDBACK_KEY);
  const state = stored?.[PLAYBACK_FEEDBACK_KEY];
  return state && typeof state === "object" ? state : { completed: [], skipped: [], recent: [] };
}

async function savePlaybackFeedbackState(state) {
  const next = {
    completed: Array.isArray(state?.completed) ? state.completed.slice(-MAX_FEEDBACK_STATE_SIZE) : [],
    skipped: Array.isArray(state?.skipped) ? state.skipped.slice(-MAX_FEEDBACK_STATE_SIZE) : [],
    recent: Array.isArray(state?.recent) ? state.recent.slice(-MAX_FEEDBACK_STATE_SIZE) : [],
  };
  await chrome.storage.local.set({ [PLAYBACK_FEEDBACK_KEY]: next });
  return next;
}

async function getPlaybackDiagnosticsState() {
  const stored = await chrome.storage.local.get(PLAYBACK_DIAGNOSTICS_KEY);
  const state = stored?.[PLAYBACK_DIAGNOSTICS_KEY];
  return Array.isArray(state) ? state : [];
}

async function savePlaybackDiagnosticsState(state) {
  const next = Array.isArray(state) ? state.slice(-MAX_PLAYBACK_DIAGNOSTICS) : [];
  await chrome.storage.local.set({ [PLAYBACK_DIAGNOSTICS_KEY]: next });
  return next;
}

async function getMusicModeRecovery() {
  const stored = await chrome.storage.local.get(MUSIC_MODE_RECOVERY_KEY);
  const recovery = stored?.[MUSIC_MODE_RECOVERY_KEY];
  return recovery && typeof recovery === "object" ? recovery : null;
}

async function saveMusicModeRecovery(recovery) {
  const lastFailureAt = Number(recovery?.lastFailureAt);
  if (!Number.isFinite(lastFailureAt)) return null;
  const next = {
    lastFailureAt,
    reason: String(recovery?.reason || "").slice(0, 200),
    fallbackMode: recovery?.fallbackMode === "generative" ? "generative" : "netease",
  };
  await chrome.storage.local.set({ [MUSIC_MODE_RECOVERY_KEY]: next });
  return next;
}

async function getRadioPolicy() {
  const stored = await chrome.storage.local.get(RADIO_POLICY_KEY);
  const policy = stored?.[RADIO_POLICY_KEY];
  return policy && typeof policy === "object" ? policy : null;
}

async function saveRadioPolicy(policy) {
  await chrome.storage.local.set({ [RADIO_POLICY_KEY]: policy });
  return policy;
}

async function updateRadioPolicy(event, { scene = "relax" } = {}) {
  const previous = await getRadioPolicy();
  const policy = buildRadioPolicy({ previous, event, scene });
  await saveRadioPolicy(policy);
  return policy;
}

function sceneForHour(hour = new Date().getHours()) {
  if (hour >= 5 && hour < 9) return "morning";
  if (hour >= 9 && hour < 11) return "work";
  if (hour >= 11 && hour < 13) return "relax";
  if (hour >= 13 && hour < 18) return "work";
  if (hour >= 18 && hour < 20) return "commute";
  if (hour >= 20 && hour < 23) return "relax";
  return "night";
}

function hashProfileInputs(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return String(hash >>> 0);
}

async function getMusicProfile({ votes = {}, feedbackState = {}, profileSummary = "", scene = "relax" } = {}) {
  const memoryResp = await readMemoryFile();
  const listResp = await readListFile();
  const memoryContent = memoryResp?.ok ? String(memoryResp.content || "") : "";
  const listContent = listResp?.ok ? String(listResp.content || "") : "";

  const canonical = JSON.stringify({
    memoryContent,
    listContent,
    votes,
    feedbackState,
    profileSummary: String(profileSummary || ""),
    scene,
  });
  const hash = hashProfileInputs(canonical);

  if (
    musicProfileCache &&
    musicProfileCache.hash === hash &&
    musicProfileCache.profile &&
    Date.now() - musicProfileCache.profile.updatedAt < MUSIC_PROFILE_TTL_MS
  ) {
    return musicProfileCache.profile;
  }

  const stored = await chrome.storage.local.get(MUSIC_PROFILE_KEY);
  const cached = stored?.[MUSIC_PROFILE_KEY];
  const profile = buildMusicProfile({
    votes,
    feedback: {
      completedTracks: Array.isArray(feedbackState.completed) ? feedbackState.completed : [],
      skippedTracks: Array.isArray(feedbackState.skipped) ? feedbackState.skipped : [],
      recentTracks: Array.isArray(feedbackState.recent) ? feedbackState.recent : [],
    },
    memoryContent,
    listContent,
    profileSummary,
    scene,
    previous: cached && cached.version === 2 ? cached : undefined,
  });
  await chrome.storage.local.set({ [MUSIC_PROFILE_KEY]: profile });
  musicProfileCache = { hash, profile };
  return profile;
}

function generativeFailureReason(message) {
  const text = String(message || "");
  if (/\bhttp 410\b/i.test(text)) return "HTTP 410";
  if (/\bstatus(?:_code)? 2153\b/i.test(text)) return "status_code 2153";
  return "";
}

function generativeFailureReasonFromResponse(genResp) {
  return generativeFailureReason(
    genResp?.generationError ||
      genResp?.result?.generationError ||
      genResp?.error ||
      ""
  );
}

async function recordGenerativeFailure(genResp) {
  const reason = generativeFailureReasonFromResponse(genResp);
  if (!reason) return null;
  const recovery = await saveMusicModeRecovery({
    lastFailureAt: Date.now(),
    reason,
    fallbackMode: "netease",
  });
  notifyMusicModeRecovery(recovery);
  return recovery;
}

async function resolveMusicMode(prefs) {
  const recovery = await getMusicModeRecovery();
  const configuredMode = prefs?.musicMode || "netease";
  const mode = effectiveMusicMode({
    configuredMode,
    lastGenerativeFailureAt: recovery?.lastFailureAt,
  });
  return {
    mode,
    recoveryActive: configuredMode === "generative" && mode === "netease",
    recovery,
  };
}

function notifyMusicModeRecovery(recovery) {
  broadcast({
    type: "musicModeRecovery",
    fallbackMode: "netease",
    reason: String(recovery?.reason || ""),
    lastFailureAt: Number(recovery?.lastFailureAt) || 0,
  });
}

async function buildRecommendationInputs(votes = {}) {
  const state = await getPlaybackFeedbackState();
  const feedback = buildRecommendationFeedback(state, votes);
  return {
    ...feedback,
    feedbackSummary: buildFeedbackSummary({
      ...feedback,
      recentCompletedTracks: [
        ...feedback.recentCompletedTracks,
        ...feedback.likedTracks,
      ],
      recentSkippedTracks: [
        ...feedback.recentSkippedTracks,
        ...feedback.dislikedTracks,
      ],
    }),
  };
}

function recommendationFilterOptions(votes, feedback, extra = {}) {
  return {
    votes,
    recentTracks: feedback.recentTracks,
    completedTracks: feedback.recentCompletedTracks,
    skippedTracks: feedback.recentSkippedTracks,
    likedTracks: feedback.likedTracks,
    dislikedTracks: feedback.dislikedTracks,
    musicProfileV2: extra.musicProfileV2 ?? null,
    exploreRatio: extra.exploreRatio,
    ...extra,
  };
}

function buildRadioBatchForQueue(
  filtered,
  { musicProfileV2, feedback, queue = [], exploreRatio, lang = currentLang } = {}
) {
  const affinity = buildArtistAffinity({
    completedTracks: feedback.recentCompletedTracks,
    skippedTracks: feedback.recentSkippedTracks,
    likedTracks: feedback.likedTracks,
    dislikedTracks: feedback.dislikedTracks,
  });
  return buildRadioBatch({
    candidates: filtered,
    musicProfileV2,
    queue,
    recentTracks: feedback.recentTracks,
    exploreRatio,
    rejectedArtists: [...affinity.rejectedArtists],
    likedTracks: feedback.likedTracks,
    lang,
  });
}

function formatLocalDateKey(date = new Date()) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
}

function broadcast(msg) {
  ports.forEach((p) => {
    try {
      p.postMessage(msg);
    } catch {}
  });
}

async function hasOffscreenDocument(pathname = "offscreen.html") {
  const offscreenUrl = chrome.runtime.getURL(pathname);
  if (typeof chrome.runtime.getContexts === "function") {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [offscreenUrl],
    });
    return contexts.length > 0;
  }
  const matchedClients = await self.clients.matchAll();
  return matchedClients.some((client) => client.url === offscreenUrl);
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["WORKERS"],
      justification: "Keep the hidden playback runtime alive outside the side panel lifecycle and enable microphone for speech recognition.",
    });
  }
  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

async function sendOffscreenCommand(command, payload = {}) {
  await ensureOffscreenDocument();
  const response = await chrome.runtime.sendMessage({
    target: "offscreen",
    command,
    ...payload,
  });
  if (response?.ok && response.state) {
    playerStateCache = response.state;
  }
  return response;
}

function sendNative(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendNativeMessage(HOST_NAME, payload, (response) => {
      const err = chrome.runtime.lastError;
      if (err) {
        void chrome.storage.local.set({
          nativeHostAvailable: false,
          nativeHostLastError: err.message,
        });
        resolve({ ok: false, error: err.message });
        return;
      }
      if (response?.ok) {
        void chrome.storage.local.set({
          nativeHostAvailable: true,
          nativeHostLastError: "",
        });
      }
      resolve(response);
    });
  });
}

function sendNativeStreaming(payload, onProgress, onSegment) {
  return new Promise((resolve) => {
    const port = chrome.runtime.connectNative(HOST_NAME);
    let settled = false;
    port.onMessage.addListener((msg) => {
      if (msg?.type === "podcastProgress") {
        onProgress?.(msg);
      } else if (msg?.type === "podcastSegment") {
        onSegment?.(msg);
      } else if (msg?.type === "podcastDone") {
        if (!settled) { settled = true; resolve(msg); }
        try { port.disconnect(); } catch {}
      } else {
        // Legacy fallback: treat unknown message as final result
        if (!settled) { settled = true; resolve(msg); }
        try { port.disconnect(); } catch {}
      }
    });
    port.onDisconnect.addListener(() => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, error: chrome.runtime.lastError?.message || "host disconnected" });
      }
    });
    port.postMessage(payload);
  });
}

async function sendNativeWithTimeout(payload, timeoutMs = 1200) {
  const timeoutResp = new Promise((resolve) => {
    setTimeout(() => resolve({ ok: false, error: "timeout" }), timeoutMs);
  });
  try {
    const resp = await Promise.race([sendNative(payload), timeoutResp]);
    return resp;
  } catch (e) {
    const message = e?.message ? String(e.message) : String(e);
    return { ok: false, error: message };
  }
}

async function appendDailyConversation(kind, userText, result) {
  return await sendNative({
    type: "appendDailyConversation",
    kind,
    userText: userText ?? "",
    result: result ?? null,
  });
}

function normalizeTrackQuery(track) {
  const name = String(track?.name || track?.query || "").trim();
  const artist = String(track?.artist || "").trim();
  return { name, artist };
}

function cleanProviderValue(value) {
  return String(value ?? "")
    .replace(/^[\s`'"]+|[\s`'"]+$/g, "")
    .trim();
}

function normalizeForCompare(value) {
  return cleanProviderValue(value).toLowerCase().replace(/\s+/g, "");
}

function scoreResolvedTrack(query, candidate) {
  const queryName = normalizeForCompare(query?.name || "");
  const queryArtist = normalizeForCompare(query?.artist || "");
  const candidateName = normalizeForCompare(candidate?.name || "");
  const candidateArtist = normalizeForCompare(candidate?.artist || "");

  let score = 0;
  if (!candidateName) return score;
  if (queryName && candidateName === queryName) score += 10;
  else if (queryName && candidateName.includes(queryName)) score += 6;
  else if (queryName && queryName.includes(candidateName)) score += 4;

  if (queryArtist && candidateArtist === queryArtist) score += 8;
  else if (queryArtist && candidateArtist.includes(queryArtist)) score += 5;
  else if (queryArtist && queryArtist.includes(candidateArtist)) score += 3;

  return score;
}

async function resolveTrackViaFetch(track) {
  const { name, artist } = normalizeTrackQuery(track);
  const query = [name, artist].filter(Boolean).join(" ");
  if (!query) return null;

  const prefs = await getPreferences();
  const configuredBase = (prefs.ncmApiBase || "http://localhost:3000").replace(/\/+$/, "");
  const bases = Array.from(new Set([configuredBase, "http://localhost:3000"].filter(Boolean)));

  for (const ncmBase of bases) {
    try {
      const searchUrl = `${ncmBase}/cloudsearch?keywords=${encodeURIComponent(query)}&limit=10&type=1`;
      console.log("[background] resolveTrackViaFetch NCM search", { name, artist, base: ncmBase });

      const resp = await fetch(searchUrl);
      if (!resp.ok) {
        console.warn("[background] NCM search failed", resp.status, { name, artist, base: ncmBase });
        continue;
      }

      const data = await resp.json();
      const songs = data?.result?.songs;
      if (!songs?.length) {
        console.warn("[background] NCM no results", { name, artist, base: ncmBase });
        continue;
      }

      const candidates = songs.map((s) => {
        const candidateName = s.name || "";
        const candidateArtist = (s.ar || []).map((a) => a.name).join(", ");
        const candidate = { name: candidateName, artist: candidateArtist };
        const score = scoreResolvedTrack({ name, artist }, candidate);
        console.log("[background] resolveTrackViaFetch NCM match", {
          ncmId: s.id,
          score,
          resolvedName: candidateName,
          resolvedArtist: candidateArtist,
        });
        return {
          song: s,
          score,
          fee: Number(s.fee ?? s.privilege?.fee ?? 99),
          resolved: {
            provider: "netease",
            track: candidate,
            durationMs: s.dt || 0,
            cover: s.al?.picUrl || "",
          },
        };
      }).sort((a, b) => (b.score - a.score) || (a.fee - b.fee)).slice(0, 6);

      for (const candidate of candidates) {
        const urlResp = await fetch(`${ncmBase}/song/url?id=${candidate.song.id}`);
        if (!urlResp.ok) {
          console.warn("[background] NCM song url failed", urlResp.status, { ncmId: candidate.song.id });
          continue;
        }
        const urlData = await urlResp.json();
        const songUrl = urlData?.data?.[0]?.url;
        if (!songUrl) {
          console.warn("[background] NCM song url empty (may need login)", { ncmId: candidate.song.id });
          continue;
        }
        const proxyUrl = `${ncmBase}/audio/proxy?url=${encodeURIComponent(songUrl)}`;
        if (!(await validateStreamUrl(proxyUrl))) {
          console.warn("[background] NCM proxy audio unavailable", { ncmId: candidate.song.id });
          continue;
        }
        candidate.resolved.streamUrl = proxyUrl;
        return candidate.resolved;
      }
    } catch (error) {
      console.error("[background] resolveTrackViaFetch error", error, { name, artist, base: ncmBase });
    }
  }
  return null;
}

function demoStreamUrl(track) {
  return "";
}

async function validateStreamUrl(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const resp = await fetch(url, {
      headers: { Range: "bytes=0-31" },
      signal: controller.signal,
    });
    clearTimeout(timer);
    const contentType = String(resp.headers.get("content-type") || "").toLowerCase();
    const validType = contentType.includes("audio") || contentType.includes("octet-stream");
    const validStatus = resp.status === 200 || resp.status === 206;
    await resp.body?.cancel();
    return validStatus && validType;
  } catch {
    return false;
  }
}

async function resolveTrackWithFallback(track) {
  try {
    const query = normalizeTrackQuery(track);
    if (query?.name && query?.artist) {
      const cached = await sendNativeWithTimeout({ type: "getCachedTrack", track: query }, 900);
      if (cached?.ok && cached?.hit && cached?.resolved?.streamUrl) {
        const valid = await validateStreamUrl(cached.resolved.streamUrl);
        if (valid) return cached.resolved;
        console.log("[background] cached streamUrl expired, re-resolving:", query.name);
        void sendNativeWithTimeout({ type: "invalidateCache", track: query }, 600);
      }
    }
  } catch {}

  const maxAttempts = 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 800));

    const directResult = await resolveTrackViaFetch(track);
    if (directResult?.streamUrl) {
      try {
        const query = normalizeTrackQuery(track);
        if (query?.name && query?.artist) {
          void sendNativeWithTimeout({ type: "cacheTrack", track: query, resolved: directResult }, 1200);
        }
      } catch {}
      return directResult;
    }
  }

  console.warn("[background] resolveTrack failed after retries", { track });
  return null;
}

async function warmCacheTracks(tracks) {
  const list = Array.isArray(tracks) ? tracks : [];
  const cleaned = list
    .map((t) => normalizeTrackQuery(t))
    .filter((t) => t?.name && t?.artist)
    .slice(0, 10);
  if (!cleaned.length) return;

  for (const t of cleaned) {
    try {
      const cached = await sendNativeWithTimeout({ type: "getCachedTrack", track: t }, 600);
      if (cached?.ok && cached?.hit && cached?.resolved?.streamUrl) {
        const valid = await validateStreamUrl(cached.resolved.streamUrl);
        if (valid) continue;
        void sendNativeWithTimeout({ type: "invalidateCache", track: t }, 600);
      }
      const resolved = await Promise.race([
        resolveTrackViaFetch(t),
        new Promise((resolve) => setTimeout(() => resolve(null), 6500)),
      ]);
      if (resolved?.streamUrl) {
        void sendNativeWithTimeout({ type: "cacheTrack", track: t, resolved }, 1200);
      }
    } catch {}
  }
}

async function verifyAndFilterNcmPlay(
  suggestions,
  {
    prefs,
    votes,
    feedback,
    filterExtra = {},
    musicProfileV2 = null,
    exploreRatio,
    retry,
  } = {}
) {
  const ncmApiBase = (prefs?.ncmApiBase || "http://localhost:3000").replace(/\/+$/, "");
  let { verified, failures } = await verifyNcmCandidates(suggestions, { ncmApiBase });
  if (verified.length === 0 && typeof retry === "function") {
    const retried = await retry();
    if (Array.isArray(retried) && retried.length) {
      const second = await verifyNcmCandidates(retried, { ncmApiBase });
      verified = second.verified;
      failures = [...failures, ...second.failures];
    }
  }
  if (verified.length === 0) {
    await recordNcmCandidateDiagnostics(failures);
    return { ok: false, play: [], error: "no-playable-tracks" };
  }
  void cacheVerifiedNcmCandidates(verified);
  try {
    const play = applyRecommendationFilter(
      verified,
      recommendationFilterOptions(votes, feedback, {
        ...filterExtra,
        musicProfileV2,
        exploreRatio,
      })
    );
    return { ok: true, play };
  } catch (error) {
    await recordRecommendationFilterFailure(error);
    return {
      ok: false,
      play: [],
      error: "recommendation-filter-failed",
      publicMessage: bgT(
        "推荐筛选失败，已停止播放以避免未经筛选的歌曲。",
        "Recommendation filtering failed; stopped before playing unfiltered tracks."
      ),
    };
  }
}

async function recordRecommendationFilterFailure(error) {
  const message = error?.message ? String(error.message) : String(error);
  console.error("[background] recommendation filter failed", error);
  try {
    const state = await getPlaybackDiagnosticsState();
    await savePlaybackDiagnosticsState([
      ...state,
      {
        context: "recommendation",
        message: `recommendation filter failed: ${message}`.slice(0, 500),
        audioError: "",
        streamUrl: "",
        track: { name: "", artist: "" },
        stage: "filter",
        startedAt: 0,
        resolvedAt: 0,
        loadedAt: 0,
        playedAt: 0,
        preloadStatus: "",
        cacheHit: false,
        retryCount: 0,
        at: Date.now(),
        classification: "filter-error",
      },
    ]);
  } catch {}
  broadcast({
    type: "player.error",
    error: message,
    context: "recommendation",
    audioError: "",
    streamUrl: "",
    classification: "filter-error",
    canRetry: false,
    publicMessage: bgT(
      "推荐筛选失败，已停止播放以避免未经筛选的歌曲。",
      "Recommendation filtering failed; stopped before playing unfiltered tracks."
    ),
  });
}

async function recordNcmCandidateDiagnostics(failures) {
  const list = Array.isArray(failures) ? failures : [];
  if (!list.length) return;
  const events = list.map((item) => ({
    context: "resolve",
    message: String(item?.message || "").slice(0, 500),
    audioError: "",
    streamUrl: "",
    track: item?.track && typeof item.track === "object"
      ? { name: String(item.track.name || "").slice(0, 120), artist: String(item.track.artist || "").slice(0, 120) }
      : { name: "", artist: "" },
    stage: "resolve",
    startedAt: 0,
    resolvedAt: 0,
    loadedAt: 0,
    playedAt: 0,
    preloadStatus: "",
    cacheHit: false,
    retryCount: 0,
    at: Date.now(),
    classification: NCM_CANDIDATE_CLASSIFICATIONS.has(item?.classification)
      ? item.classification
      : "no-track",
  }));
  try {
    const state = await getPlaybackDiagnosticsState();
    await savePlaybackDiagnosticsState([...state, ...events]);
  } catch {}
  const first = events[0];
  broadcast({
    type: "player.error",
    error: first.message,
    context: first.context,
    audioError: "",
    streamUrl: "",
    classification: first.classification,
    canRetry: true,
    publicMessage: bgT("暂时找不到可播放的歌曲，请稍后再试。", "Couldn't find a playable track right now. Please try again later."),
  });
}

function cacheVerifiedNcmCandidates(verified) {
  const list = Array.isArray(verified) ? verified : [];
  for (const candidate of list) {
    const query = normalizeTrackQuery(candidate?.track || candidate);
    if (!query?.name || !query?.artist || !candidate?.streamUrl) continue;
    void sendNativeWithTimeout({ type: "cacheTrack", track: query, resolved: candidate }, 1200);
  }
}

async function handleGeneratedMusicResponse(resp, ctx = {}) {
  if (!resp?.ok || !Array.isArray(resp.result?.play) || resp.result.play.length === 0) {
    return false;
  }
  const prefs = ctx.prefs || (await getPreferences());
  const votes = ctx.votes && typeof ctx.votes === "object" ? ctx.votes : {};
  const feedback = ctx.feedback || (await buildRecommendationInputs(votes));
  const broadcastType = ctx.broadcastType || "chatResult";
  if (resp.profileSummary) {
    await chrome.storage.local.set({ profileSummary: resp.profileSummary });
  }
  try {
    resp.result.play = applyRecommendationFilter(
      resp.result.play,
      recommendationFilterOptions(votes, feedback, {
        musicProfileV2: ctx.musicProfileV2 ?? null,
      })
    );
  } catch {}
  if (!Array.isArray(resp.result.play) || resp.result.play.length === 0) {
    console.warn("[background] generated recommendations filtered out, falling back");
    return false;
  }
  broadcast({
    type: broadcastType,
    result: resp.result,
    toolContext: { toolLabel: "本地生成缓存", mode: "generative-cache" },
  });
  try {
    await appendDailyConversation(ctx.kind || "chat", ctx.text || "", resp.result);
    await prependListSection(ctx.kind || "chat", resp.result);
  } catch {}
  try {
    void sendNative({
      type: "generateMusic",
      mode: "prefill",
      lang: currentLang,
      text: ctx.text || "",
      djName: ctx.djName ?? prefs.djName ?? "Claudefm",
      profileSummary: ctx.profileSummary ?? "",
      musicProfileV2: ctx.musicProfileV2 ?? null,
      likedTracks: Array.isArray(ctx.likedTracks) ? ctx.likedTracks : [],
      dislikedTracks: Array.isArray(ctx.dislikedTracks) ? ctx.dislikedTracks : [],
      recentTracks: Array.isArray(ctx.recentTracks) ? ctx.recentTracks : [],
      recentCompletedTracks: Array.isArray(ctx.recentCompletedTracks) ? ctx.recentCompletedTracks : [],
      recentSkippedTracks: Array.isArray(ctx.recentSkippedTracks) ? ctx.recentSkippedTracks : [],
      feedbackSummary: String(ctx.feedbackSummary || ""),
      count: 2,
      maxGenerate: 2,
      mood: resp.result?.mood || ctx.mood || "",
      preferences: {
        localAiToolMode: prefs.localAiToolMode || "auto",
        localAiToolId: prefs.localAiToolId || "",
        aiProvider: prefs.aiProvider || "local",
      },
    });
  } catch {}
  return true;
}

async function onChat(text, options = {}) {
  const { turnCount } = await chrome.storage.local.get("turnCount");
  const nextTurnCount = Number(turnCount ?? 0) + 1;
  await chrome.storage.local.set({ turnCount: nextTurnCount });

  const { profileSummary } = await chrome.storage.local.get("profileSummary");
  const { trackVotesV1 } = await chrome.storage.local.get("trackVotesV1");
  const prefs = await getPreferences();

  const votes = trackVotesV1 && typeof trackVotesV1 === "object" ? trackVotesV1 : {};
  const feedback = await buildRecommendationInputs(votes);
  const feedbackState = await getPlaybackFeedbackState();
  const musicProfileV2 = await getMusicProfile({
    votes,
    feedbackState,
    profileSummary: profileSummary ?? "",
    scene: sceneForHour(),
  });
  const feedbackTracks = (items) =>
    (items || []).map((track) => ({
      name: String(track?.name || "").trim(),
      artist: String(track?.artist || "").trim(),
    })).filter((track) => track.name && track.artist).slice(0, 20);
  const likedTracks = feedback.likedTracks;
  const dislikedTracks = feedback.dislikedTracks;

  const { mode: musicMode, recoveryActive } = await resolveMusicMode(prefs);
  if (recoveryActive && !options?.chatOnly) notifyMusicModeRecovery();

  // 生成式音乐模式：优先使用本地生成缓存；MiniMax 不可用时回退到网易云推荐
  if (musicMode === "generative" && !options?.chatOnly) {
    try {
      const genResp = await Promise.race([
        sendNative({
          type: "generateMusic",
          mode: "pickOrGenerate",
          lang: currentLang,
          text,
          djName: prefs.djName ?? "Claudefm",
          profileSummary: profileSummary ?? "",
          musicProfileV2,
          likedTracks: likedTracks.slice(0, 20),
          dislikedTracks: dislikedTracks.slice(0, 20),
          recentTracks: feedbackTracks(feedback.recentTracks),
          recentCompletedTracks: feedbackTracks(feedback.recentCompletedTracks),
          recentSkippedTracks: feedbackTracks(feedback.recentSkippedTracks),
          feedbackSummary: feedback.feedbackSummary,
          count: 3,
          maxGenerate: 2,
          preferences: {
            localAiToolMode: prefs.localAiToolMode || "auto",
            localAiToolId: prefs.localAiToolId || "",
            aiProvider: prefs.aiProvider || "local",
          },
        }),
        new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "timeout" }), 240000)),
      ]);
      const generated = genResp?.ok && Array.isArray(genResp.result?.play) && genResp.result.play.length > 0;
      if (generated) {
        await handleGeneratedMusicResponse(genResp, {
          kind: "chat",
          text,
          djName: prefs.djName ?? "Claudefm",
          profileSummary: profileSummary ?? "",
          musicProfileV2,
          likedTracks: likedTracks.slice(0, 20),
          dislikedTracks: dislikedTracks.slice(0, 20),
          recentTracks: feedbackTracks(feedback.recentTracks),
          recentCompletedTracks: feedbackTracks(feedback.recentCompletedTracks),
          recentSkippedTracks: feedbackTracks(feedback.recentSkippedTracks),
          feedbackSummary: feedback.feedbackSummary,
          votes,
          prefs,
          broadcastType: "chatResult",
        });
        return;
      }
      await recordGenerativeFailure(genResp);
      console.warn(
        "[background] generated music unavailable, falling back to netease",
        genResp?.generationError || genResp?.error || ""
      );
    } catch (error) {
      console.warn("[background] generated music request failed, falling back to netease", error);
    }
  }

  const payload = {
    type: "chat",
    text,
    lang: currentLang,
    djName: prefs.djName ?? "Claudefm",
    provider: "netease",
    profileSummary: profileSummary ?? "",
    musicProfileV2,
    turnCountSinceLastProfileRefresh: nextTurnCount % 3,
    forceProfileRefresh: nextTurnCount % 3 === 0,
    forceRecommend: Boolean(options?.forceRecommend),
    chatOnly: Boolean(options?.chatOnly),
    likedTracks: likedTracks.slice(0, 20),
    dislikedTracks: dislikedTracks.slice(0, 20),
    recentTracks: feedbackTracks(feedback.recentTracks),
    recentCompletedTracks: feedbackTracks(feedback.recentCompletedTracks),
    recentSkippedTracks: feedbackTracks(feedback.recentSkippedTracks),
    feedbackSummary: feedback.feedbackSummary,
    preferences: {
      localAiToolMode: prefs.localAiToolMode || "auto",
      localAiToolId: prefs.localAiToolId || "",
      aiProvider: prefs.aiProvider || "local",
    },
  };

  const resp = await Promise.race([
    sendNative(payload),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "timeout" }), 135000)),
  ]);
  if (!resp?.ok) {
    const extensionId = chrome.runtime.id;
    const toolLabel = resp?.toolContext?.toolLabel || "本地 AI 工具";
    const isForbidden = resp?.error?.includes("forbidden") || resp?.error?.includes("Not allowed");
    // Log technical details to console for debugging
    console.warn("[ClaudeFM] Host error:", {
      extensionId,
      toolLabel,
      error: resp?.error,
      isForbidden,
    });
    const userMsg = isForbidden
      ? bgT("Host 未授权，请重新安装 Host 后重启浏览器", "Host not authorized. Please reinstall Host and restart your browser.")
      : (resp?.error === "timeout"
        ? bgT("Host 响应超时，请稍后再试", "Host response timeout, please try again later.")
        : bgT("本地 AI 服务暂时不可用，请稍后再试", "Local AI service is temporarily unavailable, please try again later."));
    broadcast({
      type: "chatResult",
      result: { say: userMsg, play: [] },
    });
    return;
  }

  if (resp.profileSummary) {
    await chrome.storage.local.set({ profileSummary: resp.profileSummary });
    try {
      void sendNative({
        type: "optimizeMemoryFile",
        djName: prefs.djName ?? "Claudefm",
        profileSummary: resp.profileSummary ?? profileSummary ?? "",
        templatePath: MEMORY_TEMPLATE_PATH,
      });
    } catch {}
  }

  try {
    if (resp.result && typeof resp.result === "object" && Array.isArray(resp.result.play)) {
      const radioPolicy = await getRadioPolicy();
      const exploreRatio = radioPolicy?.explorationRatio;
      const filtered = await verifyAndFilterNcmPlay(resp.result.play, {
        prefs,
        votes,
        feedback,
        musicProfileV2,
        exploreRatio,
        retry: async () => {
          const retryResp = await Promise.race([
            sendNative(payload),
            new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "timeout" }), 135000)),
          ]);
          return retryResp?.ok && Array.isArray(retryResp.result?.play) ? retryResp.result.play : [];
        },
      });
      if (!filtered.ok) {
        if (filtered.error === "recommendation-filter-failed") {
          broadcast({
            type: "chatResult",
            result: { say: filtered.publicMessage, play: [] },
          });
          return;
        }
        resp.result.play = [];
      } else if (!Array.isArray(filtered.play) || filtered.play.length === 0) {
        resp.result.play = [];
      } else {
        const batch = buildRadioBatchForQueue(filtered.play, {
          musicProfileV2,
          feedback,
          exploreRatio,
        });
        resp.result.play = batch.play;
        resp.result.batchSummary = batch.batchSummary;
        resp.result.segue = batch.segue;
      }
    }
  } catch (error) {
    console.warn("[background] chat recommendation pipeline failed", error);
  }

  broadcast({ type: "chatResult", result: resp.result, toolContext: resp.toolContext || null });
  try {
    await appendDailyConversation("chat", text, resp.result);
  } catch {}
  try {
    await prependListSection("chat", resp.result);
  } catch {}
  try {
    const play = resp?.result?.play;
    if (Array.isArray(play) && play.length) void warmCacheTracks(play);
  } catch {}

  if (nextTurnCount % 10 === 0) {
    try {
      await sendNative({
        type: "optimizeMemoryFile",
        djName: prefs.djName ?? "Claudefm",
        profileSummary: resp.profileSummary ?? profileSummary ?? "",
        templatePath: MEMORY_TEMPLATE_PATH,
      });
    } catch {}
  }
}

async function exportMemoryMd() {
  const { profileSummary } = await chrome.storage.local.get("profileSummary");
  const prefs = await getPreferences();
  return await sendNative({
    type: "optimizeMemoryFile",
    lang: currentLang,
    djName: prefs.djName ?? "Claudefm",
    profileSummary: profileSummary ?? "",
    templatePath: MEMORY_TEMPLATE_PATH,
  });
}

async function readMemoryFile() {
  return await sendNative({ type: "readMemoryFile" });
}

async function readListFile() {
  return await sendNative({ type: "readListFile" });
}

async function importListTracks(tracks) {
  return await sendNative({ type: "importListTracks", tracks: Array.isArray(tracks) ? tracks : [] });
}

async function prependListSection(kind, result) {
  const k = String(kind || "").trim() || "chat";
  const play = result && typeof result === "object" ? result.play : null;
  const tracks = Array.isArray(play)
    ? play
        .map((t) => ({
          name: String(t?.name || "").trim(),
          artist: String(t?.artist || "").trim(),
        }))
        .filter((t) => t.name && t.artist)
    : [];
  if (!tracks.length) return { ok: true, skipped: true };
  return await sendNative({ type: "prependListSection", kind: k, tracks });
}

function normalizeVoteKey(name, artist) {
  const strip = (v) =>
    String(v || "")
      .toLowerCase()
      .trim()
      .replace(/[\s\-_–—·•、，,。.!！?？'"“”‘’()（）【】[\]{}<>《》:：;；/\\|]+/g, "");
  return `${strip(name)}|${strip(artist)}`;
}

function applyTrackVotesFilter(tracks, votes) {
  const list = Array.isArray(tracks) ? tracks : [];
  const map = votes && typeof votes === "object" ? votes : {};
  const dislikedArtists = new Set();
  Object.entries(map).forEach(([k, v]) => {
    if (Number(v) !== -1) return;
    const parts = String(k || "").split("|");
    if (parts.length < 2) return;
    const artist = parts[1] ? String(parts[1]).trim() : "";
    if (artist) dislikedArtists.add(artist);
  });
  return list.filter((t) => {
    const name = t?.name ? String(t.name).trim() : "";
    const artist = t?.artist ? String(t.artist).trim() : "";
    if (!name || !artist) return false;
    const key = normalizeVoteKey(name, artist);
    if (Number(map[key]) === -1) return false;
    if (dislikedArtists.has(artist)) return false;
    return true;
  });
}

async function prependListSectionTracks(kind, tracks) {
  const k = String(kind || "").trim() || "chat";
  const cleaned = Array.isArray(tracks)
    ? tracks
        .map((t) => ({
          name: String(t?.name || "").trim(),
          artist: String(t?.artist || "").trim(),
        }))
        .filter((t) => t.name && t.artist)
    : [];
  if (!cleaned.length) return { ok: true, skipped: true };
  return await sendNative({ type: "prependListSection", kind: k, tracks: cleaned });
}

function requestLocationFromPort(port) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingLocationResolvers.delete(port);
      resolve({ ok: false, error: "timeout" });
    }, 12000);

    pendingLocationResolvers.set(port, (payload) => {
      clearTimeout(timer);
      pendingLocationResolvers.delete(port);
      resolve(payload);
    });

    try {
      port.postMessage({ type: "requestLocation" });
    } catch {
      clearTimeout(timer);
      pendingLocationResolvers.delete(port);
      resolve({ ok: false, error: "port postMessage failed" });
    }
  });
}

async function maybeWelcome(port) {
  if (welcomeInFlight) return;
  if (autoRecommendDone) return;

  welcomeInFlight = true;
  const gen = welcomeGeneration;
  try {
    const ensure = await sendNative({
      type: "ensureMusicFile",
      lang: currentLang,
      templatePath: MEMORY_TEMPLATE_PATH,
    });
    if (gen !== welcomeGeneration) return;
    if (!ensure?.ok) {
      console.warn("[ClaudeFM] Init music.md failed:", ensure?.error);
      broadcast({
        type: "chatResult",
        result: { say: bgT("本地 AI 服务暂时不可用，请稍后再试", "Local AI service is temporarily unavailable, please try again later."), play: [] },
      });
      return;
    }
    if (ensure.created) {
      broadcast({
        type: "chatResult",
        result: {
          say: bgT(
            `已初始化 music.md（模板来自 ${MEMORY_TEMPLATE_PATH}）。你可以在本机 Claudefm 数据目录中找到它（macOS 默认 ~/Documents/Claudefm；Linux 默认 ~/.local/share/Claudefm；Windows 默认 %APPDATA%\\Claudefm）。`,
            `Initialized music.md (template from ${MEMORY_TEMPLATE_PATH}). You can find it in your local Claudefm data directory (macOS: ~/Documents/Claudefm; Linux: ~/.local/share/Claudefm; Windows: %APPDATA%\\Claudefm).`
          ),
          play: [],
        },
      });
    }

    const prefs = await getPreferences();
    const { profileSummary } = await chrome.storage.local.get("profileSummary");
    const { trackVotesV1 } = await chrome.storage.local.get("trackVotesV1");
    const votes = trackVotesV1 && typeof trackVotesV1 === "object" ? trackVotesV1 : {};
    const feedback = await buildRecommendationInputs(votes);
    const feedbackState = await getPlaybackFeedbackState();
    const musicProfileV2 = await getMusicProfile({
      votes,
      feedbackState,
      profileSummary: profileSummary ?? "",
      scene: sceneForHour(),
    });
    const feedbackTracks = (items) =>
      (items || []).map((track) => ({
        name: String(track?.name || "").trim(),
        artist: String(track?.artist || "").trim(),
      })).filter((track) => track.name && track.artist).slice(0, 20);

    const { mode: musicMode, recoveryActive } = await resolveMusicMode(prefs);
    if (recoveryActive) notifyMusicModeRecovery();

    const loc = await requestLocationFromPort(port);
    if (gen !== welcomeGeneration) return;
    const lat = loc?.coords?.latitude;
    const lon = loc?.coords?.longitude;
    const hasCoords = Number.isFinite(lat) && Number.isFinite(lon);

    // 生成式音乐模式：先尝试本地生成缓存；MiniMax 不可用时回退网易云
    if (musicMode === "generative") {
      try {
        const genResp = await Promise.race([
          sendNative({
            type: "generateMusic",
            mode: "pickOrGenerate",
            lang: currentLang,
            text: "",
            djName: prefs.djName ?? "Claudefm",
            profileSummary: profileSummary ?? "",
            musicProfileV2,
            likedTracks: feedbackTracks(feedback.likedTracks),
            dislikedTracks: feedbackTracks(feedback.dislikedTracks),
            recentTracks: feedbackTracks(feedback.recentTracks),
            recentCompletedTracks: feedbackTracks(feedback.recentCompletedTracks),
            recentSkippedTracks: feedbackTracks(feedback.recentSkippedTracks),
            feedbackSummary: feedback.feedbackSummary,
            count: 3,
            maxGenerate: 2,
            latitude: hasCoords ? lat : null,
            longitude: hasCoords ? lon : null,
            preferences: {
              localAiToolMode: prefs.localAiToolMode || "auto",
              localAiToolId: prefs.localAiToolId || "",
              aiProvider: prefs.aiProvider || "local",
            },
          }),
          new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "timeout" }), 240000)),
        ]);
        if (gen !== welcomeGeneration) return;
        const generated = genResp?.ok && Array.isArray(genResp.result?.play) && genResp.result.play.length > 0;
        if (generated) {
          await handleGeneratedMusicResponse(genResp, {
            kind: "welcome",
            text: "",
            djName: prefs.djName ?? "Claudefm",
            profileSummary: profileSummary ?? "",
            musicProfileV2,
            likedTracks: feedbackTracks(feedback.likedTracks),
            dislikedTracks: feedbackTracks(feedback.dislikedTracks),
            recentTracks: feedbackTracks(feedback.recentTracks),
            recentCompletedTracks: feedbackTracks(feedback.recentCompletedTracks),
            recentSkippedTracks: feedbackTracks(feedback.recentSkippedTracks),
            feedbackSummary: feedback.feedbackSummary,
            votes,
            prefs,
            latitude: hasCoords ? lat : null,
            longitude: hasCoords ? lon : null,
            broadcastType: "chatResult",
          });
          if (gen !== welcomeGeneration) return;
          autoRecommendDone = true;
          return;
        }
        await recordGenerativeFailure(genResp);
        console.warn(
          "[background] welcome generated music unavailable, falling back to netease",
          genResp?.generationError || genResp?.error || ""
        );
      } catch (error) {
        console.warn("[background] welcome generated music failed, falling back to netease", error);
      }
    }

    const payload = {
      type: "welcome",
      lang: currentLang,
      djName: prefs.djName ?? "Claudefm",
      provider: "netease",
      profileSummary: profileSummary ?? "",
      musicProfileV2,
      templatePath: MEMORY_TEMPLATE_PATH,
      latitude: hasCoords ? lat : null,
      longitude: hasCoords ? lon : null,
      likedTracks: feedbackTracks(feedback.likedTracks),
      dislikedTracks: feedbackTracks(feedback.dislikedTracks),
      recentTracks: feedbackTracks(feedback.recentTracks),
      recentCompletedTracks: feedbackTracks(feedback.recentCompletedTracks),
      recentSkippedTracks: feedbackTracks(feedback.recentSkippedTracks),
      feedbackSummary: feedback.feedbackSummary,
      preferences: {
        localAiToolMode: prefs.localAiToolMode || "auto",
        localAiToolId: prefs.localAiToolId || "",
        aiProvider: prefs.aiProvider || "local",
      },
    };

    const resp = await sendNative(payload);
    if (gen !== welcomeGeneration) return;
    if (resp?.ok) {
      if (resp.profileSummary) {
        await chrome.storage.local.set({ profileSummary: resp.profileSummary });
        try {
          void sendNative({
            type: "optimizeMemoryFile",
            lang: currentLang,
            djName: prefs.djName ?? "Claudefm",
            profileSummary: resp.profileSummary ?? profileSummary ?? "",
            templatePath: MEMORY_TEMPLATE_PATH,
          });
        } catch {}
      }
      try {
        if (resp.result && typeof resp.result === "object" && Array.isArray(resp.result.play)) {
          const radioPolicy = await getRadioPolicy();
          const exploreRatio = radioPolicy?.explorationRatio;
          const filtered = await verifyAndFilterNcmPlay(resp.result.play, {
            prefs,
            votes,
            feedback,
            musicProfileV2,
            exploreRatio,
            retry: async () => {
              const retryResp = await sendNative(payload);
              return retryResp?.ok && Array.isArray(retryResp.result?.play) ? retryResp.result.play : [];
            },
          });
          if (!filtered.ok) {
            if (filtered.error === "recommendation-filter-failed") {
              broadcast({
                type: "chatResult",
                result: { say: filtered.publicMessage, play: [] },
              });
              return;
            }
            resp.result.play = [];
          } else if (!Array.isArray(filtered.play) || filtered.play.length === 0) {
            resp.result.play = [];
          } else {
            const batch = buildRadioBatchForQueue(filtered.play, {
              musicProfileV2,
              feedback,
              exploreRatio,
            });
            resp.result.play = batch.play;
            resp.result.batchSummary = batch.batchSummary;
            resp.result.segue = batch.segue;
          }
        }
      } catch (error) {
        console.warn("[background] welcome recommendation pipeline failed", error);
      }
      broadcast({ type: "chatResult", result: resp.result });
      try {
        await appendDailyConversation("welcome", "", resp.result);
      } catch {}
      try {
        await prependListSection("welcome", resp.result);
      } catch {}
      autoRecommendDone = true;
    } else {
      broadcast({
        type: "chatResult",
        result: { say: resp?.error || bgT("欢迎语生成失败。", "Welcome message generation failed."), play: [] },
      });
    }
  } finally {
    welcomeInFlight = false;
  }
}

async function updateExternalAudioState() {
  const prefs = await getPreferences();
  if (!prefs.interruptAware) return;

  const audibleTabs = await chrome.tabs.query({ audible: true });
  const active = audibleTabs.some((t) => {
    if (t.id == null) return false;
    if (t.url?.startsWith("chrome-extension://")) return false;
    return true;
  });

  if (active && !externalInterruptActive) {
    externalInterruptActive = true;
    try {
      await sendOffscreenCommand("player.interruptStart");
    } catch {}
  } else if (!active && externalInterruptActive) {
    externalInterruptActive = false;
    try {
      await sendOffscreenCommand("player.interruptEnd");
    } catch {}
  }
}

chrome.runtime.onConnect.addListener(async (port) => {
  ports.add(port);
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    pendingLocationResolvers.delete(port);
  });
  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ready") {
      if (msg.lang) currentLang = String(msg.lang);
      void ensureOffscreenDocument();
      try {
        port.postMessage({ type: "player.state", state: playerStateCache, reason: "connect" });
      } catch {}
      void maybeWelcome(port);
      return;
    }
    if (msg.type === "locationResult") {
      const resolve = pendingLocationResolvers.get(port);
      if (resolve) resolve(msg);
    }
    if (msg.type === "resetSession") {
      autoRecommendDone = false;
      welcomeInFlight = false;
      welcomeGeneration++;
      void maybeWelcome(port);
    }
  });
});

chrome.action.onClicked.addListener(async (tab) => {
  await chrome.sidePanel.open({ windowId: tab.windowId });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (!msg || typeof msg !== "object") {
        sendResponse({ ok: false, error: "invalid message" });
        return;
      }
      if (msg.target === "offscreen") {
        return;
      }
      if (msg.type === "player.stateBroadcast") {
        playerStateCache = msg.state && typeof msg.state === "object" ? msg.state : playerStateCache;
        try {
          await chrome.storage.local.set({ [msg.cacheKey || "playerStateCacheV1"]: playerStateCache });
        } catch {}
        broadcast({ type: "player.state", state: playerStateCache, reason: msg.reason || "" });
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "player.errorBroadcast") {
        const details = redactPlayerErrorPayload(msg);
        console.warn("[background] player error", details);
        broadcast({
          type: "player.error",
          error: details.error,
          context: details.context,
          audioError: details.audioError,
          streamUrl: details.streamUrl,
        });
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "playbackFeedback") {
        try {
          const state = await getPlaybackFeedbackState();
          const next = recordPlaybackFeedback(state, msg.event || {});
          await savePlaybackFeedbackState(next);
          const type = msg.event?.type;
          if (type === "completed" || type === "skipped") {
            await updateRadioPolicy(msg.event, { scene: sceneForHour() });
          }
        } catch (error) {
          console.warn("[background] playback feedback save failed", error);
        }
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "playbackDiagnostic") {
        try {
          const classified = classifyPlaybackFailure(msg.event || msg);
          const state = await getPlaybackDiagnosticsState();
          await savePlaybackDiagnosticsState([...state, classified.event]);
          broadcast({
            type: "player.error",
            error: classified.event.message,
            context: classified.event.context,
            audioError: classified.event.audioError,
            streamUrl: classified.event.streamUrl,
            classification: classified.classification,
            canRetry: classified.canRetry,
            publicMessage: classified.publicMessage,
          });
        } catch (error) {
          console.warn("[background] playback diagnostic failed", error);
        }
        sendResponse({ ok: true });
        return;
      }
      if (
        msg.type === "trackVote" &&
        (Number(msg.vote) === 1 || Number(msg.vote) === -1)
      ) {
        try {
          const vote = Number(msg.vote);
          if (vote === -1) {
            const state = await getPlaybackFeedbackState();
            const next = recordPlaybackFeedback(state, {
              type: "skipped",
              track: msg.track || {},
              listenedMs: 0,
              at: Date.now(),
            });
            await savePlaybackFeedbackState(next);
          }
          await updateRadioPolicy(
            {
              type: vote === 1 ? "liked" : "disliked",
              track: msg.track || {},
              at: Date.now(),
            },
            { scene: sceneForHour() }
          );
        } catch (error) {
          console.warn("[background] track vote feedback save failed", error);
        }
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "player.getPreferences") {
        const prefs = await getPreferences();
        sendResponse({
          ok: true,
          prefs: {
            ttsVoiceId: String(prefs.ttsVoiceId || "").trim(),
          },
        });
        return;
      }
      if (msg.type === "player.getState") {
        try {
          const res = await sendOffscreenCommand("player.getState");
          if (res?.ok && res.state) {
            playerStateCache = res.state;
          }
        } catch {}
        sendResponse({ ok: true, state: playerStateCache });
        return;
      }
      if (
        msg.type === "player.playAt" ||
        msg.type === "player.play" ||
        msg.type === "player.pause" ||
        msg.type === "player.next" ||
        msg.type === "player.prev" ||
        msg.type === "player.seek" ||
        msg.type === "player.replaceQueueAndPlay" ||
        msg.type === "player.insertTrackAtAndPlay" ||
        msg.type === "player.reset" ||
        msg.type === "player.setPreferences"
      ) {
        const res = await sendOffscreenCommand(msg.type, msg);
        sendResponse(res || { ok: false, error: "offscreen unavailable" });
        return;
      }
      if (msg.type === "chat") {
        autoRecommendDone = true;
        welcomeGeneration++;
        sendResponse({ ok: true });
        void onChat(msg.text, { forceRecommend: Boolean(msg.forceRecommend), chatOnly: Boolean(msg.chatOnly) }).catch((error) => {
          const message = error?.message ? String(error.message) : String(error);
          broadcast({
            type: "chatResult",
            result: { say: bgT(`发生错误：${message}`, `Error: ${message}`), play: [] },
          });
        });
        return;
      }
      if (msg.type === "nextBatch") {
        sendResponse({ ok: true });
        try {
          const prefs = await getPreferences();
          const { profileSummary } = await chrome.storage.local.get("profileSummary");
          const { trackVotesV1 } = await chrome.storage.local.get("trackVotesV1");
          const votes = trackVotesV1 && typeof trackVotesV1 === "object" ? trackVotesV1 : {};
          const feedback = await buildRecommendationInputs(votes);
          const feedbackState = await getPlaybackFeedbackState();
          const musicProfileV2 = await getMusicProfile({
            votes,
            feedbackState,
            profileSummary: profileSummary ?? "",
            scene: sceneForHour(),
          });
          const feedbackTracks = (items) =>
            (items || []).map((track) => ({
              name: String(track?.name || "").trim(),
              artist: String(track?.artist || "").trim(),
            })).filter((track) => track.name && track.artist).slice(0, 20);
          const { likedTracks, dislikedTracks } = feedback;

          const { mode: musicMode, recoveryActive } = await resolveMusicMode(prefs);
          if (recoveryActive) notifyMusicModeRecovery();

          // 生成式音乐模式：先尝试本地生成缓存；MiniMax 不可用时回退网易云
          if (musicMode === "generative") {
            const genPayload = {
              type: "generateMusic",
              mode: "pickOrGenerate",
              lang: currentLang,
              text: "",
              djName: prefs.djName ?? "Claudefm",
              profileSummary: profileSummary ?? "",
              musicProfileV2,
              likedTracks: likedTracks.slice(0, 20),
              dislikedTracks: dislikedTracks.slice(0, 20),
              recentTracks: feedbackTracks(feedback.recentTracks),
              recentCompletedTracks: feedbackTracks(feedback.recentCompletedTracks),
              recentSkippedTracks: feedbackTracks(feedback.recentSkippedTracks),
              feedbackSummary: feedback.feedbackSummary,
              count: 3,
              maxGenerate: 2,
              preferences: {
                localAiToolMode: prefs.localAiToolMode || "auto",
                localAiToolId: prefs.localAiToolId || "",
                aiProvider: prefs.aiProvider || "local",
              },
            };
            let genResp;
            try {
              genResp = await Promise.race([
                sendNative(genPayload),
                new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "timeout" }), 240000)),
              ]);
            } catch {
              genResp = { ok: false };
            }
            const generated = genResp?.ok && Array.isArray(genResp.result?.play) && genResp.result.play.length > 0;
            if (generated) {
              if (genResp.profileSummary) {
                await chrome.storage.local.set({ profileSummary: genResp.profileSummary });
              }
              try {
                genResp.result.play = applyRecommendationFilter(
                  genResp.result.play,
                  recommendationFilterOptions(votes, feedback, {
                    queuedTracks: msg.recentTracks || [],
                    musicProfileV2,
                  })
                );
              } catch {}
              if (!Array.isArray(genResp.result.play) || genResp.result.play.length === 0) {
                console.warn("[background] generated nextBatch filtered out, falling back to netease");
              } else {
                void prependListSection("nextBatch", genResp.result).catch(() => {});
                let ttsAudioUrl = "";
                const genSegue = genResp.result?.segue ? String(genResp.result.segue).trim() : "";
                if (genSegue) {
                  try {
                    const ttsResp = await sendNativeWithTimeout({ type: "tts", text: genSegue }, 30000);
                    if (ttsResp?.ok && ttsResp.audioUrl) ttsAudioUrl = ttsResp.audioUrl;
                  } catch {}
                }
                void sendOffscreenCommand("player.nextBatchResult", {
                  result: genResp.result,
                  ttsAudioUrl,
                });
                broadcast({ type: "chatNotify", result: genResp.result });
                try {
                  void sendNative({
                    ...genPayload,
                    mode: "prefill",
                    count: 2,
                    maxGenerate: 2,
                    mood: genResp.result?.mood || "",
                  });
                } catch {}
                return;
              }
            }
            if (!generated) {
              await recordGenerativeFailure(genResp);
            }
            console.warn(
              "[background] nextBatch generated music unavailable, falling back to netease",
              genResp?.generationError || genResp?.error || ""
            );
          }

          const payload = {
            type: "nextBatch",
            lang: currentLang,
            recentTracks: Array.from(new Map([
              ...(feedbackTracks(feedback.recentTracks) || []),
              ...(msg.recentTracks || []),
            ].map((track) => [`${track?.name || ""}|${track?.artist || ""}`, track])).values()),
            recentCompletedTracks: feedbackTracks(feedback.recentCompletedTracks),
            recentSkippedTracks: feedbackTracks(feedback.recentSkippedTracks),
            feedbackSummary: feedback.feedbackSummary,
            djName: prefs.djName ?? "Claudefm",
            provider: "netease",
            profileSummary: profileSummary ?? "",
            musicProfileV2,
            likedTracks: likedTracks.slice(0, 20),
            dislikedTracks: dislikedTracks.slice(0, 20),
            preferences: {
              localAiToolMode: prefs.localAiToolMode || "auto",
              localAiToolId: prefs.localAiToolId || "",
              aiProvider: prefs.aiProvider || "local",
            },
          };

          let resp;
          const NB_TIMEOUT = 60000;
          const NB_RETRIES = 2;
          for (let attempt = 0; attempt <= NB_RETRIES; attempt++) {
            if (attempt > 0) {
              await new Promise((r) => setTimeout(r, 3000));
            }
            resp = await Promise.race([
              sendNative(payload),
              new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "nextBatch timeout" }), NB_TIMEOUT)),
            ]);
            if (resp?.ok) break;
          }
          if (!resp?.ok) {
            // Reset nextBatchInFlight in offscreen so future requests are not blocked
            void sendOffscreenCommand("player.nextBatchResult", { result: { play: [] }, ttsAudioUrl: "" });
            return;
          }

          if (resp.profileSummary) {
            await chrome.storage.local.set({ profileSummary: resp.profileSummary });
          }
          try {
            if (resp.result && typeof resp.result === "object" && Array.isArray(resp.result.play)) {
              const queuedTracks = Array.isArray(msg.recentTracks) ? msg.recentTracks : [];
              const radioPolicy = await getRadioPolicy();
              const exploreRatio = radioPolicy?.explorationRatio;
              const filtered = await verifyAndFilterNcmPlay(resp.result.play, {
                prefs,
                votes,
                feedback,
                filterExtra: { queuedTracks },
                musicProfileV2,
                exploreRatio,
                retry: async () => {
                  const retryResp = await Promise.race([
                    sendNative(payload),
                    new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "nextBatch timeout" }), NB_TIMEOUT)),
                  ]);
                  return retryResp?.ok && Array.isArray(retryResp.result?.play) ? retryResp.result.play : [];
                },
              });
              if (!filtered.ok) {
                if (filtered.error === "recommendation-filter-failed") {
                  void sendOffscreenCommand("player.nextBatchResult", {
                    result: { play: [] },
                    ttsAudioUrl: "",
                  });
                  broadcast({
                    type: "chatNotify",
                    result: { say: filtered.publicMessage, play: [] },
                  });
                  return;
                }
                resp.result.play = [];
              } else if (!Array.isArray(filtered.play) || filtered.play.length === 0) {
                resp.result.play = [];
              } else {
                const batch = buildRadioBatchForQueue(filtered.play, {
                  musicProfileV2,
                  feedback,
                  queue: queuedTracks,
                  exploreRatio,
                });
                resp.result.play = batch.play;
                resp.result.batchSummary = batch.batchSummary;
                resp.result.segue = batch.segue;
              }
            }
          } catch (error) {
            console.warn("[background] nextBatch recommendation pipeline failed", error);
          }

          void prependListSection("nextBatch", resp.result).catch(() => {});
          try {
            if (Array.isArray(resp.result?.play)) void warmCacheTracks(resp.result.play);
          } catch {}

          let ttsAudioUrl = "";
          const segueText = resp.result?.segue ? String(resp.result.segue).trim() : "";
          if (segueText) {
            try {
              const ttsResp = await sendNativeWithTimeout({ type: "tts", text: segueText }, 30000);
              if (ttsResp?.ok && ttsResp.audioUrl) ttsAudioUrl = ttsResp.audioUrl;
            } catch {}
          }

          void sendOffscreenCommand("player.nextBatchResult", {
            result: resp.result,
            ttsAudioUrl,
          });

          // Notify sidepanel so the recommendation appears in chat history
          // Use chatNotify (not chatResult) to avoid handleAssistantResult triggering replaceQueueAndPlay
          broadcast({ type: "chatNotify", result: resp.result, toolContext: resp.toolContext || null });
        } catch (e) {
          console.warn("[background] nextBatch error", e);
        }
        return;
      }
      if (msg.type === "resolveTrack") {
        const res = await resolveTrackWithFallback(msg.track);
        sendResponse(res);
        return;
      }
      if (msg.type === "getCachedTrack") {
        const query = normalizeTrackQuery(msg.track);
        if (!query?.name || !query?.artist) {
          sendResponse({ ok: false, error: "invalid track" });
          return;
        }
        const res = await sendNativeWithTimeout({ type: "getCachedTrack", track: query }, 900);
        sendResponse(res);
        return;
      }
      if (msg.type === "getCachedCoverUrls") {
        const tracks = Array.isArray(msg.tracks) ? msg.tracks.map(normalizeTrackQuery).filter((t) => t?.name && t?.artist) : [];
        const res = await sendNativeWithTimeout({ type: "getCachedCoverUrls", tracks }, 3000);
        sendResponse(res || { ok: false, error: "no response" });
        return;
      }
      if (msg.type === "cleanupExpiredCache") {
        const res = await sendNativeWithTimeout({ type: "cleanupExpiredCache" }, 60000);
        sendResponse(res || { ok: false, error: "no response" });
        return;
      }
      if (msg.type === "exportMemoryMd") {
        const res = await exportMemoryMd();
        sendResponse(res);
        return;
      }
      if (msg.type === "readMemoryFile") {
        const res = await readMemoryFile();
        sendResponse(res);
        return;
      }
      if (msg.type === "readListFile") {
        const res = await readListFile();
        sendResponse(res);
        return;
      }
      if (msg.type === "importListTracks") {
        const res = await importListTracks(msg.tracks);
        sendResponse(res);
        return;
      }
      if (msg.type === "prependListSection") {
        const res = await prependListSectionTracks(msg.kind, msg.tracks);
        sendResponse(res);
        return;
      }
      if (msg.type === "lyricInterlude") {
        const prefs = await getPreferences();
        const { profileSummary } = await chrome.storage.local.get("profileSummary");
        const tracks = Array.isArray(msg.tracks) ? msg.tracks : [];
        const res = await sendNative({
          type: "lyricInterlude",
          lang: currentLang,
          djName: prefs.djName ?? "Claudefm",
          profileSummary: profileSummary ?? "",
          tracks,
        });
        sendResponse(res);
        return;
      }
      if (msg.type === "docToPodcast") {
        sendResponse({ ok: true });
        try {
          const prefs = await getPreferences();
          const payload = {
            type: "docToPodcast",
            text: msg.text || "",
            lang: currentLang,
            preferences: {
              localAiToolMode: prefs.localAiToolMode || "auto",
              localAiToolId: prefs.localAiToolId || "",
              aiProvider: prefs.aiProvider || "local",
            },
          };

          let firstSegmentReplaced = false;
          const collectedSegments = [];

          const resp = await Promise.race([
            sendNativeStreaming(
              payload,
              // onProgress
              (progress) => {
                broadcast({ type: "docToPodcastProgress", ...progress });
              },
              // onSegment — progressive: play first segment immediately, append rest
              async (seg) => {
                collectedSegments.push(seg);
                const segLabel = `(${seg.index + 1}/${seg.total}) ${seg.heading || seg.title || "AI 播客"}`;
                const track = {
                  kind: "speech",
                  text: segLabel,
                  ttsAudioUrl: seg.audioUrl,
                  name: segLabel,
                  artist: "文档播客",
                };
                if (!firstSegmentReplaced) {
                  firstSegmentReplaced = true;
                  await sendOffscreenCommand("player.replaceQueueAndPlay", {
                    queue: [track],
                    startIndex: 0,
                  });
                } else {
                  await sendOffscreenCommand("player.appendQueue", {
                    items: [track],
                  });
                }
                broadcast({
                  type: "docToPodcastProgress",
                  step: "segmentReady",
                  current: seg.index + 1,
                  total: seg.total,
                  heading: seg.heading,
                });
              },
            ),
            new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "timeout" }), 600000)),
          ]);

          if (!resp?.ok) {
            console.warn("[ClaudeFM] docToPodcast failed:", resp?.error);
            broadcast({
              type: "docToPodcastResult",
              ok: false,
              error: resp?.error || "generation failed",
            });
            return;
          }

          broadcast({
            type: "docToPodcastResult",
            ok: true,
            title: resp.title || "",
            script: resp.script || "",
            segments: collectedSegments.map(s => ({ heading: s.heading || "", audioUrl: s.audioUrl || "" })),
          });
        } catch (e) {
          const message = e?.message ? String(e.message) : String(e);
          broadcast({
            type: "docToPodcastResult",
            ok: false,
            error: message,
          });
        }
        return;
      }
      if (msg.type === "tts") {
        const text = msg.text ? String(msg.text) : "";
        const voiceId = msg.voiceId ? String(msg.voiceId) : "";
        const res = await sendNative({ type: "tts", text, voiceId });
        sendResponse(res);
        return;
      }
      if (msg.type === "detectLocalAiTools") {
        const res = await sendNative({ type: "detectLocalAiTools", forceRefresh: Boolean(msg.forceRefresh) });
        sendResponse(res || { ok: false, error: bgT("Host 无响应", "Host not responding") });
        return;
      }
      if (msg.type === "getResolvedLocalAiTool") {
        const prefs = await getPreferences();
        const res = await sendNative({
          type: "getResolvedLocalAiTool",
          lang: currentLang,
          preferences: {
            localAiToolMode: prefs.localAiToolMode || "auto",
            localAiToolId: prefs.localAiToolId || "",
            aiProvider: prefs.aiProvider || "local",
          },
        });
        sendResponse(res || { ok: false, error: bgT("Host 无响应", "Host not responding") });
        return;
      }
      if (msg.type === "checkCloudAiStatus") {
        const res = await sendNative({ type: "checkCloudAiStatus" });
        sendResponse(res || { ok: false, error: bgT("Host 无响应", "Host not responding") });
        return;
      }
      sendResponse({ ok: false, error: bgT("未知消息类型", "Unknown message type") });
    } catch (error) {
      const message = error?.message ? String(error.message) : String(error);
      broadcast({
        type: "chatResult",
        result: { say: bgT(`发生错误：${message}`, `Error: ${message}`), play: [] },
      });
      sendResponse({ ok: false, error: message });
    }
  })();
  return true;
});

chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo) => {
  if ("audible" in changeInfo) await updateExternalAudioState();
});

chrome.tabs.onRemoved.addListener(async () => {
  await updateExternalAudioState();
});

chrome.tabs.onActivated.addListener(async () => {
  await updateExternalAudioState();
});

async function cleanupExpiredCacheInBackground() {
  try {
    await sendNativeWithTimeout({ type: "cleanupExpiredCache" }, 60000);
  } catch {}
}

chrome.runtime.onStartup.addListener(() => {
  void cleanupExpiredCacheInBackground();
});

chrome.runtime.onInstalled.addListener(() => {
  void cleanupExpiredCacheInBackground();
});
