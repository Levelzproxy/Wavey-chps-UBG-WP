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
// datacenter servers to "sign in" on most videos. So the server asks yt-down.net
// (the backend behind the free AllDL API), which prepares merged H.264 + AAC MP4s:
//   - any quality: /api/stream/prepare returns a ready file right away when one exists
//   - 720p / 1080p: otherwise a download job (POST /api/download, poll /api/downloads/<id>)
//     runs on yt-down's worker. It is queued and can take a few minutes; the client polls
//     /api/yt-resolve while it waits. If the job fails, the request falls back to 360p.
//   - 360p fallback: freeapi.pro /api/alldl
// Nothing is stored on the server; the MP4 is streamed to the browser from the same origin.
const YT_QUALITIES = new Set(["360", "720", "1080"]);
const YT_RESOLVED = new Map(); // "videoId:quality" -> { t, url, quality, requested, title, filename, size, source }
const YT_RESOLVE_TTL = 4 * 60 * 1000;
const YT_JOBS = new Map(); // "videoId:quality" -> { id, t }
const YT_JOBS_TTL = 30 * 60 * 1000;
const YT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

function isYtMediaHost(u) {
  try {
    const h = new URL(u).hostname.toLowerCase();
    return /(^|\.)yt-down\.net$/.test(h);
  } catch { return false; }
}

async function ytJson(url, opts, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms || 20000);
  try {
    const r = await fetch(url, Object.assign({ signal: ctl.signal, headers: { "Accept": "application/json", "User-Agent": YT_UA } }, opts || {}));
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally { clearTimeout(timer); }
}

const ytAbs = (u) => { try { return new URL(u, "https://yt-down.net").href; } catch { return ""; } };
const ytQualityOf = (filename, fallback) => { const m = /\((\d{3,4})p\)/.exec(String(filename || "")); return m ? m[1] : fallback; };

async function ytPrepare(videoId, quality) {
  const tries = quality === "360" ? 1 : 2;
  for (let i = 0; i < tries; i++) {
    try {
      const j = await ytJson("https://yt-down.net/api/stream/prepare", {
        method: "POST",
        headers: { "Accept": "application/json", "Content-Type": "application/json", "Origin": "https://yt-down.net", "Referer": "https://yt-down.net/", "User-Agent": YT_UA },
        body: JSON.stringify({ url: "https://www.youtube.com/watch?v=" + videoId, quality, format: "mp4" }),
      }, 30000);
      if (j && j.success && j.streamUrl) {
        const url = ytAbs(j.streamUrl);
        if (isYtMediaHost(url)) {
          return { url, quality: ytQualityOf(j.filename, quality), requested: quality, title: "", filename: String(j.filename || ""), size: Number(j.approxSize) || 0, source: "stream" };
        }
      }
      if (j && (j.code === "AGE_RESTRICTED" || j.code === "NOT_STREAMABLE")) return null;
    } catch { /* try again */ }
  }
  return null;
}

async function ytAllDl(videoId) {
  try {
    const target = "https://www.youtube.com/watch?v=" + videoId;
    const j = await ytJson("https://freeapi.pro/api/alldl?url=" + encodeURIComponent(target), {}, 20000);
    const mi = j && j.mediaInfo;
    if (j && j.success && mi && mi.videoUrl && isYtMediaHost(mi.videoUrl)) {
      return { url: mi.videoUrl, quality: "360", requested: "360", title: String(mi.title || ""), filename: "", size: 0, source: "alldl" };
    }
  } catch { /* noop */ }
  return null;
}

function ytJobReady(job, quality) {
  const dl = job && job.downloadUrl ? ytAbs(job.downloadUrl) : "";
  if (!isYtMediaHost(dl)) return null;
  return { url: dl, quality: ytQualityOf(job.filename, quality), requested: quality, title: "", filename: String(job.filename || ""), size: Number(job.fileSize) || 0, source: "job" };
}

async function ytJobPoll(videoId, quality) {
  const key = videoId + ":" + quality;
  let job = YT_JOBS.get(key);
  if (job && Date.now() - job.t > YT_JOBS_TTL) { YT_JOBS.delete(key); job = null; }
  if (!job) {
    try {
      const j = await ytJson("https://yt-down.net/api/download", {
        method: "POST",
        headers: { "Accept": "application/json", "Content-Type": "application/json", "Origin": "https://yt-down.net", "Referer": "https://yt-down.net/", "User-Agent": YT_UA },
        body: JSON.stringify({ url: "https://www.youtube.com/watch?v=" + videoId, quality: quality + "p", format: "mp4" }),
      }, 20000);
      const jb = j && j.job;
      if (!j || !j.success || !jb || !jb.id) return { state: "fail", error: "The download service is busy" };
      const ready = ytJobReady(jb, quality);
      if (ready) return { state: "ready", info: ready };
      if (jb.status === "failed" || jb.status === "error" || jb.status === "cancelled") return { state: "fail", error: "This video is not available in " + quality + "p" };
      YT_JOBS.set(key, { id: jb.id, t: Date.now() });
      if (YT_JOBS.size > 200) { const k = YT_JOBS.keys().next().value; YT_JOBS.delete(k); }
      return { state: "pending", stage: String(jb.stage || jb.status || "Waiting in queue") };
    } catch { return { state: "fail", error: "The download service did not answer" }; }
  }
  try {
    const j = await ytJson("https://yt-down.net/api/downloads/" + encodeURIComponent(job.id), { headers: { "Accept": "application/json", "Referer": "https://yt-down.net/", "User-Agent": YT_UA } }, 15000);
    const jb = j && j.job;
    if (!j || !j.success || !jb) { YT_JOBS.delete(key); return { state: "fail", error: "The download job expired" }; }
    if (jb.status === "completed") {
      YT_JOBS.delete(key);
      const ready = ytJobReady(jb, quality);
      return ready ? { state: "ready", info: ready } : { state: "fail", error: "The download job produced no file" };
    }
    if (jb.status === "failed" || jb.status === "error" || jb.status === "cancelled" || jb.status === "expired") {
      YT_JOBS.delete(key);
      return { state: "fail", error: "YouTube did not allow " + quality + "p for this video" };
    }
    return { state: "pending", stage: String(jb.stage || jb.status || "Working") };
  } catch { return { state: "pending", stage: "Working" }; }
}

