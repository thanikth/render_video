/**
 * Bridge between a generated scene and the explainer-video stage.
 * The server injects window.FILM (script, timings, captions, language), so timings can be
 * re-synthesised without touching the scene code.
 */
import { ExplainerStage } from "/core/runtime/stage.js";

export const film = window.FILM;

const WEIGHTS = [400, 500, 600, 700];
const FACE = (family) =>
  WEIGHTS.map(
    (w) => `@font-face{font-family:"${family}";font-weight:${w};
src:url(/node_modules/@fontsource/ibm-plex-sans-thai/files/ibm-plex-sans-thai-thai-${w}-normal.woff2) format("woff2");
unicode-range:U+02D7,U+0303,U+0331,U+0E01-0E3A,U+0E3F-0E5B,U+200C-200D,U+25CC;}`
  ).join("\n");

async function loadFonts() {
  if (film.lang !== "th") return;
  const style = document.createElement("style");
  // "Inter" heads the stage's default font stacks; aliasing it covers default text and captions.
  style.textContent = FACE("Film Thai") + FACE("Inter");
  document.head.append(style);
  await Promise.all(
    ["Film Thai", "Inter"].flatMap((f) => WEIGHTS.map((w) => document.fonts.load(`${w} 40px "${f}"`, "กี่ที่")))
  );
}

/** Creates the stage. `captions` styles the subtitle strip, which is always drawn last. */
export async function createFilm({ bg = "#0B0F17", events = [], captions = {} } = {}) {
  await loadFonts();
  const st = new ExplainerStage({
    id: film.id,
    title: film.title,
    duration: film.duration,
    fps: 30,
    bg,
    events,
    bgm: film.bgm,
    captions: film.captions,
    chapters: film.scenes.map((s) => ({ title: s.heading, start: s.start, end: s.end })),
  });
  const start = st.start.bind(st);
  st.start = (render) =>
    start((t, stage) => {
      render(t, stage);
      if (!film.showCaptions) return;
      stage.ctx.setTransform(1, 0, 0, 1, 0, 0);
      stage.drawCaptions(t, film.captions, { size: stage.isPortrait ? 48 : 44, ...captions });
    });
  return st;
}

/** Usable rectangle for scene content: inside the safe area and clear of the subtitle strip. */
export function contentArea(st) {
  const { left, right, top } = st.safe;
  const bottom = st.safe.bottom - (film.showCaptions ? (st.isPortrait ? 120 : 96) : 0);
  return { left, right, top, bottom, w: right - left, h: bottom - top, cx: (left + right) / 2, cy: (top + bottom) / 2 };
}

/** Active scene: { index, scene, local (seconds since start), p (0..1 progress) }. */
export function sceneAt(t) {
  let index = film.scenes.findIndex((s) => t < s.end);
  if (index < 0) index = film.scenes.length - 1;
  const scene = film.scenes[index];
  const local = t - scene.start;
  return { index, scene, local, p: Math.min(1, Math.max(0, local / (scene.end - scene.start))) };
}

const segmenter = new Intl.Segmenter(film.lang, { granularity: "word" });

/** Word-aware line breaking that also works for Thai, Chinese and Japanese. */
export function wrapText(st, text, maxWidth, { size = 48, weight = 700, family = "Inter, sans-serif", style = "normal" } = {}) {
  const ctx = st.ctx;
  ctx.save();
  ctx.font = `${style} ${weight} ${size}px ${family}`;
  const lines = [];
  let line = "";
  for (const { segment } of segmenter.segment(String(text))) {
    if (segment === "\n" || (line && ctx.measureText((line + segment).trimEnd()).width > maxWidth)) {
      lines.push(line.trim());
      line = segment.trimStart();
    } else line += segment;
  }
  if (line.trim()) lines.push(line.trim());
  ctx.restore();
  return lines;
}

/** Draws wrapped text through st.drawText (so QA sees it). Returns the height used. */
export function drawWrapped(st, text, x, y, maxWidth, opts = {}) {
  const size = opts.size ?? 48;
  const lineHeight = opts.lineHeight ?? size * (film.lang === "th" ? 1.45 : 1.2);
  const lines = wrapText(st, text, maxWidth, opts);
  lines.forEach((l, i) => st.drawText(l, x, y + i * lineHeight, { family: "Inter, sans-serif", ...opts, size, maxWidth }));
  return lines.length * lineHeight;
}
