#!/usr/bin/env node
const { Readable } = require("node:stream");
const { serveNcmApi } = require("NeteaseCloudMusicApi");

const PORT = process.env.NCM_PORT || 3000;

serveNcmApi({ port: PORT, checkVersion: false })
  .then((app) => {
    // 网易云签名地址不能稳定地被扩展页直接播放。把远程地址统一代理到本地，
    // 避免浏览器直接请求签名 CDN 时出现地址过期、跨域或 Referer 校验失败。
    app.get("/audio/proxy", async (req, res) => {
      const target = String(req.query.url || "");
      if (!/^https?:\/\//i.test(target)) {
        res.status(400).send({ code: 400, msg: "invalid audio url" });
        return;
      }
      try {
        const headers = { Range: String(req.headers.range || "bytes=0-") };
        const upstream = await fetch(target, {
          headers: {
            ...headers,
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
            Referer: "https://music.163.com/",
          },
          redirect: "follow",
        });
        if (!upstream.ok && upstream.status !== 206) {
          res.status(upstream.status).send({ code: upstream.status, msg: "audio unavailable" });
          return;
        }
        res.status(upstream.status);
        for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
          const value = upstream.headers.get(name);
          if (value) res.setHeader(name, value);
        }
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
        if (!res.getHeader("content-type")) res.setHeader("Content-Type", "audio/mpeg");
        const body = upstream.body;
        if (body) await new Promise((resolve, reject) => {
          Readable.fromWeb(body).pipe(res);
          res.on("error", reject);
          res.on("close", resolve);
          res.on("finish", resolve);
        });
        else res.end();
      } catch (error) {
        console.error("[NCM API] audio proxy failed:", error);
        if (!res.headersSent) res.status(502).send({ code: 502, msg: "audio proxy failed" });
        else res.end();
      }
    });
    const server = app.server;
    console.log(`[NCM API] listening on http://localhost:${PORT}`);
    process.on("SIGINT", () => {
      console.log("[NCM API] shutting down...");
      server.close();
      process.exit(0);
    });
    process.on("SIGTERM", () => {
      console.log("[NCM API] shutting down...");
      server.close();
      process.exit(0);
    });
  })
  .catch((err) => {
    console.error("[NCM API] failed to start:", err);
    process.exit(1);
  });