function ytCache(videoId, quality, info) {
  const out = Object.assign({ t: Date.now(), title: "" }, info);
  YT_RESOLVED.set(videoId + ":" + quality, out);
  if (YT_RESOLVED.size > 200) { const k = YT_RESOLVED.keys().next().value; YT_RESOLVED.delete(k); }
  return out;
}

// One resolve step for a quality: ready stream -> AllDL (360) -> download job (HD).
async function ytGet(videoId, quality) {
  const key = videoId + ":" + quality;
  const hit = YT_RESOLVED.get(key);
  if (hit && Date.now() - hit.t < YT_RESOLVE_TTL) return { state: "ready", info: hit };
  const job = YT_JOBS.get(key);
  const hasJob = !!(job && Date.now() - job.t < YT_JOBS_TTL);
  if (!hasJob) {
    const prep = await ytPrepare(videoId, quality);
    if (prep) return { state: "ready", info: ytCache(videoId, quality, prep) };
    if (quality === "360") {
      const al = await ytAllDl(videoId);
      if (al) return { state: "ready", info: ytCache(videoId, quality, al) };
      return { state: "fail", error: "this video has no downloadable MP4" };
    }
  }
  const r = await ytJobPoll(videoId, quality);
  if (r.state === "ready") return { state: "ready", info: ytCache(videoId, quality, r.info) };
  return r;
}

// Returns { info, up } | { pending, stage } | { error }.
async function ytOpenUpstream(videoId, quality) {
  const r = await ytGet(videoId, quality);
  if (r.state === "pending") return { pending: true, stage: r.stage };
  const info = r.state === "ready" ? r.info : null;
  const tryFetch = async (inf) => {
    if (!inf) return null;
    try {
      const up = await fetch(inf.url, { redirect: "follow", headers: { "User-Agent": YT_UA, "Referer": "https://yt-down.net/" } });
      if (up.ok && up.body) return { info: inf, up };
      try { if (up.body) await up.body.cancel(); } catch { /* noop */ }
    } catch { /* noop */ }
    return null;
  };
  let got = await tryFetch(info);
  if (got) return got;
  // The link may have expired: clear this video's cached links and resolve once more.
  const purge = () => { for (const k of Array.from(YT_RESOLVED.keys())) if (k.startsWith(videoId + ":")) YT_RESOLVED.delete(k); };
  purge();
  const again = await ytGet(videoId, quality);
  if (again.state === "ready") got = await tryFetch(again.info);
  if (!got && quality !== "360") {
    purge();
    const f = await ytGet(videoId, "360");
    if (f.state === "ready") got = await tryFetch(f.info);
  }
  if (got) return got;
  return { error: info ? "the media file could not be fetched" : String(r.error || "this video has no downloadable MP4") };
}

async function streamYtFile(res, videoId, quality, title) {
  const jh = (st, obj) => res.writeHead(st, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "no-store" }).end(JSON.stringify(obj));
  let got;
  try { got = await ytOpenUpstream(videoId, quality); }
  catch (e) { jh(502, { ok: false, error: String(e && e.message || e).slice(0, 200) }); return; }
  if (got.pending) { jh(503, { ok: false, pending: true, stage: got.stage || "Waiting in queue" }); return; }
  if (!got.up) { jh(502, { ok: false, error: String(got.error || "this video has no downloadable MP4") }); return; }
  const info = got.info, up = got.up;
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
      const qp = String(url.searchParams.get("quality") || "360");
      const quality = YT_QUALITIES.has(qp) ? qp : "360";
      const ready = (info, requested, fallback) => JSON.stringify({
        ok: true, state: "ready", quality: info.quality, requested, fallback: !!fallback,
        title: info.title || "", filename: info.filename || "", size: info.size || 0, source: info.source,
      });
      try {
        const r = await ytGet(videoId, quality);
        if (r.state === "ready") {
          res.writeHead(200, h).end(ready(r.info, quality, r.info.quality !== quality));
          return;
        }
        if (r.state === "pending") {
          res.writeHead(200, h).end(JSON.stringify({ ok: false, pending: true, state: "pending", quality, stage: String(r.stage || "Waiting in queue") }));
          return;
        }
        if (quality !== "360") {
          const f = await ytGet(videoId, "360");
          if (f.state === "ready") {
            res.writeHead(200, h).end(ready(f.info, quality, true));
            return;
          }
        }
        res.writeHead(200, h).end(JSON.stringify({ ok: false, error: String(r.error || "this video has no downloadable MP4").slice(0, 200) }));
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
      const qp = String(url.searchParams.get("quality") || "360");
      const quality = YT_QUALITIES.has(qp) ? qp : "360";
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
