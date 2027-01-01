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
import { readFile, stat, readdir, rm, mkdtemp, writeFile } from "node:fs/promises";
import { createReadStream, existsSync, createWriteStream, mkdirSync, chmodSync, unlinkSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { gunzipSync } from "node:zlib";
import { exec } from "node:child_process";
import { promisify } from "node:util";
const execP = promisify(exec);
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "public");
const PORT = Number(process.env.PORT) || 8080;

// Self-provisioned binaries (yt-dlp + ffmpeg) so the downloader works on plain
// Node hosts that do not ship these tools. Downloaded once into ./.bin.
const BIN_DIR = path.join(__dirname, ".bin");
try { mkdirSync(BIN_DIR, { recursive: true }); } catch { /* noop */ }
process.env.PATH = BIN_DIR + path.delimiter + (process.env.PATH || "");

// Resolved binary paths. Prefer npm-provided static binaries (work on any Node host that
// runs npm install), then system binaries, then self-provisioned ones in ./.bin.
let YTDLP_BIN = process.env.YTDLP_PATH || "yt-dlp";
let FFMPEG_BIN = process.env.FFMPEG_PATH || "ffmpeg";

async function resolveNpmBins() {
  try {
    const m = await import("ffmpeg-static");
    const p = (m && (typeof m.default === "string" ? m.default : (typeof m === "string" ? m : null)));
    if (p && existsSync(p)) FFMPEG_BIN = p;
  } catch { /* ffmpeg-static not installed */ }
  try {
    const m = await import("youtube-dl-exec");
    const p = m && m.constants && m.constants.YOUTUBE_DL_PATH;
    if (p && existsSync(p)) YTDLP_BIN = p;
  } catch { /* youtube-dl-exec not installed */ }
}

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

function hasBin(binPath, isFfmpeg = false) {
  const args = isFfmpeg ? ["-version"] : ["--version"];
  return new Promise((resolve) => {
    try {
      const p = spawn(binPath, args, { stdio: "ignore" });
      p.on("error", () => resolve(false));
      p.on("exit", (c) => resolve(c === 0));
    } catch { resolve(false); }
  });
}

let _availCache = { t: 0, v: false };
async function ytAvailable() {
  // GenDownload needs no local binaries, so the downloader is always available.
  return true;
}

let _ensurePromise = null;
const PROVISION_ERRORS = { ytdlp: null, ffmpeg: null };
function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const attempt = (u, redirects = 0) => {
      if (redirects > 5) { reject(new Error("too many redirects")); return; }
      const file = createWriteStream(dest);
      const req = https.get(u, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 303 || res.statusCode === 307 || res.statusCode === 308) {
          file.close(); try { unlinkSync(dest); } catch {}
          attempt(res.headers.location, redirects + 1);
          return;
        }
        if (res.statusCode !== 200) {
          file.close(); try { unlinkSync(dest); } catch {}
          reject(new Error("HTTP " + res.statusCode + " for " + u));
          return;
        }
        res.pipe(file);
        file.on("finish", () => { file.close(); resolve(); });
        file.on("error", (e) => { try { unlinkSync(dest); } catch {} reject(e); });
      });
      req.on("error", (e) => { try { unlinkSync(dest); } catch {} reject(e); });
      req.setTimeout(300000, () => { req.destroy(new Error("download timeout")); });
    };
    attempt(url);
  });
}

