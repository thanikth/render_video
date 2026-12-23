const $ = (selector, root = document) => root.querySelector(selector);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const [k, v] of Object.entries(props)) if (k.includes("-")) node.setAttribute(k, v);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
};

async function api(path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("ต่อเซิร์ฟเวอร์ไม่ได้ ตรวจว่ายังเปิด npm run web อยู่");
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

const CATEGORIES = {
  "05-finance-maps": "ธุรกิจ การเงิน แผนที่",
  "03-ai-tech": "AI และเทคโนโลยี",
  "06-science-3d": "วิทยาศาสตร์ 3D",
  "04-documentary": "สารคดี สืบสวน",
  "01-product-launch": "เปิดตัวสินค้า แอป",
  "02-viral-shorts": "คลิปสั้นไวรัล",
  "07-courses-books": "จิตวิทยา หนังสือ",
  "08-creative-brand": "งานภาพยนตร์ ศิลป์",
};
const STAGES = { script: "เขียนบท", voice: "พากย์เสียง", scene: "สร้างฉากตามสไตล์", review: "ตรวจและแก้ภาพ", render: "เรนเดอร์วิดีโอ" };

let styles = [];
const styleOf = (id) => styles.find((s) => s.id === id);
const thumb = (id) => (id ? el("img", { src: `/cards/${id}.webp`, alt: "", loading: "lazy" }) : el("span", { className: "mark" }, "AI"));

/* ---------- Create page ---------- */

const form = $("#form");
let selected = null; // null = AI picks the style
let category = null;
let ideas = [];

function renderCategories() {
  const button = (id, label) => {
    const b = el("button", { type: "button", "aria-pressed": String(category === id) }, label);
    b.onclick = () => {
      category = id;
      renderCategories();
      renderStyles();
    };
    return b;
  };
  $("#categories").replaceChildren(
    button(null, `ทั้งหมด ${styles.length}`),
    ...Object.entries(CATEGORIES).map(([id, label]) => button(id, `${label} ${styles.filter((s) => s.category === id).length}`))
  );
}

function renderStyles() {
  const words = $("#search").value.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = styles.filter((s) => {
    const haystack = [s.id, s.title, s.tagline, s.channel, ...s.bestFor, ...s.tech].join(" ").toLowerCase();
    return (!category || s.category === category) && words.every((w) => haystack.includes(w));
  });
  const pick = (id, ...content) => {
    const b = el("button", { type: "button", "aria-pressed": String(selected === id) }, ...content);
    b.dataset.style = id ?? "";
    b.onclick = () => select(id);
    return b;
  };
  const auto = el(
    "div",
    { className: "style auto" },
    pick(null, el("span", { className: "shot" }, "ให้ AI เลือกสไตล์"), el("span", { className: "name" }, "เลือกให้เข้ากับหัวข้อ"))
  );
  $("#styles").replaceChildren(
    ...(words.length || category ? [] : [auto]),
    ...shown.map((s) => {
      const look = el("button", { type: "button", className: "look", "aria-label": `ดูตัวอย่าง ${s.title}` }, "ดูตัวอย่าง");
      look.onclick = () => openPreview(s);
      return el(
        "div",
        { className: "style" },
        pick(s.id, el("span", { className: "shot" }, thumb(s.id)), el("span", { className: "name" }, s.title), s.channel && el("span", { className: "by" }, `แนว ${s.channel}`)),
        look
      );
    })
  );
  $("#no-styles").hidden = shown.length > 0;
}

function select(id) {
  selected = id;
  for (const b of document.querySelectorAll("#styles [data-style]")) b.setAttribute("aria-pressed", String(b.dataset.style === (id ?? "")));
  const s = styleOf(id);
  $("#chosen").replaceChildren(
    thumb(id),
    el("div", {}, el("b", {}, s ? s.title : "ให้ AI เลือกสไตล์"), el("small", {}, s ? s.bestFor.join(", ") : "คลิกรูปในแกลเลอรีเพื่อเลือกเอง"))
  );
}

function openPreview(style) {
  const dialog = $("#preview");
  $("h2", dialog).textContent = style.title;
  $("p", dialog).textContent = style.tagline;
  $(".frame", dialog).replaceChildren(el("iframe", { src: `/demo/${style.id}`, title: `ตัวอย่าง ${style.title}`, sandbox: "allow-scripts" }));
  dialog.showModal();
}
$("#preview").addEventListener("close", () => $("#preview .frame").replaceChildren());
$("#preview").addEventListener("click", (e) => (e.target.matches("dialog, [data-close]") ? $("#preview").close() : null));

function showError(message) {
  $("#form-error").textContent = message || "";
  $("#form-error").hidden = !message;
}

function renderIdeas() {
  $("#ideas").replaceChildren(
    ...ideas.map((idea, i) => {
      const input = el("input", { type: "radio", name: "idea", value: String(i) });
      input.onchange = () => idea.styleId && select(idea.styleId);
      const style = !idea.fixedStyle && styleOf(idea.styleId);
      return el("label", { className: "idea" }, input, el("span", {}, el("b", {}, idea.title), el("small", {}, idea.angle, style && ` สไตล์ ${style.title}`)));
    })
  );
}

form.addEventListener("change", (e) => {
  if (e.target.name === "mode") {
    $("#own").hidden = form.mode.value !== "own";
    $("#ai").hidden = form.mode.value !== "ai";
    showError();
  }
});

// Ideas chosen by AI move the style selection, so remember whether the user fixed the style first.
$("#suggest").onclick = async (e) => {
  const button = e.currentTarget;
  const chosenByIdea = form.idea?.value && ideas[form.idea.value]?.styleId === selected && !ideas[form.idea.value].fixedStyle;
  const styleId = chosenByIdea ? null : selected;
  button.disabled = true;
  button.textContent = "AI กำลังคิดหัวข้อ";
  showError();
  try {
    const res = await api("ideas", { styleId, hint: form.hint.value, lang: form.lang.value, avoid: ideas.map((i) => i.title) });
    ideas = res.ideas.map((i) => ({ ...i, fixedStyle: styleId !== null }));
    renderIdeas();
    if (styleId === null) select(null);
  } catch (err) {
    showError(err.message);
  }
  button.disabled = false;
  button.textContent = ideas.length ? "ขอไอเดียชุดใหม่" : "ขอไอเดียหัวข้อ";
};

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const own = form.mode.value === "own";
  if (own && !form.topic.value.trim()) {
    showError("ใส่หัวข้อเรื่องก่อน หรือเปลี่ยนเป็น “ให้ AI คิดให้”");
    form.topic.focus();
    return;
  }
  const idea = !own && form.idea?.value ? ideas[form.idea.value] : null;
  showError();
  $("#submit").disabled = true;
  try {
    const job = await api("jobs", {
      styleId: selected,
      topic: own ? form.topic.value : idea?.title,
      brief: own ? form.brief.value : idea ? idea.angle : form.hint.value,
      lang: form.lang.value,
      aspect: form.aspect.value,
      seconds: Number(form.seconds.value),
      voice: form.voice.value,
      captions: form.captions.checked,
    });
    location.hash = `#/video/${job.id}`;
  } catch (err) {
    showError(err.message);
  }
  $("#submit").disabled = false;
});

