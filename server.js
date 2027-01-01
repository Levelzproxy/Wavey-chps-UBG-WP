// Wavey chps relay — Wisp server + static host in one process.
// Deploy this folder to Render (free web service works), Railway, Fly or a VPS.
//
// It does three jobs:
//   1. serves the proxy files in ./public over HTTPS
//   2. runs the Wisp endpoint at /wisp/ (WebSocket upgrade)
//   3. runs a same-origin YouTube download endpoint (/api/yt-file) that looks up a
//      ready 360p MP4 with sound and streams it to the browser.
//
// Because it serves both, the proxy is same-origin with its relay: no CORS
// and no cross-site WebSocket issues. It deliberately sends no COOP/COEP, so
// the Games/GBA/AI iframes can embed third-party pages normally.
//
// You can still upload ./public to GitHub Pages and use this only as a relay:
// put wss://<your-app>.onrender.com/wisp/ in Wavey chps → Settings → Tunnel.

import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

// ---- YouTube downloader (no binaries needed) -----------------------------------------
// This host runs Node on WASI: it has no ffmpeg and no yt-dlp, and YouTube asks
// datacenter servers to "sign in" on most videos. So the server asks the free AllDL JSON
// API for a ready 360p MP4 with sound, then streams that file to the browser from the
// same origin. Nothing is stored on the server and no background job is needed.
const YT_RESOLVED = new Map(); // videoId -> { t, url, title, quality, source }
const YT_RESOLVE_TTL = 6 * 60 * 1000;

function isYtMediaHost(u) {
  try {
    const h = new URL(u).hostname.toLowerCase();
    return /(^|\.)yt-down\.net$/.test(h);
  } catch { return false; }
}

async function ytResolve(videoId) {
  const hit = YT_RESOLVED.get(videoId);
  if (hit && Date.now() - hit.t < YT_RESOLVE_TTL) return hit;
  let lastErr = null;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    let r;
    try {
      const target = "https://www.youtube.com/watch?v=" + videoId;
      r = await fetch("https://freeapi.pro/api/alldl?url=" + encodeURIComponent(target), {
        signal: ctl.signal,
        headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" },
      });
    } finally { clearTimeout(timer); }
    if (!r.ok) throw new Error("alldl HTTP " + r.status);
    const j = await r.json();
    const mi = j && j.mediaInfo;
    if (j && j.success && mi && mi.videoUrl && isYtMediaHost(mi.videoUrl)) {
      const out = { t: Date.now(), url: mi.videoUrl, title: String(mi.title || ""), quality: "360", source: "alldl" };
      YT_RESOLVED.set(videoId, out);
      if (YT_RESOLVED.size > 200) { const k = YT_RESOLVED.keys().next().value; YT_RESOLVED.delete(k); }
      return out;
    }
    lastErr = new Error("this video has no downloadable MP4");
  } catch (e) { lastErr = e; }
  throw lastErr || new Error("download failed");
}

async function streamYtFile(res, videoId, quality, title) {
  let info;
  try { info = await ytResolve(videoId); }
  catch (e) {
    res.writeHead(502, { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" }).end("Could not get this video: " + String(e && e.message || e));
    return;
  }
  let up;
  try {
    up = await fetch(info.url, { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://yt-down.net/" } });
  } catch (e) {
    res.writeHead(502, { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" }).end("Could not reach the media file");
    return;
  }
  if (!up.ok || !up.body) {
    res.writeHead(502, { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" }).end("Media file HTTP " + up.status);
    return;
  }
  const rawTitle = String(title || info.title || ("youtube-" + videoId));
  const safeTitle = rawTitle.replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || ("youtube-" + videoId);
  const q = info.quality || quality || "360";
  const hdr = {
    "content-type": "video/mp4",
    "content-disposition": `attachment; filename="${safeTitle} (${q}p).mp4"`,
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
  };
  const len = up.headers.get("content-length");
  if (len) hdr["content-length"] = len;
  res.writeHead(200, hdr);
  try {
    const { Readable } = await import("node:stream");
    const body = Readable.fromWeb(up.body);
    body.on("error", () => { try { res.end(); } catch { /* noop */ } });
    res.on("close", () => { try { body.destroy(); } catch { /* noop */ } });
    body.pipe(res);
  } catch (e) {
    res.end();
  }
}

// ---- Online users (presence) ----
const PRESENCE = new Map(); // visitor id -> last heartbeat (ms)
const PRESENCE_TTL = 75 * 1000;

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "*" });
      res.end();
      return;
    }
    const url = new URL(req.url || "/", "http://localhost");

    // Live "users online" count. Each open tab sends its visitor id every 15 s; ids
    // seen in the last 75 s are counted. In-memory only: no database, no setup.
    if (url.pathname === "/api/presence") {
      const ph = { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" };
      const pid = String(url.searchParams.get("id") || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
      if (pid) {
        if (url.searchParams.get("leave") === "1") PRESENCE.delete(pid);
        else PRESENCE.set(pid, Date.now());
      }
      const cutoff = Date.now() - PRESENCE_TTL;
      for (const [k, t] of PRESENCE) if (t < cutoff) PRESENCE.delete(k);
      res.writeHead(200, ph).end(JSON.stringify({ ok: true, online: Math.max(1, PRESENCE.size) }));
      return;
    }

    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, wisp: "/wisp/" }));
      return;
    }

    if (url.pathname === "/api/yt-available") {
      res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({ ok: true, ffmpeg: false }));
      return;
    }

    if (url.pathname === "/api/yt-resolve") {
      const h = { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" };
      const videoId = url.searchParams.get("videoId") || url.searchParams.get("id") || "";
      if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
        res.writeHead(400, h).end(JSON.stringify({ ok: false, error: "bad request" }));
        return;
      }
      try {
        const info = await ytResolve(videoId);
        res.writeHead(200, h).end(JSON.stringify({ ok: true, quality: info.quality, title: info.title, source: info.source }));
      } catch (e) {
        res.writeHead(200, h).end(JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 200) }));
      }
      return;
    }

    if (url.pathname === "/api/yt-file" || url.pathname === "/api/yt-download") {
      const videoId = url.searchParams.get("videoId") || url.searchParams.get("id") || "";
      if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
        res.writeHead(400, { "content-type": "text/plain" }).end("bad videoId");
        return;
      }
      const quality = url.searchParams.get("quality") || "360";
      await streamYtFile(res, videoId, quality, url.searchParams.get("title") || "");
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
