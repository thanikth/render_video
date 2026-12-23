/** Loading, checking and rendering generated scenes with the repo's own QA and renderer. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { REPO_ROOT, resolvePythonBin, startStaticServer } from "../../core/render/server.mjs";
import { launchHeadlessBrowser, resolveTargetUrl } from "../../core/render/browser.mjs";
import { runReadcheck } from "../../core/render/readcheck.mjs";
import { renderExplainer } from "../../core/render/render-video.mjs";

const run = promisify(execFile);
const LOAD_TIMEOUT = 90_000;
const FPS = 30;

/** Repo files a scene may load. Everything else, on disk or online, is refused. */
export const SCENE_ASSETS = /^\/(core\/runtime\/[\w-]+\.js|web\/runtime\/film\.js|node_modules\/three\/(build|examples\/jsm)\/[\w/.-]+\.js|node_modules\/@fontsource\/ibm-plex-sans-thai\/files\/[\w-]+\.woff2)$/;

const IMPORT_MAP = JSON.stringify({
  imports: { three: "/node_modules/three/build/three.module.js", "three/addons/": "/node_modules/three/examples/jsm/" },
});

/** Combines Claude's scene with the film data and import map it depends on. */
export function assembleHtml(scene, film) {
  const data = JSON.stringify(film).replace(/</g, "\\u003c");
  const head = `<script>window.FILM=${data};</script>\n<script type="importmap">${IMPORT_MAP}</script>`;
  const body = scene.replace(/<script[^>]*type=["']importmap["'][^>]*>[\s\S]*?<\/script>/gi, "");
  return /<head[^>]*>/i.test(body)
    ? body.replace(/<head[^>]*>/i, (tag) => `${tag}\n${head}`)
    : body.replace(/<!doctype html[^>]*>/i, (tag) => `${tag}\n${head}`);
}

/** Things that break frame-by-frame rendering but do not show up in still frames. */
export function lintScene(html) {
  const rules = [
    [/\bMath\.random\s*\(/, "Math.random() is used; use createRng(seed) so frames are repeatable"],
    [/\bDate\.now\s*\(|\bnew Date\b|\bperformance\.now\s*\(/, "Wall-clock time is used; the picture must depend only on t"],
    [/\bsetTimeout\s*\(|\bsetInterval\s*\(|\brequestAnimationFrame\s*\(/, "A timer is used; the picture must depend only on t"],
  ];
  return rules.filter(([re]) => re.test(html)).map(([, message]) => message);
}

/**
 * Wraps the browser so the repo's QA and render functions run generated code with no
 * network, longer load timeouts for software WebGL, progress reporting and cancellation.
 */
function guard(browser, { projectPath, signal, onShot }) {
  return {
    close: () => browser.close(),
    async newContext(options) {
      const context = await browser.newContext(options);
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        const allowed = url.hostname === "127.0.0.1" && (SCENE_ASSETS.test(url.pathname) || url.pathname === projectPath);
        return allowed ? route.continue() : route.abort();
      });
      const newPage = context.newPage.bind(context);
      context.newPage = async () => {
        const page = await newPage();
        const { goto, waitForFunction, screenshot } = page;
        page.goto = (url, opts) => goto.call(page, url, { ...opts, timeout: LOAD_TIMEOUT });
        page.waitForFunction = (fn, arg, opts) => waitForFunction.call(page, fn, arg, { ...opts, timeout: LOAD_TIMEOUT });
        page.screenshot = async (opts) => {
          signal?.throwIfAborted();
          const shot = await screenshot.call(page, opts);
          onShot?.();
          return shot;
        };
        return page;
      };
      return context;
    },
  };
}

const urlPathOf = (file) => resolveTargetUrl(file, "", REPO_ROOT).urlPath;

/** Loads a scene once. Returns load errors, two frames per scene, and the sound events it declares. */
async function probe({ file, film, browser }) {
  const srv = await startStaticServer({ rootDir: REPO_ROOT });
  const [width, height] = film.aspect === "9:16" ? [1080, 1920] : [1920, 1080];
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 0.5 });
  try {
    const page = await context.newPage();
    const errors = new Set();
    page.on("pageerror", (e) => errors.add(`JavaScript error: ${(e.stack || e.message).split("\n").slice(0, 3).join(" ").replaceAll(srv.baseUrl, "")}`));
    page.on("console", (m) => m.type() === "error" && errors.add(`Console error: ${m.text().slice(0, 400)}`));
    page.on("requestfailed", (r) => errors.add(`Not available to the film: ${r.url().replace(srv.baseUrl, "").slice(0, 200)}`));
    await page.goto(`${srv.baseUrl}${urlPathOf(file)}?aspect=${film.aspect}&capture=1`, { waitUntil: "load" });

    // Poll so a script that failed to start is reported at once and not after the full timeout.
    const deadline = Date.now() + LOAD_TIMEOUT;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      ready = await page.evaluate(() => window.READY === true);
      if (!ready && [...errors].some((e) => e.startsWith("JavaScript"))) break;
      if (!ready) await new Promise((r) => setTimeout(r, 150));
    }
    if (!ready) {
      if (!errors.size) errors.add("The film never called st.start, so no frame was drawn");
      return { loaded: false, errors: [...errors], frames: [], events: [] };
    }

    const frames = [];
    let slowest = 0;
    const shots = film.scenes.flatMap((s, i) => [
      { scene: i, label: "early", t: s.start + Math.min(0.9, (s.end - s.start) * 0.2) },
      { scene: i, label: "settled", t: s.start + (s.end - s.start) * 0.7 },
    ]);
    for (const shot of [{ scene: 0, label: "first frame", t: 0 }, ...shots]) {
      const began = Date.now();
      try {
        await page.evaluate((t) => window.seekTo(t), shot.t);
      } catch (e) {
        errors.add(`JavaScript error at t=${shot.t.toFixed(2)}: ${e.message.split("\n").slice(0, 3).join(" ").replaceAll(srv.baseUrl, "")}`);
        continue;
      }
      frames.push({ ...shot, jpeg: await page.screenshot({ type: "jpeg", quality: 72 }) });
      if (frames.length > 1) slowest = Math.max(slowest, Date.now() - began);
    }
    if (slowest > 2500) errors.add(`A frame takes ${(slowest / 1000).toFixed(1)} s to draw; simplify geometry, shadows or per-pixel work`);
    const events = await page.evaluate(() => window.EXPLAINER_META.events || []);
    return { loaded: true, errors: [...errors], frames, events };
  } finally {
    await context.close();
    await srv.close();
  }
}

/** Full check of an assembled film. `loaded` false means it cannot be rendered at all. */
export async function inspectFilm({ file, film, signal }) {
  const raw = await launchHeadlessBrowser();
  try {
    const browser = guard(raw, { projectPath: urlPathOf(file), signal });
    const result = await probe({ file, film, browser });
    signal?.throwIfAborted();
    // A frame that throws would also crash the renderer.
    const crashes = result.errors.some((e) => e.startsWith("JavaScript"));
    if (!result.loaded || crashes) return { ...result, loaded: false, issues: result.errors };
    const report = await runReadcheck({ target: file, aspects: [film.aspect], samples: 10, browserInstance: browser });
    return { ...result, issues: [...result.errors, ...report.aspects[film.aspect].issues] };
  } finally {
    await raw.close();
  }
}

export async function mixAudio({ film, events, voice, dir, signal }) {
  const eventsFile = path.join(dir, "events.json");
  const out = path.join(dir, "mix.wav");
  fs.writeFileSync(eventsFile, JSON.stringify(events));
  const args = [path.join(REPO_ROOT, "core/audio/mix_master.py"), "--duration", String(film.duration), "--bgm", film.bgm, "--events-json", eventsFile, "--out", out];
  if (voice) args.push("--voice", voice);
  await run(resolvePythonBin(), args, { signal });
  return out;
}

/** Renders in parallel slices, then joins them with the audio. */
export async function renderFilm({ file, film, audio, dir, signal, onProgress }) {
  const total = Math.round(film.duration * FPS);
  const cores = os.availableParallelism();
  const workers = Math.max(1, Number(process.env.EXPLAINER_WORKERS) || Math.min(4, Math.floor(cores / 2) + 1));
  const size = Math.ceil(total / workers);
  let done = 0;
  const onShot = () => onProgress?.(++done / total);
  // One failed slice stops the others.
  const stop = new AbortController();
  const linked = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;

  const slices = Array.from({ length: workers }, (_, i) => ({
    from: i * size,
    frames: Math.min(size, total - i * size),
    out: path.join(dir, `part-${i}.mp4`),
  })).filter((s) => s.frames > 0);
  const results = await Promise.allSettled(
    slices.map(async (s) => {
      const raw = await launchHeadlessBrowser();
      try {
        await renderExplainer({
          target: file,
          aspect: film.aspect,
          fps: FPS,
          startTime: s.from / FPS,
          duration: s.frames / FPS,
          outMp4: s.out,
          browserInstance: guard(raw, { projectPath: urlPathOf(file), signal: linked, onShot }),
        });
      } catch (err) {
        stop.abort(err);
        throw err;
      } finally {
        await raw.close();
      }
    })
  );
  signal?.throwIfAborted();
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw stop.signal.reason || failed.reason;

  const list = path.join(dir, "parts.txt");
  const video = path.join(dir, "video.mp4");
  const partial = path.join(dir, "video.partial.mp4");
  fs.writeFileSync(list, slices.map((s) => `file '${path.basename(s.out)}'`).join("\n"));
  await run("ffmpeg", ["-y", "-v", "error", "-f", "concat", "-i", list, "-i", audio, "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-t", String(total / FPS), "-movflags", "+faststart", partial], { signal });
  fs.renameSync(partial, video);
  for (const f of [list, ...slices.map((s) => s.out)]) fs.rmSync(f);
  return video;
}
