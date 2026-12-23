/** Turns narration + speech timings into the scene and caption timeline of a film. */

// mix_master.py places the voice track this far into the film.
const VOICE_OFFSET = 0.25;
const TAIL = 1.1;
const MAX_CHARS = { th: [44, 26], en: [48, 28], zh: [22, 14], ja: [24, 14] };

const round = (n) => Math.round(n * 1000) / 1000;

/** Splits text into caption-sized chunks: between phrases where possible, otherwise between words. */
export function chunkText(text, lang, maxChars) {
  const words = new Intl.Segmenter(lang, { granularity: "word" });
  // Phrases end at a space (Thai) or punctuation; English phrases end only at punctuation.
  const phrase = lang === "en" ? /[^.,;:!?]+[.,;:!?]*\s*|[.,;:!?]+\s*/g : /[^\s。、，．！？!?]+[\s。、，．！？!?]*|[\s。、，．！？!?]+/g;
  const chunks = [];
  let start = 0;
  let line = "";
  const flush = () => {
    const lead = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (trimmed) chunks.push({ text: trimmed, from: start + lead, to: start + lead + trimmed.length });
    start += line.length;
    line = "";
  };
  for (const [part] of text.matchAll(phrase)) {
    if ((line + part).trim().length > maxChars) flush();
    if (part.trim().length <= maxChars) {
      line += part;
      continue;
    }
    // One phrase longer than a caption: split it into even pieces between words.
    const target = part.length / Math.ceil(part.length / maxChars);
    for (const { segment } of words.segment(part)) {
      const isWord = /[\p{L}\p{N}]/u.test(segment);
      if (isWord && line.trim() && ((line + segment).trim().length > maxChars || line.length >= target)) flush();
      line += segment;
    }
  }
  flush();
  return chunks;
}

/** Maps a character position to seconds using the spoken word boundaries. */
function charClock(text, spoken) {
  const points = [[0, spoken.start]];
  let cursor = 0;
  for (const w of spoken.words) {
    const at = text.indexOf(w.text, cursor);
    if (at < 0) continue;
    points.push([at, w.start], [at + w.text.length, w.end]);
    cursor = at + w.text.length;
  }
  points.push([text.length, spoken.end]);
  return (pos) => {
    for (let i = 1; i < points.length; i++) {
      const [c0, t0] = points[i - 1];
      const [c1, t1] = points[i];
      if (pos <= c1) return c1 === c0 ? t0 : t0 + ((pos - c0) / (c1 - c0)) * (t1 - t0);
    }
    return spoken.end;
  };
}

export function buildFilm({ id, script, speech, lang, aspect, bgm, showCaptions }) {
  const maxChars = (MAX_CHARS[lang] || MAX_CHARS.en)[aspect === "9:16" ? 1 : 0];
  const duration = round(VOICE_OFFSET + speech.duration + TAIL);
  const starts = speech.scenes.map((s, i) => (i === 0 ? 0 : round(s.start + VOICE_OFFSET - 0.18)));
  const captions = [];
  const scenes = script.scenes.map((scene, i) => {
    const clock = charClock(scene.narration, speech.scenes[i]);
    for (const c of chunkText(scene.narration, lang, maxChars)) {
      captions.push({ start: round(clock(c.from) + VOICE_OFFSET), end: round(clock(c.to) + VOICE_OFFSET), text: c.text });
    }
    return {
      heading: scene.heading,
      keyFigure: scene.keyFigure,
      narration: scene.narration,
      start: starts[i],
      end: i + 1 < starts.length ? starts[i + 1] : duration,
    };
  });
  captions.forEach((c, i) => {
    const next = captions[i + 1];
    if (next && next.start - c.end < 0.5) c.end = next.start;
    else c.end = round(c.end + 0.25);
  });
  return { id, title: script.title, lang, aspect, bgm, duration, showCaptions, scenes, captions };
}

export function toSrt(captions) {
  const stamp = (sec) => {
    const ms = Math.round(sec * 1000);
    const part = (n, size = 2) => String(Math.floor(n)).padStart(size, "0");
    return `${part(ms / 3600000)}:${part((ms / 60000) % 60)}:${part((ms / 1000) % 60)},${part(ms % 1000, 3)}`;
  };
  return captions.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.text}\n`).join("\n");
}