async function ensureBinaries() {
  if (_ensurePromise) return _ensurePromise;
  _ensurePromise = (async () => {
    await resolveNpmBins();
    // yt-dlp
    if (!(await hasBin(YTDLP_BIN, false))) {
      try {
        const dest = path.join(BIN_DIR, "yt-dlp");
        await downloadFile("https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux", dest);
        try { chmodSync(dest, 0o755); } catch {}
        if (await hasBin(dest, false)) { YTDLP_BIN = dest; PROVISION_ERRORS.ytdlp = null; }
        else PROVISION_ERRORS.ytdlp = "downloaded but hasBin false";
      } catch (e) { PROVISION_ERRORS.ytdlp = String(e && e.message || e); console.error("yt-dlp download failed:", PROVISION_ERRORS.ytdlp); }
    } else {
      PROVISION_ERRORS.ytdlp = null;
    }
    // ffmpeg
    if (!(await hasBin(FFMPEG_BIN, true))) {
      try {
        const tarPath = path.join(BIN_DIR, "ffmpeg.tar.xz");
        await downloadFile("https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz", tarPath);
        const tmpDir = path.join(BIN_DIR, "ffextract");
        try { mkdirSync(tmpDir, { recursive: true }); } catch {}
        await execP(`tar -xf "${tarPath}" -C "${tmpDir}"`);
        const { stdout } = await execP(`find "${tmpDir}" -type f -name ffmpeg -perm /111 | head -1`);
        const found = (stdout || "").trim();
        if (found) {
          const dest = path.join(BIN_DIR, "ffmpeg");
          await execP(`cp "${found}" "${dest}"`);
          try { chmodSync(dest, 0o755); } catch {}
          if (await hasBin(dest, true)) { FFMPEG_BIN = dest; PROVISION_ERRORS.ffmpeg = null; }
          else PROVISION_ERRORS.ffmpeg = "extracted but hasBin false";
        }
        try { rm(tmpDir, { recursive: true, force: true }); } catch {}
        try { unlinkSync(tarPath); } catch {}
      } catch (e) { PROVISION_ERRORS.ffmpeg = String(e && e.message || e); console.error("ffmpeg download failed:", PROVISION_ERRORS.ffmpeg); }
    } else {
      PROVISION_ERRORS.ffmpeg = null;
    }
  })();
  return _ensurePromise;
}

// ---- yt-dlp with free-proxy fallback -------------------------------------------------
// YouTube asks datacenter IPs to "sign in to confirm you're not a bot". A public HTTP
// proxy gets us past that check for the small metadata request. The media URL it returns
// then downloads straight from googlevideo.com at normal speed (no proxy needed).
const PROXY_SEED = ["34.43.46.91:80", "20.235.56.94:8080", "103.142.255.227:8080", "34.43.46.91:443"];
const PROXY_SOURCES = [
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
  "https://openproxylist.xyz/http.txt",
  "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text",
];
let _proxyCache = { t: 0, all: [] };
let _goodProxies = [];
let _warmRunning = false;

function markGoodProxy(px) {
  _goodProxies = [px, ..._goodProxies.filter((x) => x !== px)].slice(0, 10);
}

function fetchText(url, ms = 8000, redirects = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 5) {
        res.resume();
        fetchText(new URL(res.headers.location, url).toString(), ms, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error("HTTP " + res.statusCode)); return; }
      let body = "";
      res.on("data", (d) => { body += d.toString(); });
      res.on("end", () => resolve(body));
      res.on("error", reject);
    }).on("error", reject).setTimeout(ms, function () { this.destroy(new Error("timeout")); });
  });
}

async function proxyCandidates() {
  const out = [..._goodProxies, ...PROXY_SEED];
  if (Date.now() - _proxyCache.t > 10 * 60 * 1000) {
    try {
      const texts = await Promise.all(PROXY_SOURCES.map((u) => fetchText(u).catch(() => "")));
      const all = [];
      for (const t of texts) {
        for (const line of t.split(/\r?\n/)) {
          const s = line.trim();
          if (/^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(s)) all.push(s);
        }
      }
      if (all.length) {
        const uniq = Array.from(new Set(all));
        for (let i = uniq.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [uniq[i], uniq[j]] = [uniq[j], uniq[i]]; }
        _proxyCache = { t: Date.now(), all: uniq };
      }
    } catch { /* use seed only */ }
  }
  for (const p of _proxyCache.all) out.push(p);
  return Array.from(new Set(out));
}

function ytdlpExtract(url, format, proxy, ms = 22000) {
  return new Promise((resolve, reject) => {
    const args = [
      "--js-runtimes", "node",
      "--remote-components", "ejs:github",
      "--no-playlist",
      "--no-warnings",
      "--no-progress",
      "--skip-download",
      "--print-json",
      "--socket-timeout", "8",
      "--retries", "0",
      "-f", format,
    ];
    if (proxy) args.push("--proxy", "http://" + proxy);
    if (process.env.YOUTUBE_COOKIES_FILE && existsSync(process.env.YOUTUBE_COOKIES_FILE)) {
      args.push("--cookies", process.env.YOUTUBE_COOKIES_FILE);
    }
    args.push(url);
    let p;
    try { p = spawn(YTDLP_BIN, args, { stdio: ["ignore", "pipe", "pipe"] }); }
    catch (e) { reject(e); return; }
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d.toString(); });
    p.stderr.on("data", (d) => { err += d.toString(); });
    const timer = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} reject(new Error("yt-dlp timeout")); }, ms);
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0) { reject(new Error((err || "yt-dlp failed").slice(-500))); return; }
      try {
        const line = out.split(/\r?\n/).filter((l) => l.trim().startsWith("{")).pop();
        const info = JSON.parse(line);
        if (!info || (!info.url && !(Array.isArray(info.requested_formats) && info.requested_formats.length))) throw new Error("no formats");
        resolve(info);
      } catch (e) { reject(new Error("yt-dlp returned no formats")); }
    });
  });
}

