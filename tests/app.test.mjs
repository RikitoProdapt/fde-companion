import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once, EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { Store } from "../server/store.mjs";
import { createApp } from "../server/app.mjs";

test("字幕の途中修正と重複を整理する", () => {
  const store = new Store(":memory:");
  try {
    store.caption({ key: "1", text: "An API is" });
    store.caption({ key: "1", text: "An API is idempotent." });
    assert.equal(
      store.caption({ key: "1", text: "An API is idempotent." }),
      false,
    );
    assert.equal(store.captions().length, 1);
    assert.match(store.context().recent, /idempotent/);
  } finally {
    store.close();
  }
});

test("停止中は取得せず、取得した字幕と自動要約を質問に渡す", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fde-test-"));
  class Ai extends EventEmitter {
    status = { ready: true, auth: "chatgpt", model: "test" };
    prompts = [];
    async start() {}
    async ask(prompt) {
      this.prompts.push(prompt);
      return "冪等性の説明です。";
    }
    close() {}
  }
  const ai = new Ai();
  const app = await createApp({
    root: fileURLToPath(new URL("../", import.meta.url)),
    dataDir: dir,
    port: 44318,
    ai,
    ocr: { close: async () => {} },
    autoMs: 999999,
  });
  app.http.listen(44318, "127.0.0.1");
  await once(app.http, "listening");
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (path, body) =>
    fetch("http://127.0.0.1:44318/api/" + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Local-Token": app.token,
      },
      body: JSON.stringify(body),
    });
  const wait = async (check) => {
    const until = Date.now() + 2000;
    while (!check()) {
      if (Date.now() > until) throw Error("Timed out");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const ws = new WebSocket(
    "ws://127.0.0.1:44318/extension?token=" + app.token,
    { origin: "chrome-extension://" + "a".repeat(32) },
  );
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "tabs", tabs: [{ id: 12, title: "Teams" }] }));
  await wait(() => app.state().selectedTab === 12);
  const caption = () =>
    ws.send(
      JSON.stringify({
        type: "captions",
        tabId: 12,
        items: [
          { key: "1", text: "An idempotent API produces the same result." },
        ],
      }),
    );
  caption();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(app.state().captionCount, 0);
  await post("capture", { enabled: true });
  caption();
  await wait(() => app.state().captionCount === 1);
  await app.understand();
  await post("chat", { text: "idempotent の意味は？" });
  await wait(() =>
    app.store.messages().some((m) => m.role === "assistant" && m.text),
  );
  assert.match(ai.prompts.at(-1), /An idempotent API/);
  assert.match(ai.prompts.at(-1), /冪等性の説明/);
  ws.close();
});
