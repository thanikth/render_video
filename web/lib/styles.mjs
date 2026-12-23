import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../../core/render/server.mjs";
import { loadAllStyles } from "../../core/scripts/build-catalog.mjs";

const MAX_LINE = 3000;
const MAX_SOURCE = 130_000;

export const styles = loadAllStyles();
export const styleById = new Map(styles.map((s) => [s.id, s]));

export const publicStyles = styles.map((s) => ({
  id: s.id,
  category: s.station,
  title: s.titleEn,
  tagline: s.taglineEn,
  bestFor: s.bestForEn || [],
  tech: s.tech || [],
  palette: s.palette || [],
  channel: s.benchmarkChannel?.name || null,
}));

/** One line per style, for prompts where Claude picks the style. */
export const styleMenu = styles
  .map((s) => `${s.id} | ${s.titleEn} | best for: ${(s.bestForEn || []).join(", ")}`)
  .join("\n");

/** Demo source with embedded images and data tables elided, marked where they were. */
function readDemo(id) {
  const html = fs.readFileSync(path.join(REPO_ROOT, "styles", id, "demo/index.html"), "utf8");
  let source = html
    .split("\n")
    .map((l) => (l.length > MAX_LINE ? `${l.slice(0, 300)} /* …${l.length - 300} characters of embedded data omitted… */` : l))
    .join("\n");
  if (source.length > MAX_SOURCE) {
    const cut = source.length - MAX_SOURCE;
    source = `${source.slice(0, 95_000)}\n/* …${cut} characters omitted from the middle of this file… */\n${source.slice(-35_000)}`;
  }
  return source;
}

/** Everything Claude needs to work in a style: design notes, demo source, and the runtime it imports. */
export function styleReference(id) {
  const demo = readDemo(id);
  const modules = new Set(["/core/runtime/stage.js", "/core/runtime/motion.js"]);
  for (const [, file] of demo.matchAll(/from\s*["'](\/core\/runtime\/[\w-]+\.js)["']/g)) modules.add(file);
  return {
    notes: fs.readFileSync(path.join(REPO_ROOT, "styles", id, "STYLE.md"), "utf8"),
    demo,
    modules: [...modules].map((file) => ({ file, source: fs.readFileSync(path.join(REPO_ROOT, file), "utf8") })),
  };
}
