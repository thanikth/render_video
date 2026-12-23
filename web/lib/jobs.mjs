/** Job queue: script → voice → scene code → QA and review → audio mix → render. One film at a time. */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { REPO_ROOT, resolvePythonBin } from "../../core/render/server.mjs";
import { styleById } from "./styles.mjs";
import { buildFilm, toSrt } from "./timeline.mjs";
import { assembleHtml, inspectFilm, lintScene, mixAudio, renderFilm } from "./render.mjs";
import * as claude from "./claude.mjs";

export const PROJECTS_DIR = path.join(REPO_ROOT, "out/studio");
export const STAGES = ["script", "voice", "scene", "review", "render"];
export const VOICES = {
  th: { male: "th-TH-NiwatNeural", female: "th-TH-PremwadeeNeural" },
  en: { male: "en-US-ChristopherNeural", female: "en-US-AriaNeural" },
  zh: { male: "zh-CN-YunxiNeural", female: "zh-CN-XiaoxiaoNeural" },
  ja: { male: "ja-JP-KeitaNeural", female: "ja-JP-NanamiNeural" },
};
const REVIEW_ROUNDS = 3;

const jobs = new Map();
const controllers = new Map();
const queue = [];
let working = false;

export const projectDir = (id) => path.join(PROJECTS_DIR, id);
const fileOf = (job, name) => path.join(projectDir(job.id), name);
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
function writeFile(file, content) {
  fs.writeFileSync(`${file}.tmp`, content);
  fs.renameSync(`${file}.tmp`, file);
}
const save = (job) => writeFile(fileOf(job, "job.json"), JSON.stringify(job, null, 2));

export function loadJobs() {
  fs.mkdirSync(PROJECTS_DIR, { recursive: true });
  for (const id of fs.readdirSync(PROJECTS_DIR)) {
    const file = path.join(PROJECTS_DIR, id, "job.json");
    if (!fs.existsSync(file)) continue;
    const job = readJson(file);
    if (job.status === "running" || job.status === "queued") {
      job.status = "error";
      job.error = "เซิร์ฟเวอร์ปิดไประหว่างทำงาน กดทำต่อเพื่อเริ่มจากขั้นที่ค้างไว้";
    }
    jobs.set(id, job);
  }
}

export const listJobs = () => [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt);

export function getJob(id) {
  const job = jobs.get(id);
  if (!job) return null;
  const script = fs.existsSync(fileOf(job, "script.json")) ? readJson(fileOf(job, "script.json")) : null;
  return {
    ...job,
    queuePosition: job.status === "queued" ? queue.indexOf(id) + 1 : 0,
    script: script && { title: script.title, scenes: script.scenes.map(({ heading, narration }) => ({ heading, narration })) },
    files: {
      preview: fs.existsSync(fileOf(job, "index.html")),
      video: fs.existsSync(fileOf(job, "video.mp4")),
      subtitles: fs.existsSync(fileOf(job, "captions.srt")),
    },
  };
}

export function createJob(input) {
  const id = `${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${randomBytes(4).toString("hex")}`;
  const job = { id, input, styleId: input.styleId, title: input.topic || null, status: "queued", stage: "script", progress: 0, detail: "", warnings: [], error: null, createdAt: Date.now() };
  fs.mkdirSync(projectDir(id), { recursive: true });
  jobs.set(id, job);
  enqueue(job);
  return job;
}

export function retryJob(id) {
  const job = jobs.get(id);
  if (!job || !["error", "cancelled"].includes(job.status)) return null;
  Object.assign(job, { status: "queued", error: null, progress: 0, detail: "" });
  enqueue(job);
  return job;
}

export function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return null;
  const waiting = queue.indexOf(id);
  if (waiting >= 0) {
    queue.splice(waiting, 1);
    job.status = "cancelled";
    save(job);
  } else controllers.get(id)?.abort();
  return job;
}

function enqueue(job) {
  save(job);
  queue.push(job.id);
  work();
}

async function work() {
  if (working) return;
  working = true;
  while (queue.length) {
    const job = jobs.get(queue.shift());
    const controller = new AbortController();
    controllers.set(job.id, controller);
    job.status = "running";
    try {
      await produce(job, controller.signal);
      Object.assign(job, { status: "done", progress: 1, detail: "", finishedAt: Date.now() });
    } catch (err) {
      if (controller.signal.aborted) job.status = "cancelled";
      else {
        console.error(`[${job.id}]`, err);
        Object.assign(job, { status: "error", error: claude.explainError(err) });
      }
    }
    controllers.delete(job.id);
    save(job);
  }
  working = false;
}

function speak({ job, script, signal }) {
  const { lang, voice } = job.input;
  const out = fileOf(job, "voice.wav");
  fs.rmSync(out, { force: true });
  return new Promise((resolve, reject) => {
    const child = spawn(resolvePythonBin(), [path.join(REPO_ROOT, "web/lib/tts.py"), out], { signal });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolve(JSON.parse(stdout));
      console.error(`[${job.id}] ${stderr.trim()}`);
      reject(
        /ModuleNotFoundError/.test(stderr)
          ? new claude.UserError("ยังไม่ได้ติดตั้งไลบรารี Python รัน pip install -r web/requirements.txt แล้วกดทำต่อ")
          : new claude.UserError("พากย์เสียงไม่สำเร็จ บริการเสียงอาจไม่ตอบสนอง กดทำต่อเพื่อลองใหม่ หรือสร้างใหม่โดยเลือก “ไม่พากย์”")
      );
    });
    child.stdin.end(JSON.stringify({ lang, voice: VOICES[lang][voice] || null, scenes: script.scenes.map((s) => s.narration) }));
  });
}

