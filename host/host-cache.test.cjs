const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const originalStdinOn = process.stdin.on;
process.stdin.on = function noopStdinOn() {
  return process.stdin;
};
const host = require("./host.cjs");
process.stdin.on = originalStdinOn;

test("rejects non-MusicDL stream URLs before writing cache metadata", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "claudefm-cache-"));
  const originalDataDir = process.env.CLAUDEFM_DATA_DIR;
  process.env.CLAUDEFM_DATA_DIR = dataDir;
  try {
    const result = await host.cacheTrackEntry(
      { name: "Old", artist: "Artist" },
      { provider: "netease", streamUrl: "http://localhost:3000/audio/proxy?url=old" }
    );
    assert.equal(result.ok, false);
    assert.equal(result.error, "only MusicDL stream URLs can be cached");
    assert.equal(fs.existsSync(path.join(dataDir, "cache", "index.json")), false);
  } finally {
    if (originalDataDir === undefined) delete process.env.CLAUDEFM_DATA_DIR;
    else process.env.CLAUDEFM_DATA_DIR = originalDataDir;
  }
});

test("cleanup removes legacy track metadata, covers and index entries", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "claudefm-cache-"));
  const originalDataDir = process.env.CLAUDEFM_DATA_DIR;
  process.env.CLAUDEFM_DATA_DIR = dataDir;
  try {
    const tracksDir = path.join(dataDir, "cache", "tracks");
    const coversDir = path.join(dataDir, "cache", "covers");
    fs.mkdirSync(tracksDir, { recursive: true });
    fs.mkdirSync(coversDir, { recursive: true });
    fs.writeFileSync(
      path.join(tracksDir, "legacy.json"),
      JSON.stringify({ provider: "netease", streamUrl: "http://localhost:3000/audio/proxy?url=old" })
    );
    fs.writeFileSync(path.join(coversDir, "legacy.jpg"), "cover");
    fs.writeFileSync(
      path.join(dataDir, "cache", "index.json"),
      JSON.stringify({ "old|artist": { id: "legacy", metaPath: path.join(tracksDir, "legacy.json") } })
    );

    const result = await host.cleanupExpiredCache();
    assert.equal(result.ok, true);
    assert.equal(result.cleaned, 2);
    assert.deepEqual(fs.readdirSync(tracksDir), []);
    assert.deepEqual(fs.readdirSync(coversDir), []);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, "cache", "index.json"), "utf8")), {});
  } finally {
    if (originalDataDir === undefined) delete process.env.CLAUDEFM_DATA_DIR;
    else process.env.CLAUDEFM_DATA_DIR = originalDataDir;
  }
});

test("cleanup preserves valid MusicDL cache entries", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "claudefm-cache-"));
  const originalDataDir = process.env.CLAUDEFM_DATA_DIR;
  process.env.CLAUDEFM_DATA_DIR = dataDir;
  try {
    const tracksDir = path.join(dataDir, "cache", "tracks");
    const coversDir = path.join(dataDir, "cache", "covers");
    fs.mkdirSync(tracksDir, { recursive: true });
    fs.mkdirSync(coversDir, { recursive: true });
    fs.writeFileSync(
      path.join(tracksDir, "valid.json"),
      JSON.stringify({
        provider: "musicdl",
        streamUrl: "http://localhost:3001/audio/proxy?url=valid",
      })
    );
    fs.writeFileSync(path.join(coversDir, "valid.jpg"), "cover");
    fs.writeFileSync(
      path.join(dataDir, "cache", "index.json"),
      JSON.stringify({ "valid|artist": { id: "valid", metaPath: path.join(tracksDir, "valid.json") } })
    );

    const result = await host.cleanupExpiredCache();
    assert.equal(result.ok, true);
    assert.equal(result.cleaned, 0);
    assert.deepEqual(fs.readdirSync(tracksDir), ["valid.json"]);
    assert.deepEqual(fs.readdirSync(coversDir), ["valid.jpg"]);
  } finally {
    if (originalDataDir === undefined) delete process.env.CLAUDEFM_DATA_DIR;
    else process.env.CLAUDEFM_DATA_DIR = originalDataDir;
  }
});