// ---- Fast YouTube player request (IOS app client) through a public HTTP proxy ----
// The IOS client returns plain googlevideo.com URLs (no signature cipher) and passes the
// "confirm you're not a bot" check when the request comes from a residential proxy. One
// tiny JSON request takes ~0.5 s and almost no CPU, unlike running yt-dlp per video.
// Two InnerTube clients are used. ANDROID_VR (the Quest headset app) returns plain
// googlevideo MP4 URLs without a bot check, even from datacenter servers. IOS is the
// backup used through public HTTP proxies when the direct VR request is refused.
const YT_CLIENTS = {
  vr: {
    ua: "com.google.android.apps.youtube.vr.oculus/1.62.27 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
    client: {
      clientName: "ANDROID_VR", clientVersion: "1.62.27",
      deviceMake: "Oculus", deviceModel: "Quest 3",
      androidSdkVersion: 32, osName: "Android", osVersion: "12L",
      hl: "en", gl: "US",
    },
  },
  ios: {
    ua: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
    client: { clientName: "IOS", clientVersion: "20.10.4", hl: "en", gl: "US" },
    headerName: "5",
  },
};
const YT_IOS_UA = YT_CLIENTS.ios.ua;
const YT_IOS_VERSION = YT_CLIENTS.ios.client.clientVersion;

function playerBody(videoId, cl) {
  return JSON.stringify({
    videoId,
    context: { client: cl.client },
    contentCheckOk: true,
    racyCheckOk: true,
  });
}

