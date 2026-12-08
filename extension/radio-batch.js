// Deterministic, explainable radio batch orchestration.
//
// Pure module with no host/background imports. Consumes verified candidates,
// musicProfileV2, the current queue, the recent 20 tracks, and a dynamic
// exploration ratio, then assigns bounded roles (familiar / similar /
// exploration / closer) and emits an explainable DJ summary and segue.

export const ROLES = Object.freeze([
  "familiar",
  "similar",
  "exploration",
  "closer",
]);

export const DEFAULT_BATCH_SIZE = 5;
export const DEFAULT_EXPLORE_RATIO = 0.3;
export const DEFAULT_SCENE = "relax";

const MAX_BATCH_SIZE = 5;
const EXPLORE_THRESHOLD = 0.4;
const COMFORT_THRESHOLD = 0.1;

const SCENES = new Set([
  "morning",
  "commute",
  "work",
  "night",
  "rain",
  "relax",
  "discover",
]);

const CONTEXT_PLANS = Object.freeze({
  comfort: ["familiar", "familiar", "exploration", "familiar", "familiar"],
  normal: ["familiar", "similar", "exploration", "similar", "closer"],
  explore: ["familiar", "exploration", "exploration", "familiar", "exploration"],
});

const SCENE_LABELS = Object.freeze({
  zh: {
    morning: "清晨",
    commute: "通勤",
    work: "工作",
    night: "夜晚",
    rain: "雨天",
    relax: "放松",
    discover: "探索",
  },
  en: {
    morning: "morning",
    commute: "commute",
    work: "work",
    night: "night",
    rain: "rain",
    relax: "relaxed",
    discover: "discovery",
  },
});

