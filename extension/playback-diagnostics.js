const CLASSIFICATIONS = new Set([
  "no-track",
  "no-url",
  "url-http",
  "audio-load",
  "audio-decode",
  "audio-other",
]);

const PUBLIC_MESSAGES = {
  "no-track": "No matching track found",
  "no-url": "No playable track URL",
  "url-http": "Insecure stream URL",
  "audio-load": "Audio failed to load",
  "audio-decode": "Audio decoding failed",
  "audio-other": "Audio playback failed",
};

const NO_TRACK_MARKERS = /no result|no match|no track|no song|not found/i;
const NO_URL_MARKERS = /missing streamurl|no streamurl|streamurl is empty|streamurl/i;

function toTimestamp(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

function normalizeTrack(track) {
  if (!track || typeof track !== "object") return null;
  const name = String(track.name || "").trim();
  const artist = String(track.artist || "").trim();
  return name || artist ? { name, artist } : null;
}

export function redactStreamUrl(url) {
  const value = String(url || "").trim();
  if (!value) return "";
  if (!/[?#]/.test(value)) return value;
  try {
    const parsed = new URL(value);
    if (parsed.pathname.includes("/audio/proxy")) {
      return `${parsed.protocol}//${parsed.host}/audio/proxy`;
    }
    return parsed.href.split(/[?#]/)[0];
  } catch {
    return value.split(/[?#]/)[0];
  }
}

export function redactPlayerErrorPayload(payload = {}) {
  const source = payload && typeof payload === "object" ? payload : {};
  return {
    context: String(source.context || ""),
    error: String(source.error || ""),
    audioError: String(source.audioError || ""),
    streamUrl: redactStreamUrl(source.streamUrl),
  };
}

function isRemoteHttp(url) {
  const value = String(url || "").trim();
  if (!/^http:/i.test(value)) return false;
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host !== "localhost" && host !== "127.0.0.1" && host !== "::1";
  } catch {
    return true;
  }
}

export function normalizeDiagnostic(input = {}) {
  const source = input && typeof input === "object" ? input : {};
  const track = normalizeTrack(source.track);
  return {
    context: String(source.context || "").slice(0, 80),
    message: String(source.message || source.error || "").slice(0, 500),
    audioError: String(source.audioError || "").slice(0, 300),
    streamUrl: redactStreamUrl(source.streamUrl),
    track,
    stage: String(source.stage || "").slice(0, 40),
    startedAt: toTimestamp(source.startedAt),
    resolvedAt: toTimestamp(source.resolvedAt),
    loadedAt: toTimestamp(source.loadedAt),
    playedAt: toTimestamp(source.playedAt),
    preloadStatus: String(source.preloadStatus || "").slice(0, 32),
    cacheHit: Boolean(source.cacheHit),
    retryCount: Number.isFinite(Number(source.retryCount))
      ? Math.max(0, Math.floor(Number(source.retryCount)))
      : 0,
    at: toTimestamp(source.at) || Date.now(),
  };
}

function determineClassification(event) {
  const stage = event.stage || "";
  const message = event.message;
  const audioError = event.audioError.toUpperCase();
  const streamUrl = event.streamUrl || "";

  if (audioError) {
    if (audioError.includes("MEDIA_ERR_DECODE")) return "audio-decode";
    if (audioError.includes("MEDIA_ERR_SRC_NOT_SUPPORTED")) return "audio-load";
    if (audioError.includes("MEDIA_ERR_NETWORK")) return "audio-load";
    if (audioError.includes("MEDIA_ERR_ABORTED")) return "audio-other";
  }

  if (stage === "resolve") {
    if (isRemoteHttp(streamUrl)) return "url-http";
    if (NO_TRACK_MARKERS.test(message)) return "no-track";
    if (NO_URL_MARKERS.test(message)) return "no-url";
    return "no-track";
  }

  if (isRemoteHttp(streamUrl)) return "url-http";
  if (stage === "audio.load" || stage === "audio") return "audio-load";
  if (stage === "audio.play") return "audio-other";
  return "audio-other";
}

function canRetry(classification, event) {
  switch (classification) {
    case "no-track":
    case "no-url":
      return true;
    case "audio-load":
      return /MEDIA_ERR_NETWORK/.test(event.audioError.toUpperCase());
    case "url-http":
    case "audio-decode":
    case "audio-other":
    default:
      return false;
  }
}

export function classifyPlaybackFailure(input = {}) {
  const event = normalizeDiagnostic(input);
  const classification = determineClassification(event);
  if (!CLASSIFICATIONS.has(classification)) {
    return {
      classification: "audio-other",
      canRetry: false,
      publicMessage: PUBLIC_MESSAGES["audio-other"],
      event: { ...event, classification: "audio-other" },
    };
  }
  return {
    classification,
    canRetry: canRetry(classification, event),
    publicMessage: PUBLIC_MESSAGES[classification],
    event: { ...event, classification },
  };
}

export function summarizeDiagnostic(input = {}) {
  const source = input && typeof input === "object" ? input : {};
  const classification = source.classification || classifyPlaybackFailure(source).classification;
  const event = normalizeDiagnostic(source);
  const track = event.track
    ? `${event.track.name}${event.track.artist ? ` - ${event.track.artist}` : ""}`
    : "unknown track";
  const where = event.stage || event.context || "unknown";
  return `${classification}: ${track} (${where})`;
}