/** Applies edits in order. Edits whose old_text is missing or ambiguous are skipped and reported. */
export function applyEdits(source, edits) {
  const skipped = [];
  for (const { old_text, new_text } of edits) {
    const at = old_text ? source.indexOf(old_text) : -1;
    if (at < 0 || source.indexOf(old_text, at + 1) >= 0) {
      skipped.push(`An earlier edit was not applied because its old_text ${at < 0 ? "was not found" : "occurs more than once"}: ${JSON.stringify(old_text.slice(0, 120))}`);
      continue;
    }
    source = source.slice(0, at) + new_text + source.slice(at + old_text.length);
  }
  return { source, skipped };
}

/** Each stage leaves a file behind, so a retried job picks up at the stage that failed. */
async function produce(job, signal) {
  const { input } = job;
  const dir = projectDir(job.id);
  const has = (name) => fs.existsSync(fileOf(job, name));
  const enter = (stage, detail) => {
    signal.throwIfAborted();
    Object.assign(job, { stage, detail, progress: 0 });
    save(job);
  };

  enter("script", input.topic ? "กำลังเขียนบท" : "AI กำลังเลือกเรื่องและเขียนบท");
  if (!has("script.json")) {
    const script = await claude.writeScript({ ...input, signal });
    writeFile(fileOf(job, "script.json"), JSON.stringify(script, null, 2));
  }
  const script = readJson(fileOf(job, "script.json"));
  job.title = script.title;
  job.styleId = script.styleId;

  enter("voice", input.voice === "none" ? "กำลังจัดจังหวะเวลา" : "กำลังพากย์เสียง");
  if (!has("film.json")) {
    const speech = await speak({ job, script, signal });
    job.warnings = [];
    const film = buildFilm({
      id: job.id, script, speech, lang: input.lang, aspect: input.aspect,
      bgm: styleById.get(script.styleId).bgm || "editorial_pulse", showCaptions: input.captions,
    });
    writeFile(fileOf(job, "captions.srt"), toSrt(film.captions));
    writeFile(fileOf(job, "film.json"), JSON.stringify(film, null, 2));
  }
  const film = readJson(fileOf(job, "film.json"));
  const context = { script, film, styleId: script.styleId, signal };

  enter("scene", "กำลังอ่านสไตล์ต้นฉบับ");
  if (!has("scene.html")) {
    const html = await claude.authorScene({
      ...context,
      onProgress: (chars) => (job.detail = `เขียนโค้ดฉากแล้ว ${chars.toLocaleString("en-US")} ตัวอักษร`),
    });
    writeFile(fileOf(job, "scene.html"), html);
  }

  enter("review", "กำลังตรวจภาพ");
  const page = fileOf(job, "index.html");
  if (!has("events.json")) {
    let best = null;
    let skipped = [];
    for (let round = 0; round <= REVIEW_ROUNDS; round++) {
      signal.throwIfAborted();
      job.progress = round / (REVIEW_ROUNDS + 1);
      job.detail = round ? `กำลังตรวจภาพหลังแก้รอบที่ ${round}` : "กำลังตรวจภาพทุกฉาก";
      const html = fs.readFileSync(fileOf(job, "scene.html"), "utf8");
      writeFile(page, assembleHtml(html, film));
      const check = await inspectFilm({ file: page, film, signal });
      const issues = [...check.issues, ...lintScene(html)];
      // Keep the soundest version, preferring the later one on a tie.
      if (check.loaded && (!best || issues.length <= best.issues.length)) best = { html, issues, events: check.events };
      if (round === REVIEW_ROUNDS) break;

      job.detail = "AI กำลังดูภาพและแก้จุดที่ไม่เรียบร้อย";
      let edits;
      try {
        ({ edits } = await claude.reviewScene({ ...context, html, issues: [...issues, ...skipped].slice(0, 40), frames: check.frames }));
      } catch (err) {
        // A failed review should not discard a film that already passes the checks.
        if (signal.aborted || !best || best.issues.length) throw err;
        job.warnings.push("AI ตรวจภาพรอบสุดท้ายไม่สำเร็จ แต่การตรวจอัตโนมัติผ่านแล้ว");
        break;
      }
      if (!edits.length && check.loaded) break;
      const result = applyEdits(html, edits);
      skipped = result.skipped;
      if (result.source === html && check.loaded && !issues.length) break;
      writeFile(fileOf(job, "scene.html"), result.source);
    }
    if (!best) {
      fs.rmSync(fileOf(job, "scene.html"));
      throw new claude.UserError("AI แก้โค้ดฉากให้ทำงานไม่สำเร็จ กดทำต่อเพื่อให้เขียนฉากใหม่");
    }
    if (best.issues.length) job.warnings.push(`ยังเหลือจุดที่การตรวจอัตโนมัติติง ${best.issues.length} จุด ลองดูวิดีโอก่อนนำไปใช้`);
    writeFile(fileOf(job, "scene.html"), best.html);
    writeFile(page, assembleHtml(best.html, film));
    const cues = best.events.filter((e) => Number.isFinite(e?.t) && typeof e.sfx === "string");
    writeFile(fileOf(job, "events.json"), JSON.stringify(cues));
  }

  enter("render", "กำลังผสมเสียง");
  const voice = has("voice.wav") ? fileOf(job, "voice.wav") : null;
  const audio = await mixAudio({ film, events: readJson(fileOf(job, "events.json")), voice, dir, signal });
  job.detail = "กำลังเรนเดอร์ทีละเฟรม";
  await renderFilm({ file: page, film, audio, dir, signal, onProgress: (p) => (job.progress = p) });
}
