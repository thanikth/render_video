import Anthropic from "@anthropic-ai/sdk";
import { styleById, styleMenu, styleReference } from "./styles.mjs";

export const MODEL = process.env.EXPLAINER_MODEL || "claude-opus-5-6";
const LANG_NAME = { th: "Thai", en: "English", zh: "Simplified Chinese", ja: "Japanese" };
// Spoken characters per second for each narration voice.
const SPEECH_RATE = { th: 14, en: 15, zh: 4.8, ja: 6.5 };

let client;
const getClient = () => (client ??= new Anthropic());

/** An error whose message is already written for the person using the site. */
export class UserError extends Error {}

export function explainError(err) {
  if (err instanceof UserError) return err.message;
  if (err instanceof Anthropic.AuthenticationError || /authentication method|apiKey|credentials/i.test(err?.message || ""))
    return "ยังไม่ได้ตั้งค่า Claude API key หรือ key ไม่ถูกต้อง ใส่ ANTHROPIC_API_KEY ในไฟล์ .env แล้วเปิดเซิร์ฟเวอร์ใหม่";
  if (err instanceof Anthropic.PermissionDeniedError) return "API key นี้ไม่มีสิทธิ์ใช้งานโมเดลที่ตั้งไว้";
  if (err instanceof Anthropic.NotFoundError) return `ไม่พบโมเดล ${MODEL} ตรวจค่า EXPLAINER_MODEL`;
  if (err instanceof Anthropic.RateLimitError) return "เรียก Claude API ถี่เกินโควตา รอสักครู่แล้วกดทำต่อ";
  if (err instanceof Anthropic.APIConnectionError) return "เชื่อมต่อ Claude API ไม่ได้ ตรวจอินเทอร์เน็ตแล้วกดทำต่อ";
  if (err instanceof Anthropic.APIError) return `Claude API ตอบกลับข้อผิดพลาด: ${err.message}`;
  return err?.message || String(err);
}

let verified = false;
/** Free call that proves both the credentials and the model id work. */
export async function checkClaude() {
  if (verified) return { ok: true, model: MODEL };
  try {
    await getClient().models.retrieve(MODEL, {}, { timeout: 10_000, maxRetries: 0 });
    verified = true;
    return { ok: true, model: MODEL };
  } catch (err) {
    return { ok: false, model: MODEL, reason: explainError(err) };
  }
}

async function ask({ system, content, schema, effort, maxTokens, signal, onText }) {
  for (let attempt = 0; ; attempt++) {
    const stream = getClient().beta.messages.stream(
      {
        model: MODEL,
        max_tokens: maxTokens,
        // If a safety classifier declines, the API retries on a suitable model within the same call.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system,
        messages: [{ role: "user", content }],
        output_config: { effort, ...(schema && { format: { type: "json_schema", schema } }) },
      },
      { signal }
    );
    if (onText) stream.on("text", onText);
    const message = await stream.finalMessage();
    if (message.stop_reason === "schema_enforcement_failed" && attempt === 0) continue;
    if (message.stop_reason === "refusal") throw new UserError("Claude ปฏิเสธที่จะทำหัวข้อนี้ ลองปรับหัวข้อหรือรายละเอียดใหม่");
    if (message.stop_reason === "max_tokens") throw new UserError("คำตอบของ Claude ยาวเกินกำหนด กดทำต่อเพื่อลองใหม่");
    if (message.stop_reason !== "end_turn") throw new Error(`Claude stopped early: ${message.stop_reason}`);
    const text = message.content.filter((b) => b.type === "text").map((b) => b.text);
    // After a mid-reply fallback the text can be split across blocks.
    return schema ? JSON.parse(text.join("")) : text.join("");
  }
}

const object = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const string = (description) => ({ type: "string", description });

/* ---------- Topics ---------- */

export async function suggestTopics({ styleId, hint, lang, avoid = [], signal }) {
  const style = styleById.get(styleId);
  const { ideas } = await ask({
    signal,
    effort: "low",
    maxTokens: 16000,
    schema: object({
      ideas: {
        type: "array",
        items: object({
          title: string("The video title, at most 60 characters"),
          angle: string("One sentence: what the viewer finds out and why it is surprising"),
          styleId: string("The style id this idea suits best"),
        }),
      },
    }),
    system: `You plan short explainer videos. Every title makes one specific promise a curious viewer would click, based on well-established facts. Cover varied subjects. Write title and angle in ${LANG_NAME[lang]}.`,
    content: [
      `Suggest 6 video topics.`,
      hint && `The user is interested in: ${hint}`,
      style
        ? `The visual style is fixed: styleId "${style.id}", ${style.titleEn}. ${style.taglineEn} Best for: ${(style.bestForEn || []).join(", ")}. Suggest topics this style shows off.`
        : `Pick the best style for each topic from this list (id | name | uses):\n${styleMenu}`,
      avoid.length && `Already suggested, so do not repeat: ${avoid.join("; ")}`,
    ]
      .filter(Boolean)
      .join("\n\n"),
  });
  return ideas.map((i) => ({ ...i, styleId: style ? style.id : styleById.has(i.styleId) ? i.styleId : null }));
}

