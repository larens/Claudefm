const MAX_FEEDBACK_ITEMS = 100;
const MAX_RECENT_ITEMS = 100;
const ARTIST_BLOCK_SCORE = -2;
const DEFAULT_EXPLORE_RATIO = 0.3;
const GENERATIVE_RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
const EXPLORE_RATIO_MIN = 0;
const EXPLORE_RATIO_MAX = 0.5;
const DISCOVER_SCENE_RATIO = 0.45;
const EXPLORE_COMPLETION_DELTA = 0.05;
const EXPLORE_SKIP_DELTA = -0.1;
const EXPLORE_LIKE_DELTA = 0.1;
const EXPLORE_DISLIKE_DELTA = -0.2;
const RADIO_POLICY_ROLES = new Set(["familiar", "similar", "exploration", "closer"]);

export function effectiveMusicMode({ configuredMode, lastGenerativeFailureAt } = {}) {
  const mode = String(configuredMode || "netease");
  if (mode !== "generative") return "netease";
  const failedAt = Number(lastGenerativeFailureAt);
  if (!Number.isFinite(failedAt) || failedAt <= 0) return "generative";
  if (Date.now() - failedAt < GENERATIVE_RECOVERY_WINDOW_MS) return "netease";
  return "generative";
}

function normalizeTrack(track) {
  if (!track || typeof track !== "object") return null;
  const name = String(track.name || "").trim();
  const artist = String(track.artist || "").trim();
  return name && artist ? { name, artist } : null;
}

