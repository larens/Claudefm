const DEFAULT_NCM_API_BASE = "http://localhost:3000";
const SEARCH_LIMIT = 10;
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

export function normalizeNcmText(value) {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, "");
}

function textMatchScore(queryText, candidateText, exact, candidateIncludes, queryIncludes) {
  if (!queryText || !candidateText) return 0;
  if (queryText === candidateText) return exact;
  if (candidateText.includes(queryText)) return candidateIncludes;
  if (queryText.includes(candidateText)) return queryIncludes;
  return 0;
}

export function scoreNcmMatch(query = {}, candidate = {}) {
  const name = textMatchScore(
    normalizeNcmText(query.name),
    normalizeNcmText(candidate.name),
    NAME_EXACT,
    NAME_CANDIDATE_INCLUDES_QUERY,
    NAME_QUERY_INCLUDES_CANDIDATE
  );
  const artist = textMatchScore(
    normalizeNcmText(query.artist),
    normalizeNcmText(candidate.artist),
    ARTIST_EXACT,
    ARTIST_CANDIDATE_INCLUDES_QUERY,
    ARTIST_QUERY_INCLUDES_CANDIDATE
  );
  const album = textMatchScore(
    normalizeNcmText(query.album),
    normalizeNcmText(candidate.album),
    ALBUM_EXACT,
    ALBUM_CANDIDATE_INCLUDES_QUERY,
    ALBUM_QUERY_INCLUDES_CANDIDATE
  );
  return name + artist + album;
}

function ncmSimilarity(score) {
  return MAX_SCORE > 0 ? Math.max(0, Math.min(1, Number(score) / MAX_SCORE)) : 0;
}

function normalizeBase(ncmApiBase) {
  const base = String(ncmApiBase || DEFAULT_NCM_API_BASE).replace(/\/+$/, "");
  return base || DEFAULT_NCM_API_BASE;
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

function searchUrl(base, keywords) {
  return `${base}/cloudsearch?keywords=${encodeURIComponent(keywords)}&limit=${SEARCH_LIMIT}&type=1`;
}

function songUrlEndpoint(base, id) {
  return `${base}/song/url?id=${encodeURIComponent(String(id))}`;
}

function proxyUrl(base, songUrl) {
  return `${base}/audio/proxy?url=${encodeURIComponent(songUrl)}`;
}

function failure(classification, track, message) {
  return {
    classification,
    track: track ? { name: track.name, artist: track.artist } : { name: "", artist: "" },
    message: String(message || "").slice(0, 500),
  };
}

function buildVerifiedCandidate(entry, proxied, songId, track) {
  const { name, artist, album } = entry.candidate;
  const role = track.role ? String(track.role) : "";
  const reason = track.reason ? String(track.reason) : "";
  return {
    provider: "netease",
    name,
    artist,
    ...(album ? { album } : {}),
    track: { name, artist },
    streamUrl: proxied,
    ncmId: songId,
    similarity: entry.similarity,
    cover: entry.song?.al?.picUrl || "",
    durationMs: Number(entry.song?.dt) || 0,
    ...(role ? { role } : {}),
    ...(reason ? { reason } : {}),
  };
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

export async function verifyNcmCandidate(suggestion, options = {}) {
  const base = normalizeBase(options.ncmApiBase);
  const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : fetch;
  const track = suggestionTrack(suggestion);
  if (!track) {
    return { ok: false, failure: failure("no-track", null, "missing track name and artist") };
  }
  const keywords = searchKeywords(track);
  if (!keywords) {
    return { ok: false, failure: failure("no-track", track, "missing search keywords") };
  }

  let searchResp;
  try {
    searchResp = await fetchImpl(searchUrl(base, keywords));
  } catch (error) {
    return { ok: false, failure: failure("no-track", track, `NCM search failed: ${error?.message || error}`) };
  }
  if (!searchResp?.ok) {
    return { ok: false, failure: failure("no-track", track, `NCM search HTTP ${searchResp?.status ?? "error"}`) };
  }

  let searchData;
  try {
    searchData = await searchResp.json();
  } catch {
    return { ok: false, failure: failure("no-track", track, "NCM search response invalid") };
  }

  const songs = Array.isArray(searchData?.result?.songs) ? searchData.result.songs : [];
  if (songs.length === 0) {
    return { ok: false, failure: failure("no-track", track, "no matching NCM track") };
  }

  const candidates = songs
    .map((song) => {
      const candidateName = String(song?.name || "").trim();
      const candidateArtist = (Array.isArray(song?.ar) ? song.ar : [])
        .map((a) => String(a?.name || "").trim())
        .filter(Boolean)
        .join(", ");
      const candidateAlbum = String(song?.al?.name || song?.alia?.[0] || "").trim();
      const score = scoreNcmMatch(track, {
        name: candidateName,
        artist: candidateArtist,
        album: candidateAlbum,
      });
      return {
        song,
        candidate: { name: candidateName, artist: candidateArtist, album: candidateAlbum },
        score,
        similarity: ncmSimilarity(score),
      };
    })
    .filter((entry) => entry.candidate.name)
    .sort((a, b) => (b.score - a.score) || (a.song?.id - b.song?.id))
    .slice(0, MAX_SONG_CANDIDATES);

  let classification = "no-url";
  let lastMessage = "no playable song URL";

  for (const entry of candidates) {
    const songId = entry.song?.id;
    if (songId === undefined || songId === null) continue;

    let urlResp;
    try {
      urlResp = await fetchImpl(songUrlEndpoint(base, songId));
    } catch (error) {
      lastMessage = `song/url failed: ${error?.message || error}`;
      continue;
    }
    if (!urlResp?.ok) {
      lastMessage = `song/url HTTP ${urlResp?.status ?? "error"}`;
      continue;
    }

    let urlData;
    try {
      urlData = await urlResp.json();
    } catch {
      lastMessage = "song/url response invalid";
      continue;
    }
    const songUrl = urlData?.data?.[0]?.url;
    if (!songUrl) {
      lastMessage = "song URL empty (may need login)";
      continue;
    }

    const proxied = proxyUrl(base, songUrl);
    const valid = await validateProxyAudio(proxied, {
      fetchImpl,
      timeoutMs: options.validateTimeoutMs,
    });
    if (!valid) {
      classification = "url-http";
      lastMessage = "NCM proxy audio unavailable";
      continue;
    }

    return {
      ok: true,
      candidate: buildVerifiedCandidate(entry, proxied, songId, track),
    };
  }

  return { ok: false, failure: failure(classification, track, lastMessage) };
}

export async function verifyNcmCandidates(suggestions, options = {}) {
  const list = Array.isArray(suggestions) ? suggestions : [];
  const verified = [];
  const failures = [];
  for (const suggestion of list) {
    const result = await verifyNcmCandidate(suggestion, options);
    if (result.ok) verified.push(result.candidate);
    else failures.push(result.failure);
  }
  return { verified, failures };
}
