import assert from "node:assert/strict";
import test from "node:test";

import { verifyNcmCandidates } from "./ncm-candidate.js";

const BASE = "http://localhost:3000";

function mockHeaders(map = {}) {
  return {
    get(name) {
      const value = map[String(name).toLowerCase()];
      return value === undefined ? null : value;
    },
  };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: mockHeaders({ "content-type": "application/json" }),
    json: async () => body,
    body: { cancel: async () => {} },
  };
}

function proxyResponse(status, extraHeaders = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: mockHeaders(extraHeaders),
    body: { cancel: async () => {} },
  };
}

function oneSong() {
  return {
    id: 12345,
    name: "Song",
    ar: [{ name: "Artist" }],
    al: { name: "Album", picUrl: "https://cover/12345.jpg" },
    dt: 200000,
  };
}

test("classifies an empty NCM search as no-track", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/cloudsearch")) return jsonResponse({ result: { songs: [] } });
    throw new Error(`unexpected fetch: ${url}`);
  };

  const { verified, failures } = await verifyNcmCandidates(
    [{ name: "Song", artist: "Artist" }],
    { ncmApiBase: BASE, fetchImpl }
  );

  assert.equal(verified.length, 0);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].classification, "no-track");
});

test("classifies an empty song URL as no-url", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/cloudsearch")) {
      return jsonResponse({ result: { songs: [oneSong()] } });
    }
    if (url.includes("/song/url")) return jsonResponse({ data: [{ url: "" }] });
    throw new Error(`unexpected fetch: ${url}`);
  };

  const { verified, failures } = await verifyNcmCandidates(
    [{ name: "Song", artist: "Artist" }],
    { ncmApiBase: BASE, fetchImpl }
  );

  assert.equal(verified.length, 0);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].classification, "no-url");
});

test("classifies a failed proxy status as url-http", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/cloudsearch")) {
      return jsonResponse({ result: { songs: [oneSong()] } });
    }
    if (url.includes("/song/url")) {
      return jsonResponse({ data: [{ url: "https://m701.music.126.net/song.mp3" }] });
    }
    if (url.includes("/audio/proxy")) return proxyResponse(404);
    throw new Error(`unexpected fetch: ${url}`);
  };

  const { verified, failures } = await verifyNcmCandidates(
    [{ name: "Song", artist: "Artist" }],
    { ncmApiBase: BASE, fetchImpl }
  );

  assert.equal(verified.length, 0);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].classification, "url-http");
});

test("classifies a non-audio proxy content type as url-http", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/cloudsearch")) {
      return jsonResponse({ result: { songs: [oneSong()] } });
    }
    if (url.includes("/song/url")) {
      return jsonResponse({ data: [{ url: "https://m701.music.126.net/song.mp3" }] });
    }
    if (url.includes("/audio/proxy")) {
      return proxyResponse(200, { "content-type": "text/html" });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  const { verified, failures } = await verifyNcmCandidates(
    [{ name: "Song", artist: "Artist" }],
    { ncmApiBase: BASE, fetchImpl }
  );

  assert.equal(verified.length, 0);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].classification, "url-http");
});

test("accepts a valid 206 audio proxy as a playable candidate", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/cloudsearch")) {
      return jsonResponse({ result: { songs: [oneSong()] } });
    }
    if (url.includes("/song/url")) {
      return jsonResponse({ data: [{ url: "https://m701.music.126.net/song.mp3" }] });
    }
    if (url.includes("/audio/proxy")) {
      return proxyResponse(206, {
        "content-type": "audio/mpeg",
        "content-range": "bytes 0-31/100000",
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  const { verified, failures } = await verifyNcmCandidates(
    [
      {
        name: "Song",
        artist: "Artist",
        role: "similar",
        reason: "matches the current mood",
      },
    ],
    { ncmApiBase: BASE, fetchImpl }
  );

  assert.equal(failures.length, 0);
  assert.equal(verified.length, 1);
  assert.equal(verified[0].provider, "netease");
  assert.equal(verified[0].track.name, "Song");
  assert.equal(verified[0].track.artist, "Artist");
  assert.equal(verified[0].ncmId, 12345);
  assert.ok(verified[0].streamUrl.startsWith(`${BASE}/audio/proxy?url=`));
  assert.ok(verified[0].similarity > 0);
  assert.equal(verified[0].role, "similar");
  assert.equal(verified[0].reason, "matches the current mood");
});

test("discards a model suggestion without an NCM match instead of queueing it", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/cloudsearch")) {
      const keywords = new URL(url).searchParams.get("keywords");
      if (keywords === "Good GoodArtist") {
        return jsonResponse({ result: { songs: [oneSong()] } });
      }
      return jsonResponse({ result: { songs: [] } });
    }
    if (url.includes("/song/url")) {
      return jsonResponse({ data: [{ url: "https://m701.music.126.net/song.mp3" }] });
    }
    if (url.includes("/audio/proxy")) {
      return proxyResponse(206, {
        "content-type": "audio/mpeg",
        "content-range": "bytes 0-31/100000",
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  const { verified, failures } = await verifyNcmCandidates(
    [
      { name: "Good", artist: "GoodArtist" },
      { name: "Missing", artist: "MissingArtist" },
    ],
    { ncmApiBase: BASE, fetchImpl }
  );

  assert.equal(verified.length, 1);
  assert.equal(verified[0].name, "Song");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].classification, "no-track");
});