$("#search").addEventListener("input", renderStyles);

/* ---------- Videos ---------- */

const titleOf = (job) => job.title || "หัวข้อที่ AI เลือก";
const stateOf = (job) =>
  ({ queued: "รอคิว", running: `กำลัง${STAGES[job.stage]}`, done: "เสร็จแล้ว", error: "ไม่สำเร็จ", cancelled: "ยกเลิกแล้ว" })[job.status];

async function showVideos(alive) {
  const root = $("#videos");
  const jobs = await api("jobs");
  if (!alive()) return;
  root.replaceChildren(
    el("h1", {}, "วิดีโอของฉัน"),
    jobs.length
      ? el(
          "div",
          { className: "list" },
          ...jobs.map((job) =>
            el(
              "a",
              { href: `#/video/${job.id}` },
              job.styleId ? thumb(job.styleId) : el("span", { className: "mark" }),
              el("span", {}, el("b", {}, titleOf(job)), el("small", {}, `${new Date(job.createdAt).toLocaleString("th-TH", { dateStyle: "medium", timeStyle: "short" })} · ${job.input.aspect}`)),
              el("span", { className: `state state-${job.status}` }, stateOf(job))
            )
          )
        )
      : el("p", { className: "empty" }, "ยังไม่มีวิดีโอ ", el("a", { href: "#/" }, "สร้างวิดีโอแรก"))
  );
  if (jobs.some((j) => j.status === "running" || j.status === "queued")) return 3000;
}

/* ---------- One video ---------- */

function buildJobPage(root, job) {
  root.replaceChildren(
    el("h1", {}),
    el("p", { className: "muted" }),
    el(
      "div",
      { className: `job${job.input.aspect === "9:16" ? " tall" : ""}` },
      el("div", {}, el("div", { className: "screen" }), el("div", { className: "actions" })),
      el("aside", {}, el("div", { className: "messages", role: "status" }), el("ul", { className: "steps" }), el("div", { className: "script-box" }))
    )
  );
}

/** Replaces children only when `key` changes, so a playing video is not reset by polling. */
function update(node, key, build) {
  if (node.dataset.key === key) return;
  node.dataset.key = key;
  node.replaceChildren(...build());
}

