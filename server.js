// Wavey chps relay — Wisp server + static host in one process.
// Deploy this folder to Render (free web service works), Railway, Fly or a VPS.
//
// It does three jobs:
//   1. serves the proxy files in ./public over HTTPS
//   2. runs the Wisp endpoint at /wisp/ (WebSocket upgrade)
//   3. (optional) runs a same-origin YouTube download endpoint at /api/yt-download
//      that uses yt-dlp + ffmpeg to produce a merged H.264 MP4 (like ytgot).
//
// Because it serves both, the proxy is same-origin with its relay: no CORS
// and no cross-site WebSocket issues. It deliberately sends no COOP/COEP, so
// the Games/GBA/AI iframes can embed third-party pages normally.
//
// You can still upload ./public to GitHub Pages and use this only as a relay:
// put wss://<your-app>.onrender.com/wisp/ in Wavey chps → Settings → Tunnel.

import http from "node:http";
import { readFile, stat, readdir, rm, mkdtemp } from "node:fs/promises";
import { createReadStream, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "public");
const PORT = Number(process.env.PORT) || 8080;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
};

function headersFor(file) {
  const h = {
    "access-control-allow-origin": "*",
  };
  const ext = path.extname(file).toLowerCase();
  h["content-type"] = MIME[ext] || "application/octet-stream";
  h["cache-control"] = /(^|\/)(sw\.js|index\.html|app\.js)$/.test(file)
    ? "no-cache"
    : ext === ".wasm" || ext === ".js" || ext === ".mjs"
      ? "public, max-age=3600"
      : "public, max-age=86400";
  return h;
}

// ---- Optional YouTube downloader (yt-dlp + ffmpeg) ----
// Produces a merged H.264 MP4 that plays in every player, like ytgot.
// Only works when yt-dlp and ffmpeg are installed on the host (see Dockerfile).
const YT_CACHE = new Map(); // key -> { dir, file, expires }
const YT_CACHE_TTL = 10 * 60 * 1000;

function hasBin(name) {
  const args = name === "ffmpeg" ? ["-version"] : ["--version"];
  return new Promise((resolve) => {
    const p = spawn(name, args, { stdio: "ignore" });
    p.on("error", () => resolve(false));
    p.on("exit", (c) => resolve(c === 0));
  });
}

async function ytAvailable() {
  return (await hasBin("yt-dlp")) && (await hasBin("ffmpeg"));
}

async function ytDownload(videoId, quality) {
  const key = videoId + ":" + quality;
  const cached = YT_CACHE.get(key);
  if (cached && cached.expires > Date.now() && existsSync(cached.file)) {
    return cached;
  }
  // evict expired
  if (cached) {
    YT_CACHE.delete(key);
    rm(cached.dir, { recursive: true, force: true }).catch(() => {});
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "ytdl-"));
  const outTemplate = path.join(dir, "out.%(ext)s");
  const h = quality;
  const args = [
    "--js-runtimes", "node",
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "-f", `bv*[vcodec^=avc1][height<=${h}]+ba[acodec^=mp4a]/best[height<=${h}][ext=mp4]/best[height<=${h}]`,
    "--merge-output-format", "mp4",
    "-o", outTemplate,
    "https://www.youtube.com/watch?v=" + videoId,
  ];
  await new Promise((resolve, reject) => {
    const p = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err += d.toString(); });
    const timer = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} reject(new Error("timeout")); }, 180000);
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error((err || "yt-dlp failed").slice(-500)));
    });
  });
  const files = await readdir(dir);
  const mp4 = files.find((f) => f.toLowerCase().endsWith(".mp4")) || files[0];
  if (!mp4) throw new Error("no output file");
  const file = path.join(dir, mp4);
  const entry = { dir, file, expires: Date.now() + YT_CACHE_TTL };
  YT_CACHE.set(key, entry);
  return entry;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://localhost");

    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, wisp: "/wisp/" }));
      return;
    }

    if (url.pathname === "/api/yt-available") {
      const ok = await ytAvailable();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok, ffmpeg: ok }));
      return;
    }

    if (url.pathname === "/api/yt-download") {
      const videoId = url.searchParams.get("videoId") || "";
      const quality = url.searchParams.get("quality") || "720";
      if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
        res.writeHead(400, { "content-type": "text/plain" }).end("bad videoId");
        return;
      }
      if (!["360", "720", "1080"].includes(quality)) {
        res.writeHead(400, { "content-type": "text/plain" }).end("bad quality");
        return;
      }
      if (!(await ytAvailable())) {
        res.writeHead(503, { "content-type": "text/plain" }).end("yt-dlp/ffmpeg not installed");
        return;
      }
      let entry;
      try {
        entry = await ytDownload(videoId, quality);
      } catch (e) {
        res.writeHead(502, { "content-type": "text/plain" }).end(String(e && e.message || e));
        return;
      }
      const info = await stat(entry.file);
      const safeTitle = (url.searchParams.get("title") || "video").replace(/[\\/:*?"<>|]+/g, "").slice(0, 80) || "video";
      res.writeHead(200, {
        "content-type": "video/mp4",
        "content-length": info.size,
        "content-disposition": `attachment; filename="${safeTitle} (${quality}p).mp4"`,
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
      });
      const stream = createReadStream(entry.file);
      stream.pipe(res);
      stream.on("error", () => { try { res.end(); } catch {} });
      return;
    }

    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith("/")) rel += "index.html";
    const file = path.join(PUBLIC, rel);
    if (!file.startsWith(PUBLIC)) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    const info = await stat(file).catch(() => null);
    if (!info || !info.isFile()) {
      const shell = path.join(PUBLIC, "index.html");
      const body = await readFile(shell).catch(() => null);
      if (!body) {
        res.writeHead(404, { "content-type": "text/plain" }).end("Not found. Put the proxy files in ./public");
        return;
      }
      res.writeHead(200, headersFor("index.html")).end(body);
      return;
    }
    res.writeHead(200, headersFor(rel)).end(await readFile(file));
  } catch (err) {
    console.error("request failed", err);
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" }).end("Server error");
  }
});

server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url || "/", "http://localhost");
  if (pathname === "/wisp/" || pathname === "/wisp") {
    req.url = "/wisp/";
    wisp.routeRequest(req, socket, head);
    return;
  }
  socket.end();
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Wavey relay listening on 0.0.0.0:" + PORT + " (wisp at /wisp/)");
});
