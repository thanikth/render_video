import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { script as fakeScript, startFakeClaude } from "./fake-claude.mjs";

process.env.ANTHROPIC_API_KEY = "test";
const replies = {};
const fake = await startFakeClaude({ replies });
process.env.ANTHROPIC_BASE_URL = fake.url;

const { createServer } = await import("../server.mjs");
const jobs = await import("../lib/jobs.mjs");
const { chunkText, buildFilm, toSrt } = await import("../lib/timeline.mjs");
const { assembleHtml, inspectFilm, lintScene, SCENE_ASSETS } = await import("../lib/render.mjs");
const { styles, styleReference } = await import("../lib/styles.mjs");

let server;
let base;
const created = [];
before(async () => {
  jobs.loadJobs();
  server = createServer({ host: "127.0.0.1" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  fake.close();
  for (const id of created) fs.rmSync(jobs.projectDir(id), { recursive: true, force: true });
});
const post = (url, body) => fetch(base + url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const settings = { styleId: null, topic: "เครื่องบิน", brief: "", lang: "th", aspect: "9:16", seconds: 30, voice: "none", captions: true };

async function finish(id, seconds = 100) {
  for (let i = 0; i < seconds * 4; i++) {
    const job = jobs.getJob(id);
    if (!["queued", "running"].includes(job.status)) return job;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("job did not finish");
}

test("captions keep every word, fit the limit, and never overlap", () => {
  for (const lang of ["th", "en"]) {
    const narration = lang === "th" ? fakeScript.scenes[2].narration : "A jumbo jet weighs four hundred tonnes, yet air you cannot see lifts the whole thing.";
    const chunks = chunkText(narration, lang, 26);
    assert.equal(chunks.map((c) => c.text).join("").replace(/\s/g, ""), narration.replace(/\s/g, ""));
    for (const c of chunks) {
      assert.ok(c.text.length <= 27, c.text);
      assert.equal(narration.slice(c.from, c.to), c.text);
    }
  }
  const speech = { duration: 12, scenes: fakeScript.scenes.map((_, i) => ({ start: i * 3, end: i * 3 + 2.7, words: [] })) };
  const film = buildFilm({ id: "x", script: fakeScript, speech, lang: "th", aspect: "16:9", bgm: "bento_warm", showCaptions: true });
  assert.equal(film.scenes[0].start, 0);
  assert.equal(film.scenes.at(-1).end, film.duration);
  film.scenes.slice(1).forEach((s, i) => assert.equal(s.start, film.scenes[i].end));
  film.captions.slice(1).forEach((c, i) => assert.ok(c.start >= film.captions[i].end));
  assert.match(toSrt(film.captions), /^1\n00:00:00,250 --> /);
});

test("edits apply only when the target is unambiguous", () => {
  const { source, skipped } = jobs.applyEdits("a b b c", [
    { old_text: "a", new_text: "$&x" },
    { old_text: "b", new_text: "y" },
    { old_text: "zz", new_text: "y" },
    { old_text: "", new_text: "y" },
  ]);
  assert.equal(source, "$&x b b c");
  assert.equal(skipped.length, 3);
});

test("film data cannot break out of its script tag", () => {
  const html = assembleHtml('<!doctype html><html><head><script type="importmap">{"imports":{}}</script></head></html>', { title: "</script><script>x" });
  assert.equal(html.match(/importmap/g).length, 1);
  assert.ok(!html.includes("</script><script>x"));
  assert.equal(lintScene("Math.random()").length, 1);
});

test("every style has a card and a reference Claude can read", () => {
  assert.equal(styles.length, 132);
  for (const s of styles) {
    assert.ok(fs.existsSync(`docs/cards/${s.id}.webp`), s.id);
    const ref = styleReference(s.id);
    assert.ok(ref.notes && ref.demo.includes("st"), s.id);
    assert.ok(ref.demo.length < 135_000, s.id);
  }
});

test("only listed files are served, and other sites are refused", async () => {
  for (const url of ["/package.json", "/.env", "/web/server.mjs", "/projects/x/job.json", "/core/runtime/%2e%2e/cli.mjs"]) assert.equal((await fetch(base + url)).status, 404, url);
  assert.ok(!SCENE_ASSETS.test("/node_modules/three/build/../../../.env.js/x"));
  assert.match((await fetch(`${base}/demo/vox-halftone`)).headers.get("content-security-policy"), /^sandbox allow-scripts;/);
  assert.equal((await fetch(`${base}/api/jobs`, { method: "POST", body: "{}" })).status, 415);
  assert.equal((await post("/api/jobs", { ...settings, seconds: 9999 })).status, 400);
  assert.equal((await post("/api/jobs", { ...settings, styleId: "../x" })).status, 400);
});

test("topic ideas use real styles, and stay on a fixed style", async () => {
  const open = await (await post("/api/ideas", { styleId: null, hint: "", lang: "th" })).json();
  assert.deepEqual(open.ideas.map((i) => i.styleId), ["infographics-flat-motion", "vox-halftone", null]);
  const fixed = await (await post("/api/ideas", { styleId: "cyberpunk-glitch", hint: "", lang: "th" })).json();
  assert.ok(fixed.ideas.every((i) => i.styleId === "cyberpunk-glitch"));
});

test("a scene has no network or disk access and reports its errors", async () => {
  const dir = jobs.projectDir("test-guard");
  created.push("test-guard");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "index.html");
  const film = { id: "t", title: "t", lang: "en", aspect: "16:9", duration: 4, showCaptions: false, captions: [], scenes: [{ heading: "a", start: 0, end: 4 }] };
  const scene = (body) => `<!doctype html><html><head></head><body><script type="module">${body}</script></body></html>`;
  fs.writeFileSync(file, assembleHtml(scene(`await Promise.all(["https://example.com/", "/package.json"].map((u) => fetch(u).then(() => { throw new Error("reached " + u) }, () => 0))); undefinedThing();`), film));
  const result = await inspectFilm({ file, film });
  assert.equal(result.loaded, false);
  assert.ok(result.issues.some((i) => i.includes("undefinedThing")), result.issues.join("\n"));
  assert.ok(!result.issues.some((i) => i.includes("reached")));
});

test("a topic becomes a reviewed video, and a failed stage can be resumed", async () => {
  // The first scene attempt fails after the script is written.
  replies.scene = () => "no code here";
  const job = await (await post("/api/jobs", settings)).json();
  created.push(job.id);
  const failed = await finish(job.id);
  assert.equal(failed.status, "error");
  assert.equal(failed.stage, "scene");
  delete replies.scene;
  const scripts = () => fake.requests.filter((r) => r.kind === "script").length;
  const before = scripts();
  assert.equal((await post(`/api/jobs/${job.id}/retry`, {})).status, 200);
  const done = await finish(job.id);
  assert.equal(done.status, "done", done.error);
  assert.equal(scripts(), before, "the script must be reused");
  assert.equal(done.styleId, "infographics-flat-motion");
  assert.deepEqual(done.warnings, []);

  const reviews = fake.requests.filter((r) => r.kind === "review");
  assert.equal(reviews.length, 2);
  assert.match(JSON.stringify(reviews[0].body.messages), /Text collision/);
  assert.match(JSON.stringify(reviews[1].body.messages), /Automatic checks passed/);
  assert.ok(reviews[0].body.messages[0].content.some((b) => b.type === "image"));

  const video = await fetch(`${base}/projects/${job.id}/video.mp4`, { headers: { Range: "bytes=0-99" } });
  assert.equal(video.status, 206);
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", path.join(jobs.projectDir(job.id), "video.mp4")]));
  const [v, a] = probe.streams;
  assert.deepEqual([v.width, v.height, a.codec_type], [1080, 1920, "audio"]);
  const film = JSON.parse(fs.readFileSync(path.join(jobs.projectDir(job.id), "film.json")));
  assert.ok(Math.abs(Number(v.duration) - film.duration) < 0.1);
});
