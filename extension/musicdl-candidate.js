const DEFAULT_MUSICDL_API_BASE = "http://localhost:3001";
const MAX_SONG_CANDIDATES = 6;
const PROXY_RANGE_HEADER = "bytes=0-31";
const VALIDATE_TIMEOUT_MS = 3000;

const NAME_EXACT = 10;
const NAME_CANDIDATE_INCLUDES_QUERY = 6;
const NAME_QUERY_INCLUDES_CANDIDATE = 4;
const ARTIST_EXACT = 8;
const ARTIST_CANDIDATE_INCLUDES_QUERY = 5;
const ARTIST_QUERY_INCLUDES_CANDIDATE = 3;
const ALBUM_EXACT = 6;
const ALBUM_CANDIDATE_INCLUDES_QUERY = 4;
const ALBUM_QUERY_INCLUDES_CANDIDATE = 2;
const MAX_SCORE = NAME_EXACT + ARTIST_EXACT + ALBUM_EXACT;

export function normalizeTrackText(value) {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, "");
}

function textMatchScore(queryText, candidateText, exact, candidateIncludes, queryIncludes) {
  if (!queryText || !candidateText) return 0;
  if (queryText === candidateText) return exact;
  if (candidateText.includes(queryText)) return candidateIncludes;
  if (queryText.includes(candidateText)) return queryIncludes;
  return 0;
}

export function scoreTrackMatch(query = {}, candidate = {}) {
  const name = textMatchScore(
    normalizeTrackText(query.name),
    normalizeTrackText(candidate.name),
    NAME_EXACT,
    NAME_CANDIDATE_INCLUDES_QUERY,
    NAME_QUERY_INCLUDES_CANDIDATE
  );
  const artist = textMatchScore(
    normalizeTrackText(query.artist),
    normalizeTrackText(candidate.artist),
    ARTIST_EXACT,
    ARTIST_CANDIDATE_INCLUDES_QUERY,
    ARTIST_QUERY_INCLUDES_CANDIDATE
  );
  const album = textMatchScore(
    normalizeTrackText(query.album),
    normalizeTrackText(candidate.album),
    ALBUM_EXACT,
    ALBUM_CANDIDATE_INCLUDES_QUERY,
    ALBUM_QUERY_INCLUDES_CANDIDATE
  );
  return name + artist + album;
}

function trackSimilarity(score) {
  return MAX_SCORE > 0 ? Math.max(0, Math.min(1, Number(score) / MAX_SCORE)) : 0;
}

function suggestionTrack(suggestion) {
  if (!suggestion || typeof suggestion !== "object") return null;
  const name = String(suggestion.name || suggestion.query || "").trim();
  const artist = String(suggestion.artist || "").trim();
  const album = String(suggestion.album || "").trim();
  if (!name && !artist) return null;
  return {
    name,
    artist,
    album,
    role: suggestion.role,
    reason: suggestion.reason,
  };
}

function searchKeywords(track) {
  return [track.name, track.artist].filter(Boolean).join(" ").trim();
}

function proxyUrl(base, songUrl) {
  return `${base}/audio/proxy?url=${encodeURIComponent(songUrl)}`;
}

function normalizeBase(value, fallback) {
  const base = String(value || fallback).replace(/\/+$/, "");
  return base || fallback;
}

function failure(classification, track, message) {
  return {
    classification,
    track: track ? { name: track.name, artist: track.artist } : { name: "", artist: "" },
    message: String(message || "").slice(0, 500),
  };
}

function candidateDurationMs(song) {
  const seconds = Number(song?.duration_s ?? song?.dt);
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  const direct = Number(song?.durationMs);
  return Number.isFinite(direct) && direct > 0 ? Math.round(direct) : 0;
}