function normalizeVoteKey(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/[\s\-_–—·•、，,。.!！?？'"“”‘’()（）【】[\]{}<>《》:：;；/\\|]+/g, "");
}

function trackKey(track) {
  return `${normalizeVoteKey(track?.name)}|${normalizeVoteKey(track?.artist)}`;
}

function artistKey(track) {
  return normalizeVoteKey(track?.artist);
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function clampExploreRatio(value) {
  if (!Number.isFinite(value)) return DEFAULT_EXPLORE_RATIO;
  const clamped = Math.min(EXPLORE_RATIO_MAX, Math.max(EXPLORE_RATIO_MIN, value));
  return Math.round(clamped * 100) / 100;
}

function nonNegativeSeconds(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function normalizePolicyRole(value) {
  const role = String(value || "").toLowerCase().trim();
  return RADIO_POLICY_ROLES.has(role) ? role : "";
}

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function pushUnique(items, track, limit) {
  const key = trackKey(track);
  const existing = items.findIndex((item) => trackKey(item) === key);
  if (existing >= 0) items.splice(existing, 1);
  items.push(track);
  if (items.length > limit) items.splice(0, items.length - limit);
}

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function feedbackState(input) {
  const state = input && typeof input === "object" ? input : {};
  return {
    completed: safeArray(state.completed),
    skipped: safeArray(state.skipped),
    recent: safeArray(state.recent),
  };
}

export function recordPlaybackFeedback(currentState, event) {
  const state = feedbackState(currentState);
  const track = normalizeTrack(event?.track);
  if (!track) return state;

  const at = Number.isFinite(event?.at) ? event.at : Date.now();
  if (event?.type === "completed") {
    pushUnique(
      state.completed,
      { ...track, at },
      MAX_FEEDBACK_ITEMS
    );
    pushUnique(state.recent, track, MAX_RECENT_ITEMS);
    return state;
  }

  if (event?.type === "skipped") {
    pushUnique(
      state.skipped,
      {
        ...track,
        at,
        listenedMs: Number.isFinite(event?.listenedMs)
          ? Math.max(0, event.listenedMs)
          : 0,
      },
      MAX_FEEDBACK_ITEMS
    );
    pushUnique(state.recent, track, MAX_RECENT_ITEMS);
  }

  return state;
}

export function buildRecommendationFeedback(currentState, votes = {}) {
  const state = feedbackState(currentState);
  const likedTracks = [];
  const dislikedTracks = [];
  const voteMap = votes && typeof votes === "object" ? votes : {};

  Object.entries(voteMap).forEach(([key, value]) => {
    const vote = Number(value);
    if (vote !== 1 && vote !== -1) return;
    const parts = String(key || "").split("|");
    if (parts.length < 2) return;
    const track = {
      name: String(parts[0] || "").trim(),
      artist: String(parts[1] || "").trim(),
    };
    if (!track.name || !track.artist) return;
    if (vote === 1) pushUnique(likedTracks, track, 50);
    else pushUnique(dislikedTracks, track, 50);
  });

  return {
    likedTracks,
    dislikedTracks,
    recentTracks: state.recent.slice(-20).map(normalizeTrack).filter(Boolean),
    recentCompletedTracks: state.completed
      .slice(-20)
      .map(normalizeTrack)
      .filter(Boolean),
    recentSkippedTracks: state.skipped
      .slice(-20)
      .map(normalizeTrack)
      .filter(Boolean),
  };
}

function addArtistScores(scores, tracks, delta) {
  safeArray(tracks).forEach((track) => {
    const key = artistKey(track);
    if (!key) return;
    scores.set(key, (scores.get(key) || 0) + delta);
  });
}

export function buildArtistAffinity({
  completedTracks = [],
  skippedTracks = [],
  likedTracks = [],
  dislikedTracks = [],
} = {}) {
  const scores = new Map();
  addArtistScores(scores, likedTracks, 2);
  addArtistScores(scores, completedTracks, 1);
  addArtistScores(scores, skippedTracks, -1);
  addArtistScores(scores, dislikedTracks, -2);

  const familiarArtists = new Set();
  const rejectedArtists = new Set();
  scores.forEach((score, key) => {
    if (score >= 1) familiarArtists.add(key);
    if (score <= ARTIST_BLOCK_SCORE) rejectedArtists.add(key);
  });

  return {
    score(track) {
      return scores.get(artistKey(track)) || 0;
    },
    familiarArtists,
    rejectedArtists,
    size: scores.size,
  };
}

export function buildProfileConstraints(profile) {
  const source = safeObject(profile);

  const artists = {};
  for (const [key, value] of Object.entries(safeObject(source.artists))) {
    const normalized = normalizeVoteKey(key);
    if (!normalized) continue;
    artists[normalized] = clamp01(Number(value));
  }

  const genres = {};
  for (const [key, value] of Object.entries(safeObject(source.genres))) {
    const normalized = normalizeVoteKey(key);
    if (!normalized) continue;
    genres[normalized] = clamp01(Number(value));
  }

  const tempo = safeObject(source.tempo);

  return {
    hard: {
      // musicProfileV2 carries bounded affinity scores only; it does not
      // encode which artists were explicitly disliked. Hard filtering stays
      // owned by trackVotesV1 and playbackFeedbackV1.
      rejectedArtistKeys: new Set(),
    },
    soft: {
      artists,
      genres,
      tempo: {
        slow: clamp01(Number(tempo.slow)),
        medium: clamp01(Number(tempo.medium)),
        fast: clamp01(Number(tempo.fast)),
      },
      energy: clamp01(Number(source.energy)),
      familiarity: clamp01(Number(source.familiarity)),
      discovery: clamp01(Number(source.discovery)),
      scene: typeof source.scene === "string" ? source.scene : "",
      artistScore(track) {
        const key = artistKey(track);
        return key ? artists[key] ?? 0 : 0;
      },
    },
  };
}

export function buildRadioPolicy(input = {}) {
  const previous = safeObject(input.previous);
  const scene = typeof input.scene === "string" ? input.scene : "";

  let ratio;
  if (Number.isFinite(Number(previous.explorationRatio))) {
    ratio = Number(previous.explorationRatio);
  } else if (scene === "discover") {
    ratio = DISCOVER_SCENE_RATIO;
  } else {
    ratio = DEFAULT_EXPLORE_RATIO;
  }

  const seconds = {
    played: nonNegativeSeconds(previous.playedSeconds),
    completed: nonNegativeSeconds(previous.completedSeconds),
    skipped: nonNegativeSeconds(previous.skippedSeconds),
  };

  const roles = {};
  for (const [role, stats] of Object.entries(safeObject(previous.roles))) {
    const normalized = normalizePolicyRole(role);
    if (!normalized || !stats || typeof stats !== "object") continue;
    roles[normalized] = {
      played: nonNegativeSeconds(stats.played),
      completed: nonNegativeSeconds(stats.completed),
      skipped: nonNegativeSeconds(stats.skipped),
    };
  }

  const events = Array.isArray(input.events)
    ? input.events
    : input.event && typeof input.event === "object"
      ? [input.event]
      : [];

  let updatedAt = Number.isFinite(Number(previous.updatedAt))
    ? Number(previous.updatedAt)
    : 0;

  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const type = String(event.type || "");
    const playedSeconds = nonNegativeSeconds(event.playedSeconds);
    const role = normalizePolicyRole(event.role);

    if (type === "completed") {
      ratio += EXPLORE_COMPLETION_DELTA;
      seconds.played += playedSeconds;
      seconds.completed += playedSeconds;
      if (role) {
        roles[role] = roles[role] || { played: 0, completed: 0, skipped: 0 };
        roles[role].played += playedSeconds;
        roles[role].completed += playedSeconds;
      }
    } else if (type === "skipped") {
      ratio += EXPLORE_SKIP_DELTA;
      seconds.played += playedSeconds;
      seconds.skipped += playedSeconds;
      if (role) {
        roles[role] = roles[role] || { played: 0, completed: 0, skipped: 0 };
        roles[role].played += playedSeconds;
        roles[role].skipped += playedSeconds;
      }
    } else if (type === "liked") {
      ratio += EXPLORE_LIKE_DELTA;
    } else if (type === "disliked") {
      ratio += EXPLORE_DISLIKE_DELTA;
    }

    const at = Number(event.at);
    if (Number.isFinite(at) && at > 0) updatedAt = at;
  }

  return {
    explorationRatio: clampExploreRatio(ratio),
    playedSeconds: seconds.played,
    completedSeconds: seconds.completed,
    skippedSeconds: seconds.skipped,
    roles,
    updatedAt: updatedAt || Date.now(),
    scene,
  };
}

function rankForExploration(tracks, affinity, exploreRatio, profileConstraints = null) {
  const list = safeArray(tracks);
  if (list.length < 2) return list;
  const hasAffinity = Boolean(affinity && affinity.size);
  const hasSoft = Boolean(profileConstraints && Object.keys(profileConstraints.soft.artists).length);
  if (!hasAffinity && !hasSoft) return list;

  const familiar = [];
  const exploration = [];
  list.forEach((track, index) => {
    const score = hasAffinity ? affinity.score(track) : 0;
    const soft = hasSoft ? profileConstraints.soft.artistScore(track) : 0;
    const item = { track, score, soft, index };
    if (hasAffinity && score > 0) familiar.push(item);
    else exploration.push(item);
  });
  if (!familiar.length || !exploration.length) {
    if (!hasSoft) return list;
    const bucket = familiar.length ? familiar : exploration;
    bucket.sort((a, b) => (b.soft - a.soft) || (a.index - b.index));
    return bucket.map((item) => item.track);
  }

  familiar.sort((a, b) => (b.score - a.score) || (b.soft - a.soft) || (a.index - b.index));
  exploration.sort((a, b) => (b.soft - a.soft) || (a.index - b.index));
  const ratio = Math.min(0.5, Math.max(0, Number(exploreRatio)));
  const plannedExploration = Math.max(
    1,
    Math.min(exploration.length, Math.round(list.length * ratio))
  );
  const ranked = [];
  let familiarIndex = 0;
  let explorationIndex = 0;
  let explorationUsed = 0;

  for (let index = 0; index < list.length; index++) {
    const targetExploration = Math.round(((index + 1) / list.length) * plannedExploration);
    const wantExploration =
      explorationUsed < plannedExploration && targetExploration > explorationUsed;
    if (wantExploration) {
      ranked.push(exploration[explorationIndex++].track);
      explorationUsed += 1;
    } else if (familiarIndex < familiar.length) {
      ranked.push(familiar[familiarIndex++].track);
    } else if (explorationIndex < exploration.length) {
      ranked.push(exploration[explorationIndex++].track);
    }
  }
  return ranked;
}

export function applyRecommendationFilter(
  tracks,
  {
    votes = {},
    recentTracks = [],
    queuedTracks = [],
    completedTracks = [],
    skippedTracks = [],
    likedTracks = [],
    dislikedTracks = [],
    exploreRatio = DEFAULT_EXPLORE_RATIO,
    musicProfileV2 = null,
  } = {}
) {
  const voteMap = votes && typeof votes === "object" ? votes : {};
  const recentKeys = new Set(safeArray(recentTracks).map(trackKey));
  const queuedKeys = new Set(safeArray(queuedTracks).map(trackKey));
  const dislikedKeys = new Set();
  const likedKeys = new Set(safeArray(likedTracks).map(trackKey));
  const affinity = buildArtistAffinity({
    completedTracks,
    skippedTracks,
    likedTracks,
    dislikedTracks,
  });

  Object.entries(voteMap).forEach(([key, value]) => {
    if (Number(value) !== -1) return;
    const parts = String(key || "").split("|");
    if (parts.length < 2) return;
    dislikedKeys.add(key);
  });

  const seen = new Set();
  const filtered = safeArray(tracks).filter((track) => {
    const normalized = normalizeTrack(track);
    if (!normalized) return false;
    const key = trackKey(normalized);
    if (seen.has(key)) return false;
    if (Number(voteMap[key]) === -1) return false;
    if (dislikedKeys.has(key)) return false;
    if (affinity.rejectedArtists.has(artistKey(normalized))) return false;
    if (queuedKeys.has(key)) return false;
    if (recentKeys.has(key) && !likedKeys.has(key)) return false;
    seen.add(key);
    return true;
  });

  const profileConstraints = musicProfileV2 ? buildProfileConstraints(musicProfileV2) : null;
  return rankForExploration(filtered, affinity, exploreRatio, profileConstraints);
}

export function buildFeedbackSummary(feedback) {
  const completed = safeArray(feedback?.recentCompletedTracks)
    .map(normalizeTrack)
    .filter(Boolean)
    .slice(0, 5);
  const skipped = safeArray(feedback?.recentSkippedTracks)
    .map(normalizeTrack)
    .filter(Boolean)
    .slice(0, 5);

  if (!completed.length && !skipped.length) return "";
  const lines = [];
  if (completed.length) {
    lines.push(`Completed: ${completed.map((track) => `${track.name} - ${track.artist}`).join(", ")}`);
  }
  if (skipped.length) {
    lines.push(`Skipped: ${skipped.map((track) => `${track.name} - ${track.artist}`).join(", ")}`);
  }
  return lines.join("\n");
}
