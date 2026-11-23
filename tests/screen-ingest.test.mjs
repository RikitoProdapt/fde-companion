import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { WebSocket } from "ws";
import jpeg from "jpeg-js";
import { createApp } from "../server/app.mjs";

test("微小差分は保存前に除外し、明示した取得と内容変更は保存する", async t => {
  const dir = mkdtempSync(join(tmpdir(), "fde-screen-ingest-"));
  const ai = { status: {}, start: async () => {}, close() {} };
  const app = await createApp({ root: fileURLToPath(new URL("../", import.meta.url)), dataDir: dir, port: 44321, ai, translator: ai, speech: { close() {} } });
  app.http.listen(44321, "127.0.0.1");
  await once(app.http, "listening");
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const wait = async check => {
    const deadline = Date.now() + 2000;
    while (!check()) {
      if (Date.now() > deadline) throw Error("Timed out");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const post = (path, body) => fetch("http://127.0.0.1:44321/api/" + path, { method: "POST", headers: { "Content-Type": "application/json", "X-Local-Token": app.token }, body: JSON.stringify(body) });
  const image = size => {
    const data = Buffer.alloc(320 * 180 * 4, 255);
    for (let y = 10; y < 10 + size; y++) for (let x = 10; x < 18; x++) for (let c = 0; c < 3; c++) data[(y * 320 + x) * 4 + c] = 0;
    return "data:image/jpeg;base64," + jpeg.encode({ width: 320, height: 180, data }, 95).data.toString("base64");
  };
  const ws = new WebSocket("ws://127.0.0.1:44321/extension?token=" + app.token, { origin: "chrome-extension://" + "a".repeat(32) });
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "tabs", tabs: [{ id: 12, title: "Teams" }] }));
  await wait(() => app.state().selectedTab === 12);
  await post("capture", { enabled: true });
  const send = (size, extra = {}) => ws.send(JSON.stringify({ type: "shared-frame", tabId: 12, image: image(size), ...extra }));
  send(0);
  await wait(() => app.state().frame != null);
  const original = app.state().frame.id;
  send(2, { keyframe: { reason: "stable-content", stableMs: 5000 } });
  await wait(() => app.store.db.prepare("SELECT importance FROM frames WHERE id=?").get(original).importance != null);
  assert.equal(app.state().frame.id, original);
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM frames").get().n, 1);
  ws.on("message", raw => {
    const message = JSON.parse(raw);
    if (message.type === "capture-frame") send(2, { requestId: message.requestId, change: { reason: "manual" } });
  });
  assert.equal((await post("frame/capture", {})).status, 202);
  await wait(() => app.state().frame.id !== original);
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM frames").get().n, 2);
  send(40);
  await wait(() => app.store.db.prepare("SELECT count(*) AS n FROM frames").get().n === 3);
});