function updateJobPage(root, job, refresh) {
  const active = job.status === "running" || job.status === "queued";
  const base = `/projects/${job.id}`;
  $("h1", root).textContent = titleOf(job);
  $("h1 + p", root).textContent = `${styleOf(job.styleId)?.title || "AI เลือกสไตล์"} · ${job.input.aspect}`;

  // The scene file is rewritten during review, so preview it only once it has settled.
  const settled = job.files.preview && (job.stage === "render" || job.status === "done");
  const screen = job.status === "done" ? "video" : settled ? "preview" : "wait";
  update($(".screen", root), screen, () => {
    if (screen === "video") return [el("video", { src: `${base}/video.mp4`, controls: true, playsInline: true })];
    if (screen === "preview") return [el("iframe", { src: `${base}/index.html?aspect=${job.input.aspect}`, title: "ตัวอย่างก่อนเรนเดอร์ ยังไม่มีเสียง", sandbox: "allow-scripts" })];
    return [el("p", {}, active ? "ตัวอย่างจะแสดงที่นี่เมื่อสร้างฉากเสร็จ" : "ยังไม่มีวิดีโอ")];
  });

  const act = (label, className, path) => {
    const b = el("button", { type: "button", className }, label);
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api(`jobs/${job.id}/${path}`, {});
      } catch (err) {
        alert(err.message);
      }
      refresh();
    };
    return b;
  };
  update($(".actions", root), job.status, () => {
    const name = encodeURIComponent(titleOf(job));
    if (job.status === "done")
      return [
        el("a", { className: "primary", href: `${base}/video.mp4?download=${name}.mp4` }, "ดาวน์โหลด MP4"),
        job.files.subtitles && el("a", { className: "secondary", href: `${base}/captions.srt?download=${name}.srt` }, "ดาวน์โหลดซับ SRT"),
        el("a", { className: "secondary", href: "#/" }, "สร้างอีกเรื่อง"),
      ].filter(Boolean);
    if (active) return [act("ยกเลิก", "secondary", "cancel")];
    return [act("ทำต่อ", "primary", "retry"), el("a", { className: "secondary", href: "#/" }, "เริ่มเรื่องใหม่")];
  });

  update($(".messages", root), JSON.stringify([job.error, job.warnings, job.queuePosition]), () => [
    ...(job.error ? [el("p", { className: "box bad" }, job.error)] : []),
    ...job.warnings.map((w) => el("p", { className: "box" }, w)),
    ...(job.queuePosition ? [el("p", { className: "box" }, `รอคิวที่ ${job.queuePosition} ระบบทำวิดีโอทีละเรื่อง`)] : []),
  ]);

  $(".steps", root).hidden = job.status === "done";
  const current = Object.keys(STAGES).indexOf(job.stage);
  $(".steps", root).replaceChildren(
    ...Object.values(STAGES).map((label, i) => {
      const now = i === current;
      const className = i < current ? "past" : !now || job.status === "queued" ? "" : job.status === "running" ? "now" : "stopped";
      const showBar = className === "now" && job.stage === "render" && job.progress > 0;
      return el(
        "li",
        { className },
        el(
          "span",
          {},
          label,
          className === "now" && el("small", {}, showBar ? `${job.detail} ${Math.round(job.progress * 100)}%` : job.detail),
          showBar && el("progress", { value: job.progress, max: 1, "aria-label": "ความคืบหน้าการเรนเดอร์" })
        )
      );
    })
  );

  update($(".script-box", root), job.script ? "script" : "", () =>
    job.script
      ? [el("h2", {}, "บทพากย์"), el("ol", { className: "script" }, ...job.script.scenes.map((s) => el("li", {}, el("b", {}, s.heading), el("br"), s.narration)))]
      : []
  );
}

/* ---------- Routing ---------- */

let visit = 0;
async function route() {
  const token = ++visit;
  const alive = () => token === visit;
  const [, page = "", id] = location.hash.split("/");
  const view = page === "video" ? "job" : page === "videos" ? "videos" : "create";
  for (const name of ["create", "videos", "job"]) $(`#${name}`).hidden = name !== view;
  for (const a of document.querySelectorAll("[data-nav]")) a.toggleAttribute("aria-current", a.dataset.nav === (view === "create" ? "create" : "videos"));
  window.scrollTo(0, 0);
  if (view === "create") return $("#job").replaceChildren();

  const root = $(`#${view}`);
  root.replaceChildren(el("p", { className: "muted" }, "กำลังโหลด"));
  let built = false;
  const tick = async () => {
    let again;
    try {
      if (view === "videos") again = await showVideos(alive);
      else {
        const job = await api(`jobs/${id}`);
        if (!alive()) return;
        if (!built) buildJobPage(root, job);
        built = true;
        updateJobPage(root, job, tick);
        if (job.status === "running" || job.status === "queued") again = 1200;
      }
    } catch (err) {
      if (!alive()) return;
      if (!built) root.replaceChildren(el("p", { className: "box bad" }, err.message));
      again = 5000;
    }
    clearTimeout(tick.timer);
    if (again && alive()) tick.timer = setTimeout(tick, again);
  };
  tick();
}

async function init() {
  try {
    styles = await api("styles");
  } catch (err) {
    $("#setup").textContent = err.message;
    $("#setup").hidden = false;
    return;
  }
  renderCategories();
  renderStyles();
  select(null);
  window.addEventListener("hashchange", route);
  route();
  const status = await api("status").catch(() => ({ ok: true }));
  $("#setup").hidden = status.ok;
  if (!status.ok) $("#setup").textContent = `ยังสร้างวิดีโอไม่ได้: ${status.reason}`;
}
init();