export async function validateProxyAudio(url, options = {}) {
  const value = String(url || "").trim();
  if (!value) return false;
  const impl = typeof options.fetchImpl === "function" ? options.fetchImpl : fetch;
  const timeoutMs =
    Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : VALIDATE_TIMEOUT_MS;

  let controller = null;
  let timer = null;
  try {
    if (typeof AbortController === "function") controller = new AbortController();
    if (controller) timer = setTimeout(() => controller.abort(), timeoutMs);
    const resp = await impl(value, {
      headers: { Range: PROXY_RANGE_HEADER },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const status = Number(resp?.status);
    const contentType = String(resp?.headers?.get?.("content-type") || "").toLowerCase();
    if (status !== 200 && status !== 206) return false;
    if (!contentType.includes("audio") && !contentType.includes("octet-stream")) return false;
    if (status === 206) {
      const contentRange = String(resp?.headers?.get?.("content-range") || "").trim();
      if (!/^bytes\s+0-31\//i.test(contentRange)) return false;
    }
    try { await resp?.body?.cancel?.(); } catch {}
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function verifyMusicdlCandidate(suggestion, options = {}) {
  const musicdlBase = normalizeBase(options.musicdlApiBase, DEFAULT_MUSICDL_API_BASE);
  const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : fetch;
  const track = suggestionTrack(suggestion);
  if (!track) {
    return { ok: false, failure: failure("no-track", null, "missing track name and artist") };
  }
  const keywords = searchKeywords(track);
  if (!keywords) {
    return { ok: false, failure: failure("no-track", track, "missing search keywords") };
  }

  let songs = [];
  try {
    const musicdlResp = await fetchImpl(`${musicdlBase}/search?keyword=${encodeURIComponent(keywords)}`);
    if (musicdlResp?.ok) {
      const musicdlData = await musicdlResp.json();
      if (Array.isArray(musicdlData?.results)) songs = musicdlData.results;
    }
  } catch {}

  if (songs.length === 0) {
    return { ok: false, failure: failure("no-track", track, "no matching MusicDL track") };
  }

  const candidates = songs
    .map((song) => {
      const candidateName = String(song?.song_name || song?.name || "").trim();
      const candidateArtist = String(song?.singers || song?.artist || "").trim() ||
        (Array.isArray(song?.ar) ? song.ar : [])
          .map((a) => String(a?.name || "").trim())
          .filter(Boolean)
          .join(", ");
      const candidateAlbum = String(song?.album || song?.al?.name || song?.alia?.[0] || "").trim();
      const score = scoreTrackMatch(track, {
        name: candidateName,
        artist: candidateArtist,
        album: candidateAlbum,
      });
      return {
        song,
        musicdlSong: song?.streamUrl ? song : null,
        candidate: { name: candidateName, artist: candidateArtist, album: candidateAlbum },
        score,
        similarity: trackSimilarity(score),
      };
    })
    .filter((entry) => entry.candidate.name)
    .sort((a, b) => (b.score - a.score) || (a.song?.id - b.song?.id))
    .slice(0, MAX_SONG_CANDIDATES);

  let classification = "no-url";
  let lastMessage = "no playable song URL";

  for (const entry of candidates) {
    const musicdlSong = entry.musicdlSong;
    if (musicdlSong?.streamUrl) {
      classification = "url-http";
      lastMessage = "MusicDL proxy audio unavailable";
      const proxied = proxyUrl(musicdlBase, musicdlSong.streamUrl);
      const valid = await validateProxyAudio(proxied, { fetchImpl, timeoutMs: options.validateTimeoutMs });
      if (valid) {
        return {
          ok: true,
          candidate: {
            provider: String(musicdlSong.source || "musicdl").replace(/MusicClient$/, "").toLowerCase(),
            name: entry.candidate.name,
            artist: entry.candidate.artist,
            ...(entry.candidate.album ? { album: entry.candidate.album } : {}),
            track: { name: entry.candidate.name, artist: entry.candidate.artist },
            streamUrl: proxied,
            similarity: entry.similarity,
            cover: musicdlSong.cover_url || musicdlSong.cover || "",
            durationMs: candidateDurationMs(musicdlSong),
            ...(track.role ? { role: track.role } : {}),
            ...(track.reason ? { reason: track.reason } : {}),
          },
        };
      }
    }

  }

  return { ok: false, failure: failure(classification, track, lastMessage) };
}

export async function verifyMusicdlCandidates(suggestions, options = {}) {
  const list = Array.isArray(suggestions) ? suggestions : [];
  const verified = [];
  const failures = [];
  for (const suggestion of list) {
    const result = await verifyMusicdlCandidate(suggestion, options);
    if (result.ok) verified.push(result.candidate);
    else failures.push(result.failure);
  }
  return { verified, failures };
}