function parsePlayer(json, quality, ua) {
  const st = json && json.playabilityStatus;
  if (!st || st.status !== "OK") throw new Error((st && st.reason) || "video is not available");
  const ad = ((json.streamingData && json.streamingData.adaptiveFormats) || []).filter((f) => f && f.url && f.mimeType);
  const maxH = Number(quality) || 720;
  const vids = ad.filter((f) => /^video\//.test(f.mimeType));
  const mp4v = (f) => /^video\/mp4/.test(f.mimeType);
  const avc = (f) => /avc1/.test(f.mimeType);
  const byBest = (a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0);
  const under = (f) => !f.height || f.height <= maxH;
  const vid = vids.filter((f) => mp4v(f) && avc(f) && under(f)).sort(byBest)[0]
    || vids.filter((f) => mp4v(f) && under(f)).sort(byBest)[0]
    || vids.filter((f) => mp4v(f) && avc(f)).sort(byBest)[0]
    || vids.filter(mp4v).sort(byBest)[0];
  if (!vid) throw new Error("no MP4 video format for this video");
  const audio = ad.filter((f) => /^audio\/mp4/.test(f.mimeType)).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
  const headers = { "User-Agent": ua || YT_IOS_UA, "Accept-Language": "en-US,en;q=0.9" };
  const parts = [vid, audio].filter(Boolean).map((f) => ({
    url: f.url,
    itag: f.itag,
    http_headers: headers,
  }));
  // Ready-made MP4 with sound (itag 18 is usually 360p). Saves a merge when it fits.
  const prog = ((json.streamingData && json.streamingData.formats) || [])
    .filter((f) => f && f.url && /^video\/mp4/.test(f.mimeType || ""))
    .filter(under)
    .sort(byBest)[0];
  if (process.env.YT_DEBUG) console.error("parsePlayer picks", parts.map((p) => p.itag + "@" + new URL(p.url).hostname).join(", "));
  return {
    title: (json.videoDetails && json.videoDetails.title) || "",
    requested_formats: parts,
    progressive: prog ? { url: prog.url, http_headers: headers } : null,
  };
}

// One HTTPS POST through an HTTP CONNECT proxy (or direct when proxy is null).
function requestPlayer(videoId, proxy, ms = 6000, clientKey = "ios") {
  const cl = YT_CLIENTS[clientKey] || YT_CLIENTS.ios;
  const body = playerBody(videoId, cl);
  let cancel = () => {};
  const promise = new Promise((resolve, reject) => {
    let sock = null, tlsSock = null, req = null, settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req && req.destroy(); } catch { /* noop */ }
      try { tlsSock && tlsSock.destroy(); } catch { /* noop */ }
      try { sock && sock.destroy(); } catch { /* noop */ }
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(proxy ? "proxy timeout" : "request timeout")), ms);
    cancel = () => finish(new Error("cancelled"));
    const headers = {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      "user-agent": cl.ua,
      ...(cl.headerName ? { "x-youtube-client-name": cl.headerName, "x-youtube-client-version": cl.client.clientVersion } : {}),
      "accept": "*/*",
      "accept-language": "en-US,en;q=0.9",
      "accept-encoding": "gzip",
      "connection": "close",
    };
    const dispatch = (connection) => {
      const opts = { host: "www.youtube.com", path: "/youtubei/v1/player?prettyPrint=false", method: "POST", headers, agent: false };
      if (connection) opts.createConnection = () => connection;
      const r = https.request(opts, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", (e) => finish(e));
        res.on("end", () => {
          try {
            let buf = Buffer.concat(chunks);
            if (res.headers["content-encoding"] === "gzip") buf = gunzipSync(buf);
            if (res.statusCode !== 200) { finish(new Error("player HTTP " + res.statusCode)); return; }
            finish(null, JSON.parse(buf.toString()));
          } catch (e) { finish(e); }
        });
      });
      req = r;
      r.on("error", (e) => finish(e));
      r.end(body);
    };
    if (!proxy) { dispatch(null); return; }
    const sep = proxy.lastIndexOf(":");
    sock = net.connect(Number(proxy.slice(sep + 1)), proxy.slice(0, sep));
    sock.on("error", (e) => finish(e));
    sock.on("connect", () => sock.write("CONNECT www.youtube.com:443 HTTP/1.1\r\nHost: www.youtube.com:443\r\n\r\n"));
    let head = Buffer.alloc(0);
    const onData = (d) => {
      head = Buffer.concat([head, d]);
      const idx = head.indexOf("\r\n\r\n");
      if (idx < 0) { if (head.length > 4096) finish(new Error("bad proxy reply")); return; }
      sock.removeListener("data", onData);
      if (!/^HTTP\/1\.[01] 200/i.test(head.slice(0, idx).toString())) { finish(new Error("proxy refused tunnel")); return; }
      tlsSock = tls.connect({ socket: sock, servername: "www.youtube.com", ALPNProtocols: ["http/1.1"] });
      tlsSock.on("error", (e) => finish(e));
      tlsSock.on("secureConnect", () => dispatch(tlsSock));
    };
    sock.on("data", onData);
  });
  return { promise, cancel: () => cancel() };
}

// A proxy can answer 200 with LOGIN_REQUIRED (its IP is flagged by YouTube). Only a
// response that really carries downloadable MP4 formats counts as a win.
function usablePlayerJson(json) {
  const st = json && json.playabilityStatus;
  if (!st || st.status !== "OK") return false;
  const ad = (json.streamingData && json.streamingData.adaptiveFormats) || [];
  return ad.some((f) => f && f.url && /^video\/mp4/.test(f.mimeType || ""));
}

// Try all proxies in `list` at the same time; the first usable answer wins and the rest abort.
function racePlayer(videoId, list, ms) {
  return new Promise((resolve, reject) => {
    if (!list.length) { reject(new Error("no proxies")); return; }
    let left = list.length, done = false;
    const failOne = () => {
      if (!done && --left === 0) { done = true; reject(new Error("no proxy returned a video")); }
    };
    const reqs = list.map((px) => {
      const h = requestPlayer(videoId, px, ms);
      h.promise.then(
        (json) => {
          if (done) return;
          if (!usablePlayerJson(json)) { failOne(); return; }
          done = true;
          reqs.forEach((r) => r.cancel());
          resolve({ json, proxy: px });
        },
        () => failOne()
      );
      return h;
    });
  });
}

