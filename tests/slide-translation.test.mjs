import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { WebSocket } from "ws";
import { createApp } from "../server/app.mjs";
import { parseSlideTranslation } from "../server/slide-translation.mjs";

const block = {
  x: 100,
  y: 100,
  width: 700,
  height: 150,
  text: "日本語の見出し",
  fontSize: 70,
  color: "#112233",
  background: "#ffffff",
  bold: true,
  align: "left",
};

test("日本語版画像の配置を検証し、範囲外・不正な色・空の翻訳を拒否する", () => {
  assert.deepEqual(
    parseSlideTranslation(JSON.stringify({ blocks: [block] })).blocks,
    [block],
  );
  for (const bad of [
    { ...block, x: 900 },
    { ...block, color: "url(https://example.com)" },
    { ...block, text: "" },
  ])
    assert.throws(() =>
      parseSlideTranslation(JSON.stringify({ blocks: [bad] })),
    );
  assert.throws(() => parseSlideTranslation('{"blocks":[]}'));
});

test("クイック日本語化は現在画面を新規取得し、JSONを表示せず画像と配置を履歴へ残す", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fde-slide-"));
  const calls = [],
    captions = [];
  const ai = {
    status: { ready: true },
    start: async () => {},
    close() {},
    ask: async (prompt, options) => {
      calls.push({ request: JSON.parse(prompt).request, options });
      options.onDelta?.("raw JSON must not be shown");
      options.onThread?.("slide-test-thread");
      return JSON.stringify({ blocks: [block] });
    },
  };
  const app = await createApp({
    root: fileURLToPath(new URL("../", import.meta.url)),
    dataDir: dir,
    port: 44329,
    ai,
    translator: { status: {}, start: async () => {}, close() {} },
    speech: { close() {} },
  });
  app.http.listen(44329, "127.0.0.1");
  await once(app.http, "listening");
  t.after(async () => {
    await app.close();
    assert.ok(dir.startsWith(join(tmpdir(), "fde-slide-")));
    rmSync(dir, { recursive: true, force: true });
  });
  const base = "http://127.0.0.1:44329";
  const headers = {
    "Content-Type": "application/json",
    "X-Local-Token": app.token,
    Origin: base,
  };
  const post = (path, body) =>
    fetch(base + "/api/" + path, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  assert.equal(
    (await post("chat", { text: "日本語化", operation: "slide-translation" }))
      .status,
    409,
  );
  assert.equal(
    (await post("chat", { text: "日本語化", operation: "unknown" })).status,
    400,
  );
  const ws = new WebSocket(
    "ws://127.0.0.1:44329/extension?token=" + app.token,
    { origin: "chrome-extension://" + "b".repeat(32) },
  );
  await once(ws, "open");
  const image = "data:image/jpeg;base64,c2xpZGU=";
  ws.on("message", (raw) => {
    const message = JSON.parse(raw);
    if (message.type === "capture-frame") {
      captions.push(message);
      ws.send(
        JSON.stringify({
          type: "shared-frame",
          tabId: 17,
          image,
          requestId: message.requestId,
        }),
      );
    }
  });
  ws.send(
    JSON.stringify({
      type: "tabs",
      tabs: [{ id: 17, title: "Teams fixture" }],
    }),
  );
  const wait = async (condition) => {
    const deadline = Date.now() + 2000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("Timed out");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  await wait(() => app.state().selectedTab === 17);
  await post("capture", { enabled: true });
  assert.equal(
    (
      await post("chat", {
        text: "今のスライドを日本語版画像に",
        operation: "slide-translation",
        captureScreen: false,
      })
    ).status,
    202,
  );
  await wait(
    () =>
      !app.state().busy &&
      app.store.messages().at(-1)?.text === "日本語版スライド",
  );
  assert.equal(captions.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.type, "slide-translation");
  assert.equal(calls[0].options.image, image);
  assert.ok(calls[0].options.outputSchema);
  const answer = app.store.messages().at(-1),
    context = JSON.parse(answer.context);
  assert.deepEqual(context.translatedSlide.blocks, [block]);
  assert.ok(context.screen.frameId);
  const saved = await fetch(base + "/api/messages/" + answer.id + "/screen", {
    headers,
  });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).image, image);
});
