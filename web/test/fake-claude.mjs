/** Stand-in for the Claude API in tests. It returns canned replies in the real streaming format. */
import http from "node:http";
import fs from "node:fs";

const sceneHtml = fs.readFileSync(new URL("./fixtures/scene.html", import.meta.url), "utf8");

export const script = {
  styleId: "infographics-flat-motion",
  title: "ทำไมเครื่องบินหนักหลายร้อยตันถึงลอยได้",
  scenes: [
    { heading: "หนักขนาดนี้ ลอยได้ยังไง", keyFigure: "400 ตัน", visual: "A jumbo jet drops onto a scale", narration: "เครื่องบินลำใหญ่ตอนขึ้นบิน หนักได้ถึงสี่ร้อยตัน แต่อากาศที่เรามองไม่เห็น กลับยกมันขึ้นไปได้ทั้งลำ" },
    { heading: "ปีกผลักอากาศลงล่าง", keyFigure: null, visual: "Air bends down around a wing", narration: "ความลับอยู่ที่ปีก ปีกเอียงเล็กน้อย เพื่อเบนอากาศที่ไหลผ่านให้พุ่งลงล่าง เมื่ออากาศถูกผลักลง ปีกก็ถูกดันขึ้น" },
    { heading: "ยิ่งเร็ว แรงยกยิ่งมาก", keyFigure: "280", visual: "A jet accelerates down the runway", narration: "แต่ต้องมีความเร็วด้วย ถ้าวิ่งเร็วขึ้นสองเท่า แรงยกจะเพิ่มเป็นสี่เท่า เครื่องบินจึงต้องเร่งบนรันเวย์ยาวเป็นกิโลเมตร" },
    { heading: "แรงยกชนะน้ำหนัก", keyFigure: null, visual: "The jet climbs", narration: "พอแรงยกมากกว่าน้ำหนัก ล้อก็พ้นพื้น เครื่องบินไม่ได้เบาลงเลย มันแค่ผลักอากาศลงไป ได้มากพอ" },
  ],
};
const ideas = {
  ideas: [
    { title: "ทำไมเครื่องบินถึงลอยได้", angle: "ปีกไม่ได้ลอย แต่ผลักอากาศลง", styleId: "infographics-flat-motion" },
    { title: "ทำไมน้ำแข็งถึงลอยน้ำ", angle: "ของแข็งที่เบากว่าของเหลวของตัวเอง", styleId: "vox-halftone" },
    { title: "ทำไมท้องฟ้าเป็นสีฟ้า", angle: "แสงสีฟ้ากระเจิงมากกว่าสีแดง", styleId: "not-a-style" },
  ],
};
// The fixture prints the unit on top of the number. The first review moves it.
const fix = { edits: [{ old_text: "gy + 14 /*unit*/", new_text: "gy + 84" }] };

export async function startFakeClaude({ port = 0, replies = {} } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ type: "model", id: "test", display_name: "test" }));
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const wants = body.output_config.format?.schema.properties;
    const kind = !wants ? "scene" : wants.ideas ? "ideas" : wants.scenes ? "script" : "review";
    const nth = requests.filter((r) => r.kind === kind).length;
    requests.push({ kind, body });
    const defaults = { scene: "```html\n" + sceneHtml + "\n```", ideas, script, review: nth ? { edits: [] } : fix };
    const reply = replies[kind] ? replies[kind](nth) : defaults[kind];
    const text = typeof reply === "string" ? reply : JSON.stringify(reply);

    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("message_start", { message: { id: "msg", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    for (let i = 0; i < text.length; i += 2000) send("content_block_delta", { index: 0, delta: { type: "text_delta", text: text.slice(i, i + 2000) } });
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
    send("message_stop", {});
    res.end();
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() };
}