async function ytFindInfo(videoId, quality) {
  let lastErr = null;
  // 1) direct ANDROID_VR request. This client gets past YouTube's datacenter check and
  // returns plain googlevideo MP4 URLs, so most downloads need no proxy at all.
  try {
    const json = await requestPlayer(videoId, null, 10000, "vr").promise;
    if (usablePlayerJson(json)) return parsePlayer(json, quality, YT_CLIENTS.vr.ua);
    lastErr = new Error((json && json.playabilityStatus && json.playabilityStatus.reason) || "video is not available");
  } catch (e) { lastErr = e; }
  // 1b) direct IOS request — works when the server's own IP is not bot-flagged
  try {
    const json = await requestPlayer(videoId, null, 7000, "ios").promise;
    return parsePlayer(json, quality, YT_CLIENTS.ios.ua);
  } catch (e) { lastErr = e; }
  // 2) known-good proxies + seeds, raced in parallel
  const cands = await proxyCandidates();
  const tried = new Set();
  const started = Date.now();
  const fast = cands.slice(0, 6).filter((p) => { if (tried.has(p)) return false; tried.add(p); return true; });
  try {
    const r = await racePlayer(videoId, fast, 5000);
    markGoodProxy(r.proxy);
    if (process.env.YT_DEBUG) console.error("ytFindInfo: fast proxy won", r.proxy, "status", r.json.playabilityStatus && r.json.playabilityStatus.status);
    const out = parsePlayer(r.json, quality);
    out._proxy = r.proxy;
    return out;
  } catch (e) { lastErr = e; }
  // 3) fresh public proxies in batches of 10, first good answer wins (~25 s budget)
  let idx = 6;
  while (idx < Math.min(cands.length, 160) && Date.now() - started < 25000) {
    const batch = [];
    while (batch.length < 10 && idx < cands.length) {
      const p = cands[idx++];
      if (!tried.has(p)) { tried.add(p); batch.push(p); }
    }
    if (!batch.length) break;
    try {
      const r = await racePlayer(videoId, batch, 5000);
      markGoodProxy(r.proxy);
      if (process.env.YT_DEBUG) console.error("ytFindInfo: batch proxy won", r.proxy, "status", r.json.playabilityStatus && r.json.playabilityStatus.status);
      const out = parsePlayer(r.json, quality);
      out._proxy = r.proxy;
      return out;
    } catch (e) { lastErr = e; }
  }
  // 4) last resort: yt-dlp through the most recent good proxy
  const format = `bv*[vcodec^=avc1][height<=${quality}]+ba[acodec^=mp4a]/best[height<=${quality}][ext=mp4]/best[height<=${quality}]`;
  const url = "https://www.youtube.com/watch?v=" + videoId;
  const fb = Array.from(new Set([..._goodProxies.slice(0, 2), ...PROXY_SEED.slice(0, 1)]));
  for (const px of fb) {
    try { const out = await ytdlpExtract(url, format, px, 25000); out._proxy = px; return out; }
    catch (e) { lastErr = e; }
    if (Date.now() - started > 60000) break;
  }
  throw lastErr || new Error("YouTube did not return a video");
}

async function warmProxies() {
  if (_warmRunning) return;
  _warmRunning = true;
  try { await ytFindInfo("dQw4w9WgXcQ", "360"); } catch { /* noop */ }
  _warmRunning = false;
}

function isGooglevideo(url) {
  try { return /(^|\.)googlevideo\.com$/.test(new URL(url).hostname); } catch { return false; }
}

// One HTTP GET to a googlevideo URL. Follows redirects and checks the host on each hop.
function mediaGet(url, headers, ms, redirects, onResponse) {
  if (!isGooglevideo(url)) return onResponse(null, new Error("unexpected media host"));
  const req = https.get(url, { headers }, (res) => {
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 6) {
      res.resume();
      mediaGet(new URL(res.headers.location, url).toString(), headers, ms, redirects + 1, onResponse);
      return;
    }
    onResponse(res, null);
  });
  req.setTimeout(ms, () => { req.destroy(new Error("media timeout")); });
  req.on("error", (e) => onResponse(null, e));
}

function probeMedia(url, headers, ms = 25000) {
  return new Promise((resolve, reject) => {
    mediaGet(url, Object.assign({}, headers, { Range: "bytes=0-0" }), ms, 0, (res, err) => {
      if (err) { reject(err); return; }
      const cr = String(res.headers["content-range"] || "");
      const m = /bytes \d+-\d+\/(\d+)/.exec(cr);
      res.resume();
      if (res.statusCode === 206 && m) resolve({ url, total: Number(m[1]) });
      else if (res.statusCode === 200) resolve({ url, total: Number(res.headers["content-length"] || 0), noRange: true });
      else reject(new Error("media HTTP " + res.statusCode));
    });
  });
}