function normalizeName(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(
      /[\s\-_–—·•、，,。.!！?？'"“”‘’()（）【】[\]{}<>《》:：;；/\\|]+/g,
      ""
    );
}

function trackKeyOf(name, artist) {
  const normalizedName = normalizeName(name);
  const normalizedArtist = normalizeName(artist);
  if (!normalizedName && !normalizedArtist) return "";
  return `${normalizedName}|${normalizedArtist}`;
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function clampInt(value, min, max) {
  const number = Number.isFinite(value) ? Math.round(value) : max;
  return Math.min(max, Math.max(min, number));
}

function candidateName(candidate) {
  return candidate?.name ?? candidate?.track?.name ?? "";
}

function candidateArtist(candidate) {
  return candidate?.artist ?? candidate?.track?.artist ?? "";
}

export function classifyContext({
  exploreRatio = DEFAULT_EXPLORE_RATIO,
  scene = DEFAULT_SCENE,
} = {}) {
  if (scene === "discover") return "explore";
  const ratio = clamp01(Number(exploreRatio));
  if (ratio >= EXPLORE_THRESHOLD) return "explore";
  if (ratio <= COMFORT_THRESHOLD) return "comfort";
  return "normal";
}

function trimPlan(base, size, context) {
  if (size === MAX_BATCH_SIZE) return base.slice();
  if (context === "normal") {
    if (size === 4) return ["familiar", "similar", "exploration", "closer"];
    if (size === 3) return ["familiar", "exploration", "closer"];
    if (size === 2) return ["familiar", "closer"];
    return ["familiar"];
  }
  return base.slice(0, size);
}

export function buildSlotPlan({
  exploreRatio = DEFAULT_EXPLORE_RATIO,
  scene = DEFAULT_SCENE,
  size = DEFAULT_BATCH_SIZE,
} = {}) {
  const context = classifyContext({ exploreRatio, scene });
  const length = clampInt(size, 1, MAX_BATCH_SIZE);
  return trimPlan(CONTEXT_PLANS[context], length, context);
}

function sceneLabel(scene, lang) {
  const labels = SCENE_LABELS[lang] || SCENE_LABELS.zh;
  return labels[scene] || (lang === "en" ? "the moment" : "此刻");
}

function buildExplanation(counts, scene, lang) {
  if (lang === "en") {
    const parts = [`${counts.familiar} familiar`];
    if (counts.similar) parts.push(`${counts.similar} similar`);
    parts.push(`${counts.exploration} exploration`);
    return `This batch has ${parts.join(", ")} tracks, tuned to the ${sceneLabel(
      scene,
      "en"
    )} mood.`;
  }
  const parts = [`${counts.familiar} 首熟悉`];
  if (counts.similar) parts.push(`${counts.similar} 首相似`);
  parts.push(`${counts.exploration} 首新探索`);
  return `本批歌单包含${parts.join("、")}，贴合${sceneLabel(scene, "zh")}的氛围。`;
}

function buildSegue(counts, scene, lang) {
  if (lang === "en") {
    if (counts.exploration >= counts.familiar) {
      return `This round leans into new sounds, with a few familiar songs to anchor it — a good fit for the ${sceneLabel(
        scene,
        "en"
      )} mood.`;
    }
    if (counts.similar > 0) {
      return `We'll start with songs you know and love, slide into something close, drop one fresh pick in the middle, and close on a song that fits the ${sceneLabel(
        scene,
        "en"
      )} mood.`;
    }
    return "This round is mostly the sound you already love, with just one new song to keep your ears curious.";
  }
  if (counts.exploration >= counts.familiar) {
    return `这一轮我多带你听点新鲜的声音，中间留几首熟悉的歌垫底，正好贴合${sceneLabel(
      scene,
      "zh"
    )}的氛围。`;
  }
  if (counts.similar > 0) {
    return `先来几首你熟悉和相近的旋律，中间夹一首新鲜尝试，最后用一首贴合${sceneLabel(
      scene,
      "zh"
    )}氛围的歌收尾。`;
  }
  return "这轮基本都是你熟悉的味道，中间只夹一首新歌，换换耳朵。";
}

function affinityOf(artists, artistKey) {
  const value = Number(artists?.[artistKey]);
  return clamp01(value);
}

function roleComparator(role, familiarity) {
  return (left, right) => {
    let delta;
    if (role === "familiar" || role === "similar") {
      delta = right.affinity - left.affinity;
    } else if (role === "exploration") {
      delta = left.affinity - right.affinity;
    } else {
      delta =
        Math.abs(left.affinity - familiarity) -
        Math.abs(right.affinity - familiarity);
    }
    if (delta !== 0) return delta;
    return left.index - right.index;
  };
}

export function buildRadioBatch(input = {}) {
  const lang = input.lang === "en" ? "en" : "zh";
  const profile =
    (input.profile && typeof input.profile === "object"
      ? input.profile
      : input.musicProfileV2 && typeof input.musicProfileV2 === "object"
        ? input.musicProfileV2
        : {});
  const artists =
    profile.artists && typeof profile.artists === "object"
      ? profile.artists
      : {};
  const familiarity = clamp01(Number(profile.familiarity));
  const scene = SCENES.has(input.scene)
    ? input.scene
    : SCENES.has(profile.scene)
      ? profile.scene
      : DEFAULT_SCENE;
  const exploreRatio = Number.isFinite(Number(input.exploreRatio))
    ? Number(input.exploreRatio)
    : DEFAULT_EXPLORE_RATIO;
  const requestedSize = Number.isFinite(Number(input.batchSize))
    ? Number(input.batchSize)
    : DEFAULT_BATCH_SIZE;

  const rejectedArtists = new Set(
    (Array.isArray(input.rejectedArtists) ? input.rejectedArtists : [])
      .map(normalizeName)
      .filter(Boolean)
  );

  const likedTracks = Array.isArray(input.likedTracks) ? input.likedTracks : [];
  const likedKeys = new Set(
    likedTracks
      .map((track) => trackKeyOf(candidateName(track), candidateArtist(track)))
      .filter(Boolean)
  );

  const blockedKeys = new Set();
  for (const list of [input.queue, input.recentTracks]) {
    for (const track of Array.isArray(list) ? list : []) {
      const key = trackKeyOf(candidateName(track), candidateArtist(track));
      if (key && !likedKeys.has(key)) blockedKeys.add(key);
    }
  }

  const seen = new Set();
  const pool = [];
  for (const [index, candidate] of (
    Array.isArray(input.candidates) ? input.candidates : []
  ).entries()) {
    if (!candidate || typeof candidate !== "object") continue;
    const name = String(candidateName(candidate) || "").trim();
    const artist = String(candidateArtist(candidate) || "").trim();
    if (!name || !artist) continue;
    const artistKey = normalizeName(artist);
    if (!artistKey || rejectedArtists.has(artistKey)) continue;
    const key = trackKeyOf(name, artist);
    if (!key || blockedKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    pool.push({
      candidate,
      name,
      artist,
      artistKey,
      key,
      index,
      affinity: affinityOf(artists, artistKey),
    });
  }

  const plan = buildSlotPlan({
    exploreRatio,
    scene,
    size: Math.min(clampInt(requestedSize, 1, MAX_BATCH_SIZE), pool.length),
  });

  const remaining = pool.slice();
  const play = [];
  for (const role of plan) {
    if (!remaining.length) break;
    remaining.sort(roleComparator(role, familiarity));
    const picked = remaining.shift();
    play.push({ ...picked.candidate, role });
  }

  const counts = { familiar: 0, similar: 0, exploration: 0, closer: 0 };
  for (const item of play) {
    counts[item.role] = (counts[item.role] || 0) + 1;
  }

  const batchSummary = {
    familiar: counts.familiar,
    similar: counts.similar,
    exploration: counts.exploration,
    explanation: buildExplanation(counts, scene, lang),
  };

  return {
    play,
    batchSummary,
    segue: buildSegue(counts, scene, lang),
  };
}
