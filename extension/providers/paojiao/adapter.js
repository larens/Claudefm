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

async function resolveTrack(track) {
  const name = String(track?.name || track?.query || "").trim();
  const artist = String(track?.artist || "").trim();
  console.log("[musicdl adapter] resolveTrack", { name, artist });
  if (!name) return null;

  try {
    const { preferences } = await chrome.storage.local.get("preferences");
    const musicdlBase = String(preferences?.musicdlApiBase || "http://localhost:3001").replace(/\/+$/, "");

    const query = [name, artist].filter(Boolean).join(" ");
    const searchUrl = `${musicdlBase}/search?keyword=${encodeURIComponent(query)}`;
    console.log("[musicdl adapter] search URL", searchUrl);

    const resp = await fetch(searchUrl);
    if (!resp.ok) { console.log("[musicdl adapter] search failed", resp.status); return null; }
    const data = await resp.json();
    const songs = Array.isArray(data?.results) ? data.results : [];
    if (!songs?.length) { console.log("[musicdl adapter] no results"); return null; }

    let bestResult = null;
    let bestScore = -1;
    let bestStreamUrl = null;

    for (const s of songs) {
      const candidateName = s.song_name || s.name || "";
      const candidateArtist = s.singers || s.artist || "";
      const candidate = { name: candidateName, artist: candidateArtist };
      const score = scoreResolvedTrack({ name, artist }, candidate);
      console.log("[musicdl adapter] match", {
        source: s.source,
        score,
        resolvedName: candidateName,
        resolvedArtist: candidateArtist,
      });

      if (score > bestScore) {
        bestScore = score;
        bestStreamUrl = s.streamUrl || "";
        bestResult = {
          provider: String(s.source || "musicdl").replace(/MusicClient$/, "").toLowerCase(),
          track: candidate,
          durationMs: Number(s.duration_s) > 0 ? Math.round(Number(s.duration_s) * 1000) : 0,
          cover: s.cover_url || s.cover || "",
        };
      }

      if (score >= 18) break;
    }

    if (!bestStreamUrl || !bestResult) return null;
    bestResult.streamUrl = `${musicdlBase}/audio/proxy?url=${encodeURIComponent(bestStreamUrl)}`;
    return bestResult;
  } catch (e) {
    console.error("[musicdl adapter] error", e);
    return null;
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== "paojiao.resolveTrack") return undefined;

  resolveTrack(msg.track)
    .then((result) => sendResponse(result ?? null))
    .catch((error) => {
      console.error("[musicdl adapter] message resolve failed", error);
      sendResponse(null);
    });

  return true;
});

window.resolveTrackFromPaojiao = resolveTrack;