function fetchRange(url, headers, dest, a, b, ms = 60000) {
  return new Promise((resolve, reject) => {
    mediaGet(url, Object.assign({}, headers, { Range: "bytes=" + a + "-" + b }), ms, 0, (res, err) => {
      if (err) { reject(err); return; }
      if (res.statusCode !== 206) { res.resume(); reject(new Error("range HTTP " + res.statusCode)); return; }
      const file = createWriteStream(dest);
      let got = 0;
      res.on("data", (d) => { got += d.length; });
      res.pipe(file);
      file.on("finish", () => { file.close(() => { if (got === b - a + 1) resolve(dest); else reject(new Error("short chunk")); }); });
      file.on("error", reject);
      res.on("error", reject);
    });
  });
}

function fetchWhole(url, headers, dest, ms = 200000) {
  return new Promise((resolve, reject) => {
    mediaGet(url, headers, ms, 0, (res, err) => {
      if (err) { reject(err); return; }
      if (res.statusCode !== 200 && res.statusCode !== 206) { res.resume(); reject(new Error("media HTTP " + res.statusCode)); return; }
      const file = createWriteStream(dest);
      res.pipe(file);
      file.on("finish", () => { file.close(() => resolve(dest)); });
      file.on("error", reject);
      res.on("error", reject);
    });
  });
}

// googlevideo throttles one connection hard. Range requests in parallel download a
// 720p/1080p file in a few seconds, so split big files into ~4 MB chunks (4 at a time).
async function downloadToFile(url, headers, dest, ms = 200000) {
  const probe = await probeMedia(url, headers, 25000);
  const total = probe.total || 0;
  if (probe.noRange || total < 1024 * 1024) return fetchWhole(probe.url, headers, dest, ms);
  // 8 chunks max, between 1 MB and 4 MB each (audio files are split too, because a
  // single googlevideo connection is throttled to a few hundred KB/s).
  const CHUNK = Math.min(4 * 1024 * 1024, Math.max(1024 * 1024, Math.ceil(total / 8)));
  const ranges = [];
  for (let a = 0; a < total; a += CHUNK) ranges.push([a, Math.min(a + CHUNK - 1, total - 1)]);
  const chunkFiles = new Array(ranges.length);
  let next = 0;
  const worker = async () => {
    while (next < ranges.length) {
      const i = next++;
      const [a, b] = ranges[i];
      chunkFiles[i] = await fetchRange(probe.url, headers, dest + ".c" + i, a, b, Math.max(ms, 90000));
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, ranges.length) }, () => worker()));
  await new Promise((resolve, reject) => {
    const out = createWriteStream(dest);
    out.on("error", reject);
    out.on("finish", resolve);
    let i = 0;
    const nextChunk = () => {
      if (i >= chunkFiles.length) { out.end(); return; }
      const f = chunkFiles[i++];
      const rs = createReadStream(f);
      rs.on("error", reject);
      rs.on("end", () => { try { unlinkSync(f); } catch {} nextChunk(); });
      rs.pipe(out, { end: false });
    };
    nextChunk();
  });
  return dest;
}

function runFfmpeg(args, ms = 180000) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG_BIN, ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err += d.toString(); });
    const timer = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} reject(new Error("ffmpeg timeout")); }, ms);
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("exit", (c) => {
      clearTimeout(timer);
      if (c === 0) resolve(); else reject(new Error((err || "ffmpeg failed").slice(-400)));
    });
  });
}

