#!/usr/bin/env node
/** Explainer Studio: a local website that turns a topic and a style from this repo into a finished video. */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream";
import { REPO_ROOT, isDirectCliRun } from "../core/render/server.mjs";
import { publicStyles, styleById } from "./lib/styles.mjs";
import { SCENE_ASSETS } from "./lib/render.mjs";
import * as claude from "./lib/claude.mjs";
import * as jobs from "./lib/jobs.mjs";

const PUBLIC_DIR = path.join(REPO_ROOT, "web/public");
const LANGS = Object.keys(jobs.VOICES);
const LENGTHS = [30, 45, 60, 90];
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".mp4": "video/mp4", ".srt": "text/plain; charset=utf-8",
};
// Scene code is written by a model: give it an opaque origin and no network, so it cannot touch the site's API.
const SCENE_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; font-src 'self'; img-src data: blob:";
const SITE_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  // Requiring JSON makes browsers send a preflight, which blocks other sites from posting here.
  if (!/^application\/json\b/.test(req.headers["content-type"] || "")) throw new HttpError(415, "ต้องส่งข้อมูลเป็น JSON");
  let raw = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64_000) throw new HttpError(413, "ข้อมูลยาวเกินไป");
  }
  let body;
  try {
    body = JSON.parse(raw || "{}");
  } catch {
    throw new HttpError(400, "ข้อมูลไม่ใช่ JSON ที่ถูกต้อง");
  }
  if (!body || typeof body !== "object") throw new HttpError(400, "ข้อมูลไม่ถูกต้อง");
  return body;
}

const oneOf = (value, options, name) => {
  if (!options.includes(value)) throw new HttpError(400, `ค่า ${name} ไม่ถูกต้อง`);
  return value;
};
const text = (value, max, name) => {
  const s = String(value ?? "").trim();
  if (s.length > max) throw new HttpError(400, `${name}ยาวเกิน ${max} ตัวอักษร`);
  return s;
};
const styleChoice = (value) => {
  if (value == null) return null;
  if (!styleById.has(value)) throw new HttpError(400, "ไม่พบสไตล์นี้");
  return value;
};

async function api(req, res, pathname) {
  const route = `${req.method} ${pathname}`;
  if (route === "GET /api/styles") return sendJson(res, 200, publicStyles);
  if (route === "GET /api/status") return sendJson(res, 200, await claude.checkClaude());
  if (route === "GET /api/jobs") return sendJson(res, 200, jobs.listJobs());

  if (route === "POST /api/ideas") {
    const body = await readBody(req);
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const ideas = await claude.suggestTopics({
      styleId: styleChoice(body.styleId),
      hint: text(body.hint, 300, "แนวที่สนใจ"),
      lang: oneOf(body.lang, LANGS, "lang"),
      avoid: (Array.isArray(body.avoid) ? body.avoid : []).slice(0, 30).map((s) => String(s).slice(0, 100)),
      signal: abort.signal,
    });
    return sendJson(res, 200, { ideas });
  }

  if (route === "POST /api/jobs") {
    const body = await readBody(req);
    const job = jobs.createJob({
      styleId: styleChoice(body.styleId),
      topic: text(body.topic, 200, "หัวข้อ"),
      brief: text(body.brief, 4000, "รายละเอียด"),
      lang: oneOf(body.lang, LANGS, "lang"),
      aspect: oneOf(body.aspect, ["16:9", "9:16"], "aspect"),
      seconds: oneOf(body.seconds, LENGTHS, "seconds"),
      voice: oneOf(body.voice, ["male", "female", "none"], "voice"),
      captions: body.captions !== false,
    });
    return sendJson(res, 201, job);
  }

  const match = pathname.match(/^\/api\/jobs\/([\w-]+)(?:\/(retry|cancel))?$/);
  if (match) {
    const [, id, action] = match;
    if (!jobs.getJob(id)) throw new HttpError(404, "ไม่พบงานนี้");
    if (!action && req.method === "GET") return sendJson(res, 200, jobs.getJob(id));
    if (action && req.method === "POST") {
      await readBody(req);
      if (action === "cancel") jobs.cancelJob(id);
      else if (!jobs.retryJob(id)) throw new HttpError(409, "งานนี้ยังไม่อยู่ในสถานะที่ทำต่อได้");
      return sendJson(res, 200, jobs.getJob(id));
    }
  }
  throw new HttpError(404, "ไม่พบ API นี้");
}