/* ---------- Script ---------- */

export async function writeScript({ topic, brief, styleId, lang, seconds, signal }) {
  const style = styleById.get(styleId);
  const chars = Math.round(seconds * SPEECH_RATE[lang] * 0.93);
  const sceneCount = Math.max(4, Math.round(seconds / 7.5));
  const script = await ask({
    signal,
    effort: "medium",
    maxTokens: 32000,
    schema: object({
      styleId: string("The id of the visual style"),
      title: string("The video title, at most 60 characters"),
      scenes: {
        type: "array",
        items: object({
          heading: string("On-screen headline, at most 28 characters"),
          keyFigure: { anyOf: [{ type: "string" }, { type: "null" }], description: "One number or short term worth showing large, or null" },
          narration: string("What the narrator says, written to be spoken"),
          visual: string("In English: the object, action and camera move that show this idea without words"),
        }),
      },
    }),
    system: `You write narration and shot plans for short explainer videos that are drawn entirely in code.

- Open on a paradox, a stark number or a physical contrast. No greeting, no "in this video".
- Each scene carries one idea and follows from the scene before it. Finish on a takeaway that answers the opening.
- Use only facts you are confident are well established. Leave a number out if you are unsure of it.
- Narration is plain spoken ${LANG_NAME[lang]}: short sentences, no markdown, no emoji, no stage directions. Spell out symbols the voice would stumble on.${lang === "th" ? " Put a space between Thai clauses where the narrator should breathe." : ""}
- Visuals are physical things that happen (something fills, breaks, stretches, travels). Vary subject, scale and framing between scenes. No photos, logos or real people's likenesses are available.
- title, heading, keyFigure and narration are in ${LANG_NAME[lang]}.`,
    content: [
      topic ? `Topic: ${topic}` : `Choose the topic yourself: something specific and surprising that shows off the visual style.`,
      brief && `Details from the user: ${brief}`,
      `Write ${sceneCount} scenes. The narration of all scenes together should be about ${chars} characters, which is ${seconds} seconds of speech.`,
      style
        ? `Visual style: "${style.id}", ${style.titleEn}. ${style.taglineEn} Techniques: ${(style.tech || []).join(", ")}.`
        : `Choose the visual style that best fits, from this list (id | name | uses):\n${styleMenu}`,
    ]
      .filter(Boolean)
      .join("\n\n"),
  });
  script.styleId = style ? style.id : script.styleId;
  if (!styleById.has(script.styleId)) script.styleId = "vox-halftone";
  script.scenes = script.scenes.filter((s) => s.narration.trim());
  if (!script.scenes.length) throw new Error("Claude returned a script without scenes");
  return script;
}

/* ---------- Scene code ---------- */

const AUTHOR_SYSTEM = `You are a motion designer who builds explainer videos as one HTML file of deterministic canvas and Three.js code. You get a finished script with exact timings and a reference style. You return a new film about the new topic that looks like it came from the same studio as the reference.

Take from the reference: palette, typography, materials, lighting, texture, camera language, transitions and level of detail. Do not take its subject, its text or its geometry unless the new topic needs them. Design new imagery for every scene, with as much craft as the demo.

## How the file works

A headless browser calls seekTo(t) for every frame and takes a screenshot. The picture must depend only on t: no Math.random, Date, performance.now, timers, CSS animation or state carried between frames. Frames are rendered out of order. Use createRng(seed) and noise2D from motion.js. Build geometry, textures and offscreen canvases once, before st.start.

The film API is served at /web/runtime/film.js:

\`\`\`js
import { film, createFilm, contentArea, sceneAt, wrapText, drawWrapped } from "/web/runtime/film.js";
import { clamp, lerp, smoothstep, Easing, createRng } from "/core/runtime/motion.js";

const S = film.scenes;              // [{ heading, keyFigure, narration, start, end }]
const st = await createFilm({       // an ExplainerStage; use this in place of new ExplainerStage(...)
  bg: "#101820",
  events: [{ t: S[1].start, sfx: "whoosh", gain: 0.6 }],
  captions: { bg: "rgba(…)", color: "#…", accent: "#…" },   // colours of the subtitle strip, matched to the style
});
st.start((t, st) => {
  const { index, scene, local, p } = sceneAt(t);   // local = seconds into the scene, p = 0..1
  const area = contentArea(st);                    // { left, right, top, bottom, w, h, cx, cy }
});
\`\`\`

- film.duration, film.title, film.lang and film.captions are available too. Take every cut and beat from film.scenes; never write absolute times.
- createFilm draws the subtitles last, below contentArea. Do not draw the narration yourself. Backgrounds and imagery fill the whole frame (st.W × st.H); text and key objects stay inside contentArea.
- Draw all text with st.drawText, st.drawChip, or drawWrapped(st, text, x, y, maxWidth, { size, weight, color, align, lineHeight }). wrapText returns the lines. These break lines correctly in every language; st.drawParagraph does not.
- "three" and "three/addons/…" are import-mapped. Other imports: the /core/runtime modules shown in the reference. There is no network, and no external images, fonts or data. Where the reference embeds photos, maps or datasets, draw your own instead.
- Sound effects: paper_flip, marker, whoosh, pop, click, keystroke, riser, sub_drop, chime, radar_ping, data_tick, glitch, shutter, stamp. Place one at each cut and on the main visual beats, gain 0.4 to 0.8.

## What makes it good

- The first frame is already a composed picture, not an empty background.
- Something meaningful moves all the time, and the picture changes state at least every 3 to 4 seconds. The camera moves with purpose.
- Someone watching without sound can tell what each scene is about from the imagery. At most one headline and one short supporting label or figure at a time.
- Text never overlaps other text, never leaves the frame, and contrasts strongly with what is behind it. At 1920×1080, body labels are at least 30px and headlines at least 64px; at 1080×1920, at least 34px and 72px.
- Rendering runs on a CPU without a graphics card. In Three.js keep one renderer, shadow maps at 1024 or below, and well under 150k triangles; no heavy per-pixel loops each frame.`;

