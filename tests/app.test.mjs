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
    const rows = store.captions();
    store.setSummary("memo", Date.now(), rows, [
      { id: rows[0].id, translation: "訳" },
    ]);
    store.caption({ key: "1", text: "An API is reliable." });
    assert.equal(store.pendingSummary().words, 0);
    store.caption({ key: "1", text: "An API is reliable. Retry safely." });
    assert.equal(store.pendingSummary().words, 2);
  } finally {
    store.close();
  }
});

test("300語で要約・翻訳し、質問は同じスレッドで継続、新スレッドは原文だけ引き継ぐ", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fde-test-"));
  class Ai extends EventEmitter {
    status = { ready: true, auth: "chatgpt", model: "test" };
    prompts = [];
    threads = [];
    counter = 0;
    async start() {}
    async ask(prompt, options = {}) {
      this.prompts.push(prompt);
      const thread = options.threadId || "thread-" + ++this.counter;
      this.threads.push(thread);
      options.onThread?.(thread);
      const payload = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
      if (payload.request.type === "summary_translation")
        return JSON.stringify({
          summary: {
            topic: "APIの冪等性",
            points: [
              {
                title: "冪等な更新",
                details: ["同じ操作を繰り返しても結果が変わらない。"],
                example: "名前をAliceに更新する操作。",
              },
            ],
            terms: [{ term: "idempotent", meaning: "冪等な" }],
          },
          translations: payload.request.translationTargets.map((c) => ({
            id: c.id,
            translation: "日本語訳です。",
          })),
        });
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
  let captionText = "An idempotent API produces the same result.";
  const caption = () =>
    ws.send(
      JSON.stringify({
        type: "captions",
        tabId: 12,
        items: [{ key: "1", text: captionText }],
      }),
    );
  caption();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(app.state().captionCount, 0);
  await post("capture", { enabled: true });
  caption();
  await wait(() => app.state().captionCount === 1);
  await app.understand();
  assert.equal(ai.prompts.length, 0);
  captionText += " " + Array(293).fill("word").join(" ");
  caption();
  await wait(() => app.state().pendingWords === 300);
  await app.understand();
  assert.equal(ai.prompts.length, 1);
  assert.equal(app.state().pendingWords, 0);
  assert.equal(app.state().captions[0].translation, "日本語訳です。");
  assert.equal(JSON.parse(app.state().summary).topic, "APIの冪等性");
  assert.equal(JSON.parse(app.state().summary).points[0].title, "冪等な更新");
  await app.understand();
  assert.equal(ai.prompts.length, 1);
  captionText += " " + Array(299).fill("new").join(" ");
  caption();
  await wait(() => app.state().pendingWords === 299);
  await app.understand();
  assert.equal(ai.prompts.length, 1);
  await post("chat", { text: "idempotent の意味は？" });
  await wait(() =>
    app.store.messages().some((m) => m.role === "assistant" && m.text),
  );
  assert.match(ai.prompts.at(-1), /An idempotent API/);
  assert.equal(ai.threads[0], ai.threads[1]);
  assert.doesNotMatch(ai.prompts.at(-1), /冪等性の説明/);
  await post("chat", { text: "具体例は？" });
  await wait(
    () =>
      app.store.messages().filter((m) => m.role === "assistant" && m.text)
        .length === 2,
  );
  assert.equal(ai.threads[0], ai.threads[2]);
  const previousThread = app.store.nativeThread();
  await post("chat/new", {});
  assert.equal(app.store.messages().length, 0);
  await post("chat", { text: "講義は何の話？" });
  await wait(() =>
    app.store.messages().some((m) => m.role === "assistant" && m.text),
  );
  assert.notEqual(app.store.nativeThread(), previousThread);
  const lastPayload = JSON.parse(
    ai.prompts.at(-1).slice(ai.prompts.at(-1).indexOf("\n") + 1),
  );
  assert.equal(lastPayload.previousConversation.length, 0);
  assert.match(lastPayload.lecture.captions[0].text, /An idempotent API/);
  ws.close();
});