async function ytDownload(videoId, quality) {
  const key = videoId + ":" + quality;
  const cached = YT_CACHE.get(key);
  if (cached && cached.expires > Date.now() && existsSync(cached.file)) {
    return cached;
  }
  if (cached) {
    YT_CACHE.delete(key);
    rm(cached.dir, { recursive: true, force: true }).catch(() => {});
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "ytdl-"));
  try {
    const out = path.join(dir, "out.mp4");
    let info = await ytFindInfo(videoId, quality);
    // 360p often comes as one ready-made MP4 with sound (itag 18). Use it directly:
    // one download, no merge, no ffmpeg.
    if (quality === "360" && info.progressive && info.progressive.url) {
      try {
        await downloadToFile(info.progressive.url, info.progressive.http_headers, out);
        if (existsSync(out)) {
          const entry = { dir, file: out, expires: Date.now() + YT_CACHE_TTL };
          YT_CACHE.set(key, entry);
          return entry;
        }
      } catch (e) {
        if (process.env.YT_DEBUG) console.error("360p single file failed, merging instead:", String(e && e.message || e));
        try { unlinkSync(out); } catch { /* noop */ }
      }
    }
    const partsOf = (i) => {
      const p = Array.isArray(i.requested_formats) ? i.requested_formats.filter((f) => f && f.url) : [];
      if (!p.length && i.url) p.push(i);
      return p;
    };
    let parts = partsOf(info);
    if (!parts.length) throw new Error("no downloadable formats");
    let files = [];
    let gotAll = false;
    for (let attempt = 0; attempt < 2 && !gotAll; attempt++) {
      files = parts.map((_, i) => path.join(dir, "part" + i));
      try {
        await Promise.all(parts.map(async (f, i) => {
          const headers = Object.assign({ "User-Agent": "Mozilla/5.0" }, f.http_headers || {});
          await downloadToFile(f.url, headers, files[i]);
        }));
        gotAll = true;
      } catch (e) {
        if (process.env.YT_DEBUG) console.error("part download attempt", attempt, String(e && e.message || e));
        try {
          for (const name of await readdir(dir)) {
            if (name.startsWith("part")) { try { unlinkSync(path.join(dir, name)); } catch { /* noop */ } }
          }
        } catch { /* noop */ }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 1000));
          info = await ytFindInfo(videoId, quality);
          parts = partsOf(info);
          if (!parts.length) break;
        } else {
          throw e;
        }
      }
    }
    if (!gotAll) throw new Error("no downloadable formats");
    let merged = false;
    try {
      if (files.length === 1) {
        await runFfmpeg(["-i", files[0], "-c", "copy", "-movflags", "+faststart", out]);
      } else {
        const fargs = [];
        for (const f of files) fargs.push("-i", f);
        fargs.push("-map", "0:v:0?", "-map", "1:a:0?", "-c", "copy", "-movflags", "+faststart", out);
        await runFfmpeg(fargs);
      }
      merged = existsSync(out);
    } catch (e) {
      if (process.env.YT_DEBUG) console.error("merge failed:", String(e && e.message || e));
    }
    if (!merged && info.progressive && info.progressive.url) {
      try { unlinkSync(out); } catch { /* noop */ }
      try {
        await downloadToFile(info.progressive.url, info.progressive.http_headers, out);
        merged = existsSync(out);
      } catch { /* noop */ }
    }
    if (!merged) throw new Error("could not merge the video");
    const entry = { dir, file: out, expires: Date.now() + YT_CACHE_TTL };
    YT_CACHE.set(key, entry);
    return entry;
  } catch (e) {
    rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

// Background jobs. Some hosts (skiffly, Cloudflare) cut a request after ~12 s, which
// is shorter than a fresh yt-dlp + ffmpeg run. The client starts a job, polls a small
// status endpoint, and only downloads once the MP4 is ready and cached.
const YT_JOBS = new Map(); // "videoId:quality" -> { state, started, error }
function ytJobState(videoId, quality) {
  const key = videoId + ":" + quality;
  const cached = YT_CACHE.get(key);
  if (cached && cached.expires > Date.now() && existsSync(cached.file)) return { state: "done" };
  const job = YT_JOBS.get(key);
  if (!job) return { state: "unknown" };
  if (job.state === "running" && Date.now() - job.started > 300000) {
    return { state: "error", error: "The server took too long. Try again." };
  }
  if (job.state === "error") return { state: "error", error: job.error || "yt-dlp failed" };
  return { state: job.state };
}
function startYtJob(videoId, quality) {
  const key = videoId + ":" + quality;
  const st = ytJobState(videoId, quality);
  if (st.state === "done" || st.state === "running") return st;
  for (const [k, j] of YT_JOBS) {
    if (Date.now() - j.started > 30 * 60 * 1000) YT_JOBS.delete(k);
  }
  YT_JOBS.set(key, { state: "running", started: Date.now(), error: null });
  ytDownload(videoId, quality)
    .then(() => { YT_JOBS.set(key, { state: "done", started: Date.now(), error: null }); })
    .catch((e) => { YT_JOBS.set(key, { state: "error", started: Date.now(), error: String(e && e.message || e).slice(0, 400) }); });
  return { state: "running" };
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

    if (url.pathname === "/api/diag-tmp") {
      const out = { node: process.version, arch: process.arch, platform: process.platform, rssMB: Math.round(process.memoryUsage().rss / 1048576), ytdlpBin: YTDLP_BIN, ffmpegBin: FFMPEG_BIN };
      try { out.cgMax = (await readFile("/sys/fs/cgroup/memory.max", "utf8")).trim(); } catch (e) { out.cgMax = String(e && e.message); }
      try { out.cgCur = (await readFile("/sys/fs/cgroup/memory.current", "utf8")).trim(); } catch (e) { out.cgCur = String(e && e.message); }
      const tryExec = async (bin, args) => {
        try {
          const r = await Promise.race([
            execP(`"${bin}" ${args}`),
            new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 5000)),
          ]);
          return { ok: true, out: String(r.stdout || r.stderr || "").slice(0, 200) };
        } catch (e) { return { ok: false, err: String(e && e.message || e).slice(0, 200) }; }
      };
      out.ffmpegStatic = await tryExec(FFMPEG_BIN, "-version");
      out.ffmpegSys = await tryExec("ffmpeg", "-version");
      out.ytdlp = await tryExec(YTDLP_BIN, "--version");
      try { out.mem64 = (() => { const b = Buffer.alloc(64 * 1048576, 1); return b.length; })(); } catch (e) { out.mem64 = String(e && e.message); }
      out.rssAfterMB = Math.round(process.memoryUsage().rss / 1048576);
      res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" }).end(JSON.stringify(out));
      return;
    }

    if (url.pathname === "/api/yt-available") {
      const ok = await ytAvailable();
      res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({ ok, ffmpeg: ok }));
      return;
    }

    if (url.pathname === "/api/yt-job" || url.pathname === "/api/yt-status") {
      const jh = { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" };
      const videoId = url.searchParams.get("videoId") || "";
      const quality = url.searchParams.get("quality") || "720";
      if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || !["360", "720", "1080"].includes(quality)) {
        res.writeHead(400, jh).end(JSON.stringify({ state: "error", error: "bad request" }));
        return;
      }
      if (!(await ytAvailable())) {
        ensureBinaries().catch(() => {});
        res.writeHead(503, jh).end(JSON.stringify({ state: "error", error: "The download server is still starting. Try again in a moment." }));
        return;
      }
      const st = url.pathname === "/api/yt-job" ? startYtJob(videoId, quality) : ytJobState(videoId, quality);
      res.writeHead(200, jh).end(JSON.stringify(st));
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
      const total = info.size;
      const safeTitle = (url.searchParams.get("title") || "video").replace(/[\\/:*?"<>|]+/g, "").slice(0, 80) || "video";
      const hdr = {
        "content-type": "video/mp4",
        "content-disposition": `attachment; filename="${safeTitle} (${quality}p).mp4"`,
        "cache-control": "no-store",
        "accept-ranges": "bytes",
        "access-control-allow-origin": "*",
        "access-control-expose-headers": "content-range, content-length",
      };
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
        let a = m && m[1] !== "" ? parseInt(m[1], 10) : NaN;
        let b = m && m[2] !== "" ? parseInt(m[2], 10) : NaN;
        if (m && m[1] === "" && m[2] !== "") { a = Math.max(0, total - parseInt(m[2], 10)); b = total - 1; }
        if (!m || isNaN(a) || a < 0 || a >= total) {
          res.writeHead(416, Object.assign({}, hdr, { "content-range": `bytes */${total}` })).end();
          return;
        }
        if (isNaN(b) || b >= total) b = total - 1;
        if (b < a) {
          res.writeHead(416, Object.assign({}, hdr, { "content-range": `bytes */${total}` })).end();
          return;
        }
        res.writeHead(206, Object.assign({}, hdr, { "content-length": b - a + 1, "content-range": `bytes ${a}-${b}/${total}` }));
        const stream = createReadStream(entry.file, { start: a, end: b });
        stream.on("error", () => { try { res.end(); } catch { /* noop */ } });
        stream.pipe(res);
        return;
      }
      res.writeHead(200, Object.assign({}, hdr, { "content-length": total }));
      const stream = createReadStream(entry.file);
      stream.pipe(res);
      stream.on("error", () => { try { res.end(); } catch { /* noop */ } });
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

await resolveNpmBins();
ensureBinaries().catch(() => {}).then(() => {
  console.log("Wavey relay binary provisioning finished.");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Wavey relay listening on 0.0.0.0:" + PORT + " (wisp at /wisp/)");
  setTimeout(() => { warmProxies().catch(() => {}); }, 1500);
});