const THAI_TYPE = `On-screen text is Thai. Put "Film Thai" first in every font-family you set, for example '"Film Thai", Georgia, serif': it holds only Thai glyphs, so Latin letters and digits still use the next font. Weights 400 to 700 exist. Leave letterSpacing at 0 for Thai. Use a line height of at least 1.4, because vowels and tone marks stack above and below the line.`;

function authorPrompt({ script, film, styleId }) {
  const style = styleById.get(styleId);
  const ref = styleReference(styleId);
  const portrait = film.aspect === "9:16";
  const reference = `<reference_style id="${style.id}" name="${style.titleEn}">
<design_notes>
${ref.notes}
</design_notes>
<demo_source>
${ref.demo}
</demo_source>
${ref.modules.map((m) => `<runtime_module path="${m.file}">\n${m.source}\n</runtime_module>`).join("\n")}
</reference_style>`;
  const scenes = film.scenes.map((s, i) => ({ index: i, ...s, visual: script.scenes[i].visual }));
  const brief = `<film>
Title: ${film.title}
Language of on-screen text: ${LANG_NAME[film.lang]}
Frame: ${portrait ? "1080×1920 portrait (st.isPortrait is true). Compose for a tall frame." : "1920×1080 landscape"}
Duration: ${film.duration} s
Scenes:
${JSON.stringify(scenes, null, 2)}
</film>
${film.lang === "th" ? `\n${THAI_TYPE}\n` : ""}`;
  return [
    // Review rounds resend the same reference, so cache it.
    { type: "text", text: reference, cache_control: { type: "ephemeral" } },
    { type: "text", text: brief },
  ];
}

export async function authorScene({ script, film, styleId, signal, onProgress }) {
  let length = 0;
  const reply = await ask({
    signal,
    effort: "high",
    maxTokens: 128000,
    system: AUTHOR_SYSTEM,
    content: [...authorPrompt({ script, film, styleId }), { type: "text", text: "Write the film. Reply with the complete HTML file in one ```html code block and nothing else." }],
    onText: (delta) => onProgress?.((length += delta.length)),
  });
  const html = reply.match(/<!doctype html[\s\S]*<\/html>/i)?.[0];
  if (!html) throw new UserError("Claude ไม่ได้ส่งโค้ดฉากที่ใช้ได้กลับมา กดทำต่อเพื่อลองใหม่");
  return html;
}

/** Shows Claude its own film (frames + automatic findings) and returns the edits it wants. */
export async function reviewScene({ script, film, styleId, html, issues, frames, signal }) {
  const content = [
    ...authorPrompt({ script, film, styleId }),
    { type: "text", text: `You already wrote this film:\n\n<current_file>\n${html}\n</current_file>` },
    ...frames.flatMap((f) => [
      { type: "text", text: `Frame at ${f.t.toFixed(2)} s, scene ${f.scene}, ${f.label}:` },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: f.jpeg.toString("base64") } },
    ]),
    {
      type: "text",
      text: `${issues.length ? `Automatic checks found:\n${issues.map((i) => `- ${i}`).join("\n")}` : "Automatic checks passed."}

Review the film. Fix every automatic finding, and anything in the frames that a viewer would notice: unreadable, clipped or overlapping text, an empty or confusing frame, a subject that does not match the narration, a drift from the reference style. Leave matters of taste alone.

Return your changes as edits. Each old_text must be copied exactly from the current file and occur exactly once in it. Return an empty list if the film is ready.`,
    },
  ];
  return ask({
    signal,
    effort: "medium",
    maxTokens: 64000,
    system: AUTHOR_SYSTEM,
    content,
    schema: object({
      edits: { type: "array", items: object({ old_text: { type: "string" }, new_text: { type: "string" } }) },
    }),
  });
}