/** Maps a URL to a file and its headers. Only listed locations are reachable. */
function resolveFile(pathname) {
  if (SCENE_ASSETS.test(pathname)) {
    // Sandboxed scenes have an opaque origin, so modules and fonts need CORS.
    return { file: path.join(REPO_ROOT, pathname), headers: { "Access-Control-Allow-Origin": "*" } };
  }
  let m;
  if ((m = pathname.match(/^\/cards\/([\w-]+)\.webp$/)))
    return { file: path.join(REPO_ROOT, "docs/cards", `${m[1]}.webp`), headers: { "Cache-Control": "max-age=86400" } };
  if ((m = pathname.match(/^\/demo\/([\w-]+)$/)))
    return { file: path.join(REPO_ROOT, "styles", m[1], "demo/index.html"), headers: { "Content-Security-Policy": SCENE_CSP } };
  if ((m = pathname.match(/^\/projects\/([\w-]+)\/(index\.html|video\.mp4|captions\.srt)$/)))
    return { file: path.join(jobs.projectDir(m[1]), m[2]), headers: m[2] === "index.html" ? { "Content-Security-Policy": SCENE_CSP } : {} };
  if ((m = pathname.match(/^\/([\w-]+\.(?:html|js|css|svg))?$/)))
    return { file: path.join(PUBLIC_DIR, m[1] || "index.html"), headers: { "Content-Security-Policy": SITE_CSP } };
  if ((m = pathname.match(/^\/fonts\/([\w-]+\.woff2)$/)))
    return { file: path.join(REPO_ROOT, "node_modules/@fontsource/ibm-plex-sans-thai/files", m[1]), headers: { "Cache-Control": "max-age=86400" } };
  return null;
}

function sendFile(req, res, pathname, download) {
  if (!["GET", "HEAD"].includes(req.method)) throw new HttpError(405, "ไม่รองรับคำสั่งนี้");
  const target = resolveFile(pathname);
  const stat = target && fs.statSync(target.file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new HttpError(404, "ไม่พบไฟล์");
  const headers = {
    "Content-Type": TYPES[path.extname(target.file)] || "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-cache",
    "Accept-Ranges": "bytes",
    ...target.headers,
  };
  if (download) headers["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(download)}`;

  // Byte ranges let the video player seek; Safari will not play without them.
  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else start = Math.max(0, stat.size - Number(range[2]));
    if (start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      return res.end();
    }
    status = 206;
    headers["Content-Range"] = `bytes ${start}-${end}/${stat.size}`;
  }
  headers["Content-Length"] = Math.max(0, end - start + 1);
  res.writeHead(status, headers);
  if (req.method === "HEAD" || !stat.size) return res.end();
  pipeline(fs.createReadStream(target.file, { start, end }), res, () => {});
}

export function createServer({ host }) {
  const local = ["127.0.0.1", "localhost", "::1"].includes(host);
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      // Stops other websites from reaching a local server through DNS rebinding.
      if (local && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || "")) throw new HttpError(403, "ไม่อนุญาต");
      if (url.pathname.startsWith("/api/")) await api(req, res, url.pathname);
      else sendFile(req, res, url.pathname, url.searchParams.get("download"));
    } catch (err) {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!(err instanceof HttpError)) console.error(err);
      sendJson(res, err.status >= 400 && err instanceof HttpError ? err.status : 502, { error: claude.explainError(err) });
    }
  });
}

if (isDirectCliRun(import.meta.url)) {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT) || 4180;
  jobs.loadJobs();
  createServer({ host })
    .on("error", (err) => {
      console.error(err.code === "EADDRINUSE" ? `Port ${port} is in use. Set PORT to another number.` : err);
      process.exit(1);
    })
    .listen(port, host, () => console.log(`Explainer Studio: http://${host === "0.0.0.0" ? "localhost" : host}:${port}`));
}
