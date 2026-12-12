export const DECAY = 0.92;
export const RECENT_EXPOSURE_CAP = 20;

const SKIP_THRESHOLD_MS = 10000;
const SCORE_NEUTRAL = 0.5;
const SCORE_SATURATION = 3;
const DEFAULT_DISCOVERY = 0.3;
const DEFAULT_SCENE = "relax";

export const SIGNAL_WEIGHTS = Object.freeze({
  explicitLike: 3,
  completion: 2,
  noImmediateSkip: 1,
  explicitDislike: -3,
  skipWithin10Seconds: -2,
  repeatPlay: 2,
  recommendedNeverPlayed: -1,
});

export const SCENES = Object.freeze(
  new Set(["morning", "commute", "work", "night", "rain", "relax", "discover"])
);

const TEMPO_TOKEN_RULES = [
  { bucket: "slow", pattern: /慢|舒缓|空灵|轻柔/u },
  { bucket: "fast", pattern: /快/u },
  { bucket: "medium", pattern: /中/u },
];

function normalizeName(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/[\s\-_–—·•、，,。.!！?？'"“”‘’()（）【】[\]{}<>《》:：;；/\\|]+/g, "");
}

function trackKey(name, artist) {
  const normalizedName = normalizeName(name);
  const normalizedArtist = normalizeName(artist);
  if (!normalizedName && !normalizedArtist) return "";
  return `${normalizedName}|${normalizedArtist}`;
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function freshScore(weights) {
  if (!Array.isArray(weights) || weights.length === 0) return 0;
  const raw = weights.reduce((sum, weight) => sum + Number(weight), 0);
  return clamp01(SCORE_NEUTRAL + raw / (2 * SCORE_SATURATION));
}

function mergeScore(previous, fresh) {
  if (!Number.isFinite(previous)) return clamp01(fresh);
  return clamp01(DECAY * previous + (1 - DECAY) * fresh);
}

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function safeTracks(value) {
  return Array.isArray(value) ? value : [];
}

function addWeight(weights, key, weight) {
  if (!key) return;
  if (!weights[key]) weights[key] = [];
  weights[key].push(weight);
}

function artistOf(track) {
  return normalizeName(track?.artist);
}

function artistFromVoteKey(key) {
  const parts = String(key || "").split("|");
  if (parts.length < 2) return "";
  return normalizeName(parts[1]);
}

function tokenizeLabel(value) {
  return String(value || "")
    .split(/[、/，,；;|｜]+/u)
    .map((token) => String(token || "").trim())
    .filter((token) => token && !/^(无|暂无|空|none|n\/a)$/iu.test(token));
}

export function parseMemoryPreferences(content) {
  const result = {
    likedGenres: [],
    dislikedGenres: [],
    likedArtists: [],
    dislikedArtists: [],
    likedTempo: [],
    dislikedTempo: [],
  };

  for (const rawLine of String(content || "").split(/\r?\n/g)) {
    const line = String(rawLine || "").trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.search(/[：:]/u);
    if (colon < 0) continue;

    const label = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!label || !value) continue;

    const dislike = /排斥|不喜欢/u.test(label);
    const like = /偏好|喜欢/u.test(label);
    if (!like && !dislike) continue;

    const bucket = /歌手/u.test(label)
      ? "artists"
      : /节奏/u.test(label)
        ? "tempo"
        : "genres";
    const tokens = tokenizeLabel(value);
    const polarity = dislike ? "disliked" : "liked";

    for (const token of tokens) {
      if (bucket === "artists") {
        result[`${polarity}Artists`].push(token);
      } else if (bucket === "tempo") {
        result[`${polarity}Tempo`].push(token);
      } else {
        result[`${polarity}Genres`].push(token);
      }
    }
  }

  return result;
}

export function parseListExposure(content) {
  const tracks = [];
  for (const rawLine of String(content || "").split(/\r?\n/g)) {
    const line = String(rawLine || "").trim();
    if (!line || line.startsWith("#")) continue;

    let name = "";
    let artist = "";
    const bullet = line.match(/^\s*-\s*(.+?)\s*[-–—]\s*(.+?)\s*$/u);
    if (bullet) {
      name = bullet[1].trim();
      artist = bullet[2].trim();
    } else {
      const parts = line
        .split(/[,\t|]+/u)
        .map((part) => String(part || "").trim())
        .filter(Boolean);
      if (parts.length < 2) continue;
      name = parts[0];
      artist = parts[1];
    }

    if (!name || !artist) continue;
    const key = trackKey(name, artist);
    if (!key) continue;
    tracks.push({ name, artist, key });
  }

  const recommendationCounts = {};
  for (const track of tracks) {
    recommendationCounts[track.key] = (recommendationCounts[track.key] || 0) + 1;
  }

  const recentKeys = new Set();
  const recentTracks = [];
  for (const track of tracks) {
    if (recentTracks.length >= RECENT_EXPOSURE_CAP) break;
    if (recentKeys.has(track.key)) continue;
    recentKeys.add(track.key);
    recentTracks.push({ name: track.name, artist: track.artist });
  }

  return { recentTracks, recommendationCounts, total: tracks.length };
}

function collectArtistWeights(input, memory, exposure) {
  const weights = {};
  const votes = safeObject(input.votes);
  const feedback = safeObject(input.feedback);

  for (const [key, value] of Object.entries(votes)) {
    const vote = Number(value);
    const artist = artistFromVoteKey(key);
    if (!artist) continue;
    if (vote === 1) addWeight(weights, artist, SIGNAL_WEIGHTS.explicitLike);
    else if (vote === -1) addWeight(weights, artist, SIGNAL_WEIGHTS.explicitDislike);
  }

  for (const track of safeTracks(feedback.likedTracks)) {
    addWeight(weights, artistOf(track), SIGNAL_WEIGHTS.explicitLike);
  }
  for (const track of safeTracks(feedback.dislikedTracks)) {
    addWeight(weights, artistOf(track), SIGNAL_WEIGHTS.explicitDislike);
  }
  for (const track of safeTracks(feedback.completedTracks)) {
    addWeight(weights, artistOf(track), SIGNAL_WEIGHTS.completion);
  }
  for (const track of safeTracks(feedback.skippedTracks)) {
    const listenedMs = Number(track?.listenedMs);
    const weight = Number.isFinite(listenedMs) && listenedMs < SKIP_THRESHOLD_MS
      ? SIGNAL_WEIGHTS.skipWithin10Seconds
      : SIGNAL_WEIGHTS.noImmediateSkip;
    addWeight(weights, artistOf(track), weight);
  }

  for (const artist of memory.likedArtists) {
    addWeight(weights, normalizeName(artist), SIGNAL_WEIGHTS.explicitLike);
  }
  for (const artist of memory.dislikedArtists) {
    addWeight(weights, normalizeName(artist), SIGNAL_WEIGHTS.explicitDislike);
  }

  const playedKeys = new Set();
  for (const track of safeTracks(feedback.completedTracks)) {
    const key = trackKey(track?.name, track?.artist);
    if (key) playedKeys.add(key);
  }
  for (const track of safeTracks(feedback.skippedTracks)) {
    const key = trackKey(track?.name, track?.artist);
    if (key) playedKeys.add(key);
  }
  for (const track of safeTracks(feedback.recentTracks)) {
    const key = trackKey(track?.name, track?.artist);
    if (key) playedKeys.add(key);
  }
  for (const key of Object.keys(votes)) {
    if (Number(votes[key]) === 1 || Number(votes[key]) === -1) playedKeys.add(key);
  }

  for (const [key, count] of Object.entries(exposure.recommendationCounts)) {
    if (count < 2) continue;
    const parts = String(key).split("|");
    if (parts.length < 2) continue;
    const artist = normalizeName(parts[1]);
    if (!artist) continue;
    if (playedKeys.has(key)) addWeight(weights, artist, SIGNAL_WEIGHTS.repeatPlay);
    else addWeight(weights, artist, SIGNAL_WEIGHTS.recommendedNeverPlayed);
  }

  return weights;
}

function collectGenreWeights(memory) {
  const weights = {};
  for (const genre of memory.likedGenres) {
    addWeight(weights, normalizeName(genre), SIGNAL_WEIGHTS.explicitLike);
  }
  for (const genre of memory.dislikedGenres) {
    addWeight(weights, normalizeName(genre), SIGNAL_WEIGHTS.explicitDislike);
  }
  return weights;
}

function tempoBucket(token) {
  const value = String(token || "");
  for (const rule of TEMPO_TOKEN_RULES) {
    if (rule.pattern.test(value)) return rule.bucket;
  }
  return "";
}

function collectTempoWeights(memory) {
  const weights = { slow: [], medium: [], fast: [] };
  for (const token of memory.likedTempo) {
    const bucket = tempoBucket(token);
    if (bucket) weights[bucket].push(SIGNAL_WEIGHTS.explicitLike);
  }
  for (const token of memory.dislikedTempo) {
    const bucket = tempoBucket(token);
    if (bucket) weights[bucket].push(SIGNAL_WEIGHTS.explicitDislike);
  }
  return weights;
}

function buildScoreMap(freshWeights, previousScores) {
  const prev = safeObject(previousScores);
  const keys = new Set([...Object.keys(freshWeights), ...Object.keys(prev)]);
  const scores = {};
  for (const key of keys) {
    const weights = freshWeights[key];
    const previous = prev[key];
    if (Array.isArray(weights) && weights.length) {
      scores[key] = previous === undefined
        ? freshScore(weights)
        : mergeScore(previous, freshScore(weights));
    } else if (previous !== undefined) {
      scores[key] = previous;
    }
  }
  return scores;
}

function meanOf(scores) {
  const values = Object.values(scores).map(Number);
  if (!values.length) return 0;
  return clamp01(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function countSignals(artistWeights) {
  const counts = {
    explicitLike: 0,
    completion: 0,
    noImmediateSkip: 0,
    explicitDislike: 0,
    skipWithin10Seconds: 0,
    repeatPlay: 0,
    recommendedNeverPlayed: 0,
  };
  for (const weights of Object.values(artistWeights)) {
    for (const weight of weights) {
      if (weight === SIGNAL_WEIGHTS.explicitLike) counts.explicitLike += 1;
      else if (weight === SIGNAL_WEIGHTS.completion) counts.completion += 1;
      else if (weight === SIGNAL_WEIGHTS.noImmediateSkip) counts.noImmediateSkip += 1;
      else if (weight === SIGNAL_WEIGHTS.explicitDislike) counts.explicitDislike += 1;
      else if (weight === SIGNAL_WEIGHTS.skipWithin10Seconds) counts.skipWithin10Seconds += 1;
      else if (weight === SIGNAL_WEIGHTS.repeatPlay) counts.repeatPlay += 1;
      else if (weight === SIGNAL_WEIGHTS.recommendedNeverPlayed) counts.recommendedNeverPlayed += 1;
    }
  }
  return counts;
}

export function buildMusicProfile(input = {}) {
  const memory = parseMemoryPreferences(input.memoryContent);
  const exposure = parseListExposure(input.listContent);
  const previous = input.previous && typeof input.previous === "object" ? input.previous : null;

  const artistWeights = collectArtistWeights(input, memory, exposure);
  const genreWeights = collectGenreWeights(memory);
  const tempoWeights = collectTempoWeights(memory);

  const artists = buildScoreMap(artistWeights, previous?.artists);
  const genres = buildScoreMap(genreWeights, previous?.genres);
  const tempoScores = buildScoreMap(tempoWeights, previous?.tempo);
  const tempo = {
    slow: tempoScores.slow ?? 0,
    medium: tempoScores.medium ?? 0,
    fast: tempoScores.fast ?? 0,
  };

  const familiarity = meanOf(artists);
  const discovery = Object.keys(artists).length
    ? clamp01(1 - familiarity)
    : DEFAULT_DISCOVERY;
  const energy = clamp01(0.2 * tempo.slow + 0.5 * tempo.medium + 1 * tempo.fast);
  const scene = SCENES.has(input.scene) ? input.scene : DEFAULT_SCENE;
  const updatedAt = Number.isFinite(input.now) ? input.now : Date.now();

  const signalCounts = countSignals(artistWeights);
  const memorySignals =
    memory.likedGenres.length +
    memory.dislikedGenres.length +
    memory.likedArtists.length +
    memory.dislikedArtists.length +
    memory.likedTempo.length +
    memory.dislikedTempo.length;

  return {
    version: 2,
    genres,
    artists,
    tempo,
    energy,
    familiarity,
    discovery,
    scene,
    updatedAt,
    sourceCounts: {
      ...signalCounts,
      recentExposure: exposure.recentTracks.length,
      memorySignals,
      profileSummaryPresent: String(input.profileSummary || "").trim() ? 1 : 0,
    },
  };
}
