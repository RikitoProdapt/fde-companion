import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once, EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { Store, lectureDate } from "../server/store.mjs";
import { createApp } from "../server/app.mjs";
import { CAPTION_SEPARATOR } from "../server/translation-batch.mjs";
import { OpenAI } from "../server/openai.mjs";

test("APIの質問はサブスクの送信済み記録と分離し、2回目から字幕差分と応答IDを使う", async t => {
  const dir = mkdtempSync(join(tmpdir(), "fde-api-context-"));
  const calls = [];
  const ai = new OpenAI({ model: "test-model", key: "test-key", instructions: "rules", fetcher: async (_url, options) => {
    calls.push(JSON.parse(options.body));
    const event = { type: "response.completed", response: { id: "resp_" + calls.length, status: "completed", output: [{ content: [{ type: "output_text", text: "answer" }] }] } };
    return new Response("data: " + JSON.stringify(event) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
  } });
  const app = await createApp({ root: fileURLToPath(new URL("../", import.meta.url)), dataDir: dir, port: 44322, ai,
    translator: { status: {}, start: async () => {}, close() {} }, speech: { close() {} },
  });
  app.http.listen(44322, "127.0.0.1");
  await once(app.http, "listening");
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const chatId = app.store.chatId;
  app.store.caption({ key: "test:1", text: "First caption" });
  app.store.nativeThread(chatId, "codex_old");
  app.store.delivered(app.store.captions(), chatId);
  const ask = async () => {
    const count = calls.length;
    const response = await fetch("http://127.0.0.1:44322/api/chat", { method: "POST",
      headers: { "Content-Type": "application/json", "X-Local-Token": app.token }, body: JSON.stringify({ text: "question" }),
    });
    assert.equal(response.status, 202);
    const deadline = Date.now() + 2000;
    while (calls.length === count || app.state().busy) {
      if (Date.now() > deadline) throw new Error("Question timed out");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await ask();
  assert.equal(calls[0].previous_response_id, undefined);
  assert.equal(JSON.parse(calls[0].input.at(-1).content[0].text).lecture.captions.length, 1);
  app.store.caption({ key: "test:2", text: "Second caption" });
  await ask();
  assert.equal(calls[1].previous_response_id, "resp_1");
  assert.deepEqual(JSON.parse(calls[1].input[0].content[0].text).lecture.captions.map(row => row.text), ["Second caption"]);
  assert.equal(app.store.nativeThread(chatId), "codex_old");
  assert.equal(app.store.nativeThread("openai:" + chatId), `api:${ai.instructionVersion}:resp_2`);
});

const translationPayload = prompt => prompt.startsWith('{"context":') ? JSON.parse(prompt) : { text: prompt };

test("トイレのクイック質問はAI未接続でも固定文を保存し、LLMを呼ばない", async t => {
  const dir = mkdtempSync(join(tmpdir(), "fde-restroom-"));
  let calls = 0;
  const ai = { status: { ready: false }, start: async () => {}, ask: async () => { calls++; throw new Error("must not call"); }, close() {} };
  const app = await createApp({ root: fileURLToPath(new URL("../", import.meta.url)), dataDir: dir, port: 44323, ai, translator: ai, screenAi: ai, speech: { close() {} } });
  app.http.listen(44323, "127.0.0.1");
  await once(app.http, "listening");
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const url = "http://127.0.0.1:44323/api/restroom";
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  assert.equal(app.store.messages().length, 0);
  const response = await fetch(url, { method: "POST", headers: { "X-Local-Token": app.token } });
  assert.equal(response.status, 200);
  assert.deepEqual(app.store.messages().map(m => [m.role, m.text]), [["user", "今トイレ行っていいですか？🚽"], ["assistant", "知らんわ"]]);
  assert.equal(calls, 0);
  assert.equal(app.state().busy, null);
});

test("翻訳失敗で字幕を捨てず、既存スレッドのまま最新3件をまとめて復旧する", async t => {
  const dir = mkdtempSync(join(tmpdir(), "fde-translation-recovery-"));
  const calls = [];
  let fail = true;
  const ai = { status: {}, start: async () => {}, close() {} };
  const translator = { ...ai, async ask(prompt, options) {
    const payload = translationPayload(prompt);
    calls.push({ payload, options });
    if (fail) { fail = false; throw new Error("simulated failure"); }
    options.onThread?.(options.threadId);
    return payload.text.split(CAPTION_SEPARATOR).map(text => "訳:" + text.trim()).join("\n" + CAPTION_SEPARATOR + "\n");
  } };
  const app = await createApp({ root: fileURLToPath(new URL("../", import.meta.url)), dataDir: dir, port: 44319, ai, translator, speech: { close() {} } });
  app.http.listen(44319, "127.0.0.1");
  await once(app.http, "listening");
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const wait = async check => {
    const deadline = Date.now() + 2000;
    while (!check()) { if (Date.now() > deadline) throw Error("Timed out"); await new Promise(resolve => setTimeout(resolve, 10)); }
  };
  for (let i = 0; i < 4; i++) app.store.caption({ key: "mic:recovery:" + i, text: "Caption " + i });
  app.store.meta("translation-thread:" + app.store.id, "existing-thread");
  const ids = app.store.captions().map(c => c.id);
  await app.startAi();
  const log = join(dir, "translation-timing.jsonl");
  await wait(() => existsSync(log) && readFileSync(log, "utf8").includes('"published":false'));
  assert.equal(app.store.translatedCaptions().filter(c => c.translation).length, 0);
  await app.startAi();
  await wait(() => app.store.translatedCaptions().every(c => c.translation));
  const batch = ["Caption 1", "Caption 2", "Caption 3"].join("\n" + CAPTION_SEPARATOR + "\n");
  assert.deepEqual(calls.map(c => c.payload.text), [batch, batch, "Caption 0"]);
  assert.ok(calls.every(c => c.options.threadId === "existing-thread"));
  for (const call of calls) {
    assert.equal(call.options.outputSchema, undefined);
  }
  assert.deepEqual(app.store.translatedCaptions().map(c => [c.id, c.translation]), ids.map((id, i) => [id, "訳:Caption " + i]));
  assert.ok(calls[0].payload.context.length);
  assert.deepEqual(Object.keys(calls.at(-1).payload), ["text"]);
  assert.equal(app.state().translationError, null);
});

test("マイクの一括回答が壊れたら単独で再処理し、処理中の修正原文を保持する", async t => {
  const dir = mkdtempSync(join(tmpdir(), "fde-batch-fallback-"));
  const calls = [];
  const ai = { status: {}, start: async () => {}, close() {} };
  let app;
  const translator = { ...ai, async ask(prompt) {
    const text = translationPayload(prompt).text;
    calls.push(text);
    if (calls.length === 1) {
      app.store.caption({ key: "mic:batch:2", text: "Corrected" });
      await app.startAi();
      return "区切りのない回答";
    }
    return "訳:" + text;
  } };
  app = await createApp({ root: fileURLToPath(new URL("../", import.meta.url)), dataDir: dir, ai, translator, speech: { close() {} } });
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 3; i++) app.store.caption({ key: "mic:batch:" + i, text: "Caption " + i });
  await app.startAi();
  const deadline = Date.now() + 2000;
  while (!app.store.translatedCaptions().every(c => c.translation)) {
    if (Date.now() > deadline) throw new Error("Timed out");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(calls.slice(1), ["Corrected", "Caption 1", "Caption 0"]);
  assert.deepEqual(app.store.translatedCaptions().map(c => c.translation), ["訳:Caption 0", "訳:Caption 1", "訳:Corrected"]);
  assert.equal(app.state().translationError, null);
});

test("次の発言がなくても更新の止まった末尾を翻訳し、後の修正も同じIDで訳し直す", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fde-tail-test-"));
  const calls = [];
  const ai = { status: {}, start: async () => {}, close() {} };
  const translator = { ...ai, async ask(prompt) {
    const payload = translationPayload(prompt);
    calls.push(payload);
    return "訳:" + payload.text;
  } };
  const app = await createApp({ root: fileURLToPath(new URL("../", import.meta.url)), dataDir: dir, port: 44319, ai, translator, speech: { close() {} } });
  app.http.listen(44319, "127.0.0.1");
  await once(app.http, "listening");
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const wait = async check => {
    const deadline = Date.now() + 2000;
    while (!check()) {
      if (Date.now() > deadline) throw Error("Timed out");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const ws = new WebSocket("ws://127.0.0.1:44319/extension?token=" + app.token, { origin: "chrome-extension://" + "a".repeat(32) });
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "tabs", tabs: [{ id: 12, title: "Teams" }] }));
  await wait(() => app.state().selectedTab === 12);
  app.store.caption({ key: "12:last", text: "First version." });
  const id = app.store.captions(1)[0].id;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(calls.length, 0);
  const settle = () => app.store.db.prepare("UPDATE captions SET updated=? WHERE id=?").run(Date.now() - 5000, id);
  settle();
  await wait(() => app.store.translatedCaptions()[0]?.translation === "訳:First version.");
  assert.equal(calls.length, 1);
  app.store.caption({ key: "12:last", text: "Corrected version." });
  assert.equal(app.store.translatedCaptions()[0].translation, null);
  settle();
  await wait(() => app.store.translatedCaptions()[0]?.translation === "訳:Corrected version.");
  assert.equal(app.store.captions().length, 1);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { text: "Corrected version." });
  assert.equal(app.store.translatedCaptions()[0].id, id);
});

test("当日の講義をインド時間の午前0時で検索し、過去講義の選択や旧マーカーに左右されない", () => {
  const store = new Store(":memory:");
  try {
    const before = Date.parse("2026-11-16T18:29:59Z");
    const after = Date.parse("2026-11-16T18:30:00Z");
    store.db.prepare("UPDATE sessions SET created=? WHERE id=?").run(before, store.id);
    assert.equal(lectureDate(before), "2026/11/16");
    assert.equal(lectureDate(after), "2026/11/17");
    const previous = store.id;
    assert.equal(store.sessionForDay(before).id, previous);
    assert.equal(store.sessionForDay(after), undefined);
    store.meta("lecture-day", lectureDate(after));
    assert.equal(store.sessionForDay(after), undefined);
    const today = store.newSession();
    store.db.prepare("UPDATE sessions SET created=? WHERE id=?").run(after, store.id);
    store.activate(previous);
    assert.equal(store.sessionForDay(after).id, today);
    assert.equal(store.id, previous, "検索だけでは現在の講義を切り替えない");
    assert.equal(store.sessionForDay(Date.parse("2026-11-17T18:30:00Z")), undefined);
  } finally { store.close(); }
});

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
    store.saveTranslations(rows, [
      { id: rows[0].id, translation: "訳" },
    ]);
    assert.equal(store.pendingSummary().words, 4);
    store.setSummary("memo", Date.now(), rows);
    assert.equal(store.translatedCaptions()[0].translation, "訳");
    store.caption({ key: "1", text: "An API is reliable." });
    assert.equal(store.pendingSummary().words, 0);
    store.caption({ key: "1", text: "An API is reliable. Retry safely." });
    assert.equal(store.pendingSummary().words, 2);
    assert.equal(store.translatedCaptions()[0].translation, null);
    store.delivered(store.lectureDelta());
    store.caption({ key: "1", text: "A transaction is atomic." });
    assert.equal(store.lectureDelta().length, 1);
    assert.equal(store.lectureDelta()[0].id, rows[0].id);
    assert.equal(store.pendingSummary().words, 0);
    store.caption({ key: "12:legacy-1", text: "First sentence." });
    store.caption({ key: "12:legacy-2", text: "Second sentence." });
    const replay = [
      { key: "teams:9f4e62a8-8034-4e9f-a15d-c72154dbaafa", text: "First sentence." },
      { key: "teams:69829c2c-739f-413e-92ca-f6d3fa73415f", text: "Second sentence." },
    ];
    store.adoptNativeCaptions(12, replay);
    for (const item of replay) assert.equal(store.caption({ ...item, key: "12:" + item.key }), false);
    assert.equal(store.captions().length, 3);
  } finally {
    store.close();
  }
});

test("字幕は次の発言で翻訳、300語で要約、質問は同じスレッドで継続する", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fde-test-"));
  class Ai extends EventEmitter {
    status = { ready: true, auth: "chatgpt", model: "test" };
    prompts = [];
    threads = [];
    images = [];
    counter = 0;
    summaryText = '### 冪等な更新\n- 同じ操作を繰り返しても結果が変わらない。\n- 名前をAliceに更新する操作が例。';
    summaryGate = null;
    questionGate = null;
    receiptEnabled = true;
    summaryAborts = 0;
    async start() {}
    async ask(prompt, options = {}) {
      this.prompts.push(prompt);
      this.images.push(options.image);
      const thread = options.threadId || "thread-" + ++this.counter;
      this.threads.push(thread);
      options.onThread?.(thread);
      if (this.translation) return "日本語訳です。";
      const payload = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
      if (this.receiptEnabled) options.onInput?.();
      if (payload.request.type === "summary") {
        if (this.summaryGate) await new Promise((resolve, reject) => {
          const abort = () => { this.summaryAborts++; reject(new Error("interrupted")); };
          options.signal?.addEventListener("abort", abort, { once: true });
          this.summaryGate.then(() => { options.signal?.removeEventListener("abort", abort); resolve(); });
          if (options.signal?.aborted) abort();
        });
        return JSON.stringify({
          summary: this.summaryText,
        });
      }
      if (this.questionGate) await new Promise((resolve, reject) => {
        const abort = () => reject(new Error("interrupted"));
        options.signal?.addEventListener("abort", abort, { once: true });
        this.questionGate.then(() => { options.signal?.removeEventListener("abort", abort); resolve(); });
        if (options.signal?.aborted) abort();
      });
      options.onDelta?.("冪等性の説明です。");
      options.onTiming?.({ at: new Date().toISOString(), status: "completed", durationMs: 1, marks: { firstDelta: 1 } });
      return "冪等性の説明です。";
    }
    close() {}
  }
  const ai = new Ai();
  const translator = new Ai();
  translator.translation = true;
  const app = await createApp({
    root: fileURLToPath(new URL("../", import.meta.url)),
    dataDir: dir,
    port: 44318,
    summaryEnabled: true,
    ai,
    translator,
    speech: { start: async () => {}, transcribe: async (_pcm, _overlap, onTiming) => { onTiming?.({ recognitionMs: 2, modelReadyWaitMs: 0, speechRoundTripMs: 3 }); return "Validation checks the data before saving."; }, close() {} },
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
  let nextUtterance = false;
  const caption = () =>
    ws.send(
      JSON.stringify({
        type: "captions",
        tabId: 12,
        items: [{ key: "1", text: captionText }, ...(nextUtterance ? [{ key: "live-tail", text: "." }] : [])],
      }),
    );
  caption();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(app.state().captionCount, 0);
  await post("capture", { enabled: true });
  const image = "data:image/jpeg;base64,ZnJhbWU=";
  ws.send(JSON.stringify({ type: "shared-frame", tabId: 13, image }));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(app.state().frame, null);
  ws.send(JSON.stringify({ type: "screen-status", tabId: 12, status: "ready", width: 1920, height: 1080 }));
  ws.send(JSON.stringify({ type: "shared-frame", tabId: 12, image }));
  await wait(() => app.state().frame != null);
  assert.equal(app.state().screen, true);
  assert.equal(ai.prompts.length, 0);
  ws.send(JSON.stringify({ type: "shared-frame", tabId: 12, image }));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM frames").get().n, 1);
  let screenRequests = 0;
  const configs = [];
  let captureReady = true;
  ws.on("message", raw => {
    const message = JSON.parse(raw.toString());
    if (message.type === "config") configs.push(message);
    if (message.type === "capture-frame" && message.requestId) ws.send(JSON.stringify(captureReady ? { type: "shared-frame", tabId: message.tabId, requestId: message.requestId, image: "data:image/jpeg;base64,ZnJlc2g=" } : { type: "screen-status", tabId: message.tabId, requestId: message.requestId, status: "not-found" }));
  });
  ws.on("message", (raw) => { if (JSON.parse(raw.toString()).type === "capture-frame") screenRequests++; });
  assert.equal((await post("frame/capture", {})).status, 202);
  await wait(() => screenRequests === 1);
  ws.send(JSON.stringify({ type: "shared-frame", tabId: 12, image, scene: "stable-table", keyframe: { reason: "stable-content", stableMs: 5000 } }));
  await wait(() => app.store.db.prepare("SELECT importance FROM frames WHERE id=?").get(app.state().frame.id)?.importance != null);
  assert.equal(ai.prompts.length, 0);
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM frame_deliveries").get().n, 0);
  ai.prompts.length = 0; ai.images.length = 0; ai.threads.length = 0;
  caption();
  await wait(() => app.state().captionCount === 1);
  assert.equal(translator.prompts.length, 0);
  captionText = "An idempotent API produces the same output.";
  caption();
  await wait(() => app.state().captions[0].text === captionText);
  assert.equal(translator.prompts.length, 0);
  nextUtterance = true;
  caption();
  await wait(() => app.state().captions[0].translation === "日本語訳です。");
  assert.equal(translator.prompts.length, 1);
  assert.equal(translator.prompts[0], captionText);
  assert.equal(app.state().captions.at(-1).translation, null);
  assert.equal(app.state().pendingWords, 7);
  await app.understand();
  assert.equal(ai.prompts.length, 0);
  captionText += " " + Array(293).fill("word").join(" ");
  caption();
  await wait(() => ai.prompts.length === 1);
  await app.understand();
  assert.equal(ai.prompts.length, 1);
  assert.equal(ai.images[0], image);
  assert.equal(app.state().pendingWords, 0);
  await wait(() => app.state().captions[0].translation != null);
  assert.equal(app.state().captions[0].translation, "日本語訳です。");
  assert.match(app.state().summary,/^### 冪等な更新/m);
  assert.match(app.state().summary,/^- 同じ操作/m);
  await app.understand();
  assert.equal(ai.prompts.length, 1);
  captionText += " " + Array(299).fill("new").join(" ");
  caption();
  await wait(() => app.state().pendingWords === 299);
  await wait(() => translator.prompts.length === 3);
  const translationThread = translator.threads[0];
  assert.deepEqual(translator.threads, [translationThread, translationThread, translationThread]);
  assert.equal(app.store.meta("translation-thread:" + app.store.id), translationThread);
  await app.understand();
  assert.equal(ai.prompts.length, 1);
  const timingRequestId = "00000000-0000-4000-8000-000000000001";
  await post("chat", { text: "idempotent の意味は？", requestId: timingRequestId });
  await wait(() =>
    app.store.messages().some((m) => m.role === "assistant" && m.text),
  );
  assert.match(ai.prompts.at(-1), /An idempotent API/);
  const serverTimingFile = join(dir, "question-timing.jsonl");
  await wait(() => existsSync(serverTimingFile) && readFileSync(serverTimingFile, "utf8").includes(timingRequestId));
  const measured = readFileSync(serverTimingFile, "utf8").trim().split("\n").map(JSON.parse).find(row => row.requestId === timingRequestId);
  assert.equal(measured.status, "completed");
  assert.ok(measured.serverTotalMs >= measured.firstPublishedMs);
  assert.ok(Number.isFinite(measured.queueWaitMs));
  assert.equal(measured.captureMs, 0);
  assert.equal((await post("question-timing", { requestId: timingRequestId, phase: "complete-render", visible: true, firstRenderMs: 40, completeRenderMs: 80, text: "PRIVATE_TEXT" })).status, 200);
  assert.doesNotMatch(readFileSync(join(dir, "question-client-timing.jsonl"), "utf8"), /PRIVATE_TEXT/);
  assert.equal((await post("question-timing", { requestId: timingRequestId, phase: "complete-render", visible: true, firstRenderMs: -1, completeRenderMs: 80 })).status, 400);
  assert.equal((await post("chat", { text: "invalid id", requestId: "invalid" })).status, 400);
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
  const previousChat = app.store.chatId;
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
  assert.equal(lastPayload.previousConversation, undefined);
  assert.match(lastPayload.lecture.captions[0].text, /An idempotent API/);
  const history = await (
    await fetch("http://127.0.0.1:44318/api/chats", {
      headers: { "X-Local-Token": app.token },
    })
  ).json();
  assert.ok(history.chats.some((chat) => chat.id === previousChat));
  await post("chats/select", { id: previousChat });
  assert.equal(app.store.nativeThread(), previousThread);
  assert.equal(app.store.messages().filter((m) => m.role === "user").length, 2);
  assert.equal(app.state().captionCount, 2);
  await post("capture", { enabled: false });
  const previousSummary = app.state().summary;
  ai.summaryText = '現在はAPIの冪等性を説明しています。\n\n> An idempotent API produces the same result.\n\n同じ操作を繰り返しても結果が変わらないという意味です。';
  const manual = await post("summary", {});
  assert.equal(manual.status, 202);
  await wait(() => app.state().pendingWords === 0 && !app.state().busy);
  assert.equal(app.state().summary, ai.summaryText);
  assert.equal(ai.threads.at(-1), previousThread);
  const manualPayload = JSON.parse(ai.prompts.at(-1).slice(ai.prompts.at(-1).indexOf("\n") + 1));
  assert.equal(manualPayload.request.question, "現在の項目を、その説明の最初から現時点まで整理して教えて。");
  assert.equal(manualPayload.request.previousSummary, previousSummary);
  assert.equal("recentCaptions" in manualPayload.request, false);
  await post("input", { source: "microphone" });
  assert.equal(app.store.nativeThread(), previousThread);
  let { session } = await (await post("microphone/start", {})).json();
  await post("capture", { enabled: true });
  assert.equal((await post("microphone/start", {})).status, 409, "別クライアントは使用中のマイクを奪わない");
  const previousMicrophoneSession = session;
  const renewed = await post("microphone/start", { previousSession: session });
  assert.equal(renewed.status, 200, "再接続した同じクライアントは停止せずセッションを更新できる");
  session = (await renewed.json()).session;
  assert.notEqual(session, previousMicrophoneSession);
  await wait(() => configs.at(-1)?.screenEnabled === true && configs.at(-1)?.enabled === false);
  let finishSummary;
  const originalCaption = app.store.captions()[0];
  app.store.caption({ key: originalCaption.source_key, text: originalCaption.text + " " + Array(300).fill("preemption").join(" ") });
  const beforeInterruptedSummary = app.state().summary;
  ai.summaryGate = new Promise(resolve => { finishSummary = resolve; });
  const automatic = app.understand();
  await wait(() => app.state().busy === "summary");
  assert.equal((await post("chat", { text: "" })).status, 400);
  assert.equal(ai.summaryAborts, 0, "不正な質問では自動要約を中断しない");
  await post("chat", { text: "自動要約より質問を優先して" });
  await wait(() => !app.state().busy && app.store.messages().at(-1)?.text === "冪等性の説明です。");
  await automatic;
  assert.equal(ai.summaryAborts, 1);
  assert.equal(app.state().summary, beforeInterruptedSummary);
  assert.equal(app.state().autoError, null);
  assert.ok(app.state().pendingWords >= 300, "中断した字幕は未要約のまま保持する");
  finishSummary(); ai.summaryGate = null;
  await app.understand();
  assert.equal(app.state().pendingWords, 0, "質問の後で自動要約を再実行できる");
  app.store.caption({ key: originalCaption.source_key, text: originalCaption.text });
  const callsBeforeLocalFrame = ai.prompts.length;
  ws.send(JSON.stringify({ type: "shared-frame", tabId: 12, image: "data:image/jpeg;base64,a2V5ZnJhbWU=", scene: "second-table", keyframe: { reason: "stable-content", stableMs: 5000 } }));
  await wait(() => app.store.latestFrame().scene === "second-table");
  assert.equal(ai.prompts.length, callsBeforeLocalFrame);
  ai.summaryGate = new Promise(resolve => { finishSummary = resolve; });
  assert.equal((await post("summary", {})).status, 202);
  await wait(() => app.state().busy === "summary");
  const callsDuringSummary = ai.prompts.length;
  assert.equal((await post("chat", { text: "画面のコードを説明して", captureScreen: true })).status, 202);
  await wait(() => JSON.parse(app.store.messages().findLast(message => message.role === "user").context).screen.status === "captured");
  assert.equal(app.state().busy, "summary");
  assert.equal(ai.summaryAborts, 1, "手動で依頼した要約は中断しない");
  assert.equal(ai.prompts.length, callsDuringSummary, "撮影だけがAIの順番待ちより先に完了する");
  const capturedAtSubmission = JSON.parse(app.store.messages().findLast(message => message.role === "user").context).screen.frameId;
  finishSummary();
  ai.summaryGate = null;
  await wait(() => !app.state().busy && ai.images.at(-1) === "data:image/jpeg;base64,ZnJlc2g=");
  assert.equal(app.store.nativeThread(), previousThread);
  const screenQuestion = app.store.messages().findLast(message => message.role === "user");
  const attachment = JSON.parse(screenQuestion.context).screen;
  assert.equal(attachment.status, "sent");
  assert.equal(typeof attachment.frameId, "string");
  assert.equal(attachment.frameId, capturedAtSubmission);
  const screenUrl = `http://127.0.0.1:44318/api/messages/${screenQuestion.id}/screen`;
  assert.equal((await fetch(screenUrl)).status, 401);
  const savedScreen = await fetch(screenUrl, { headers: { "X-Local-Token": app.token } });
  assert.equal(savedScreen.status, 200);
  assert.equal((await savedScreen.json()).image, "data:image/jpeg;base64,ZnJlc2g=");
  const assistantId = app.store.messages().at(-1).id;
  assert.equal((await fetch(`http://127.0.0.1:44318/api/messages/${assistantId}/screen`, { headers: { "X-Local-Token": app.token } })).status, 404);
  ai.summaryGate = new Promise(resolve => { finishSummary = resolve; });
  await post("summary", {});
  await wait(() => app.state().busy === "summary");
  const callsBeforeMissingScreen = ai.prompts.length;
  captureReady = false;
  await post("chat", { text: "画面を確認して", captureScreen: true });
  await wait(() => JSON.parse(app.store.messages().findLast(message => message.role === "user").context).screen.status === "failed");
  assert.equal(app.state().busy, "summary", "取得失敗もAIの完了を待たずに表示する");
  finishSummary();
  ai.summaryGate = null;
  await wait(() => app.store.messages().at(-1)?.text.includes("共有画面を取得できません"));
  assert.equal(ai.prompts.length, callsBeforeMissingScreen);
  assert.deepEqual(JSON.parse(app.store.messages().findLast(message => message.role === "user").context).screen, { status: "failed" });
  captureReady = true;
  caption();
  const chunk = { session, sequence: 0, pcm: Buffer.alloc(64000).toString("base64"), overlap: 0, at: Date.now(), clientQueueMs: 100, pendingChunks: 4 };
  assert.equal((await post("microphone/chunk", chunk)).status, 200);
  const speechTimingFile = join(dir, "speech-timing.jsonl");
  await wait(() => existsSync(speechTimingFile) && readFileSync(speechTimingFile, "utf8").trim().endsWith("}"));
  const speechTiming = JSON.parse(readFileSync(speechTimingFile, "utf8").trim());
  assert.equal(speechTiming.audioMs, 1000);
  assert.equal(speechTiming.recognitionMs, 2);
  assert.equal(speechTiming.clientQueueMs, 100);
  assert.equal(speechTiming.pendingChunks, 4);
  assert.doesNotMatch(JSON.stringify(speechTiming), /Validation|pcm|transcription/);
  await wait(() => app.state().captions.at(-1)?.translation != null);
  assert.equal(app.state().captionSource, "microphone");
  assert.equal(app.state().captionCount, 3);
  assert.equal((await post("microphone/chunk", chunk)).status, 200);
  assert.equal(app.state().captionCount, 3);
  await post("capture", { enabled: false });
  assert.equal((await post("microphone/chunk", { ...chunk, sequence: 1 })).status, 409);
  const previousLecture = app.state().sessionId;
  const oldSummary = app.state().summary;
  const created = await (await post("lectures/new", {})).json();
  assert.notEqual(created.state.sessionId, previousLecture);
  assert.equal(created.state.capture, false);
  assert.equal(created.state.captionCount, 0);
  assert.equal(created.state.summary, "");
  assert.equal(app.store.nativeThread(), undefined);
  assert.deepEqual(created.messages, []);
  await post("chat", { text: "この講義について" });
  await wait(() => !app.state().busy && ai.prompts.at(-1)?.includes("この講義について"));
  const freshPayload = JSON.parse(ai.prompts.at(-1).slice(ai.prompts.at(-1).indexOf("\n") + 1));
  assert.equal(freshPayload.lecture?.captions, undefined);
  assert.equal(freshPayload.previousConversation, undefined);
  assert.notEqual(app.store.nativeThread(), previousThread);
  await post("input", { source: "teams" });
  await post("capture", { enabled: true });
  caption();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.state().captionCount, 0);
  ws.send(JSON.stringify({ type: "captions", tabId: 12, items: [{ key: "new-lecture", text: "A separate lecture about deployment." }, { key: "new-tail", text: "." }] }));
  await wait(() => app.state().captions[0]?.translation != null);
  assert.notEqual(translator.threads.at(-1), translationThread);
  assert.equal(translator.prompts.at(-1), "A separate lecture about deployment.");
  assert.doesNotMatch(translator.prompts.at(-1), /idempotent/);
  const restored = await (await post("lectures/select", { id: previousLecture })).json();
  assert.equal(restored.state.captionCount, 3);
  assert.equal(restored.state.summary, oldSummary);
  assert.equal(app.store.nativeThread(), previousThread);
  await post("capture", { enabled: true });
  captionText = "An idempotent API handles retries safely.";
  caption();
  await wait(() => app.state().captions[0]?.text === captionText && app.state().captions[0]?.translation != null);
  assert.equal(translator.threads.at(-1), translationThread);
  const renamed = await (await post("lectures/rename", { id: previousLecture, title: "  Day 14 pytest  " })).json();
  assert.equal(renamed.state.lectureTitle, "Day 14 pytest");
  assert.equal(renamed.state.sessionId, previousLecture);
  assert.equal(renamed.state.captionCount, 3);
  assert.equal(app.store.nativeThread(), previousThread);
  assert.equal((await post("lectures/rename", { id: previousLecture, title: " " })).status, 400);
  await post("capture", { enabled: false });
  const todayCount = app.store.sessions().length;
  await post("lectures/today", {});
  assert.equal(app.store.sessions().length, todayCount, "同じ日は新規作成しない");
  app.store.meta("lecture-day", lectureDate(Date.now() - 86400000));
  app.store.db.prepare("UPDATE sessions SET created=?").run(Date.now() - 86400000);
  const daily = await (await post("lectures/today", {})).json();
  assert.notEqual(daily.state.sessionId, previousLecture);
  assert.equal(daily.state.lectureTitle, lectureDate() + " 講義");
  assert.equal(daily.state.captionCount, 0);
  assert.equal(daily.state.summary, "");
  assert.equal(app.store.nativeThread(), undefined);
  assert.equal(daily.messages.some(message => message.role === "user"), false);
  assert.equal(app.store.sessions().length, todayCount + 1);
  const sameDay = await (await post("lectures/today", {})).json();
  assert.equal(sameDay.state.sessionId, daily.state.sessionId);
  await post("lectures/select", { id: previousLecture });
  assert.equal(app.store.nativeThread(), previousThread, "過去講義の履歴とAIスレッドは復元できる");
  const historical = await (await post("lectures/today", {})).json();
  assert.equal(historical.state.sessionId, daily.state.sessionId, "アプリを開いたときは既存の当日講義へ戻す");
  assert.equal(historical.state.chatId, daily.state.chatId);
  assert.notEqual(historical.state.chatId, previousChat);
  assert.equal(app.store.nativeThread(), undefined);
  assert.equal(historical.messages.some(message => message.role === "user"), false);
  assert.equal(app.store.sessions().length, todayCount + 1, "当日の講義を重複作成しない");
  await post("lectures/select", { id: previousLecture });
  assert.equal(app.store.nativeThread(), previousThread);
  const slidesUrl = `http://127.0.0.1:44318/api/lectures/${previousLecture}/slides`;
  const localHeaders = { "X-Local-Token": app.token };
  assert.equal((await fetch(slidesUrl)).status, 401);
  const sentSlides = await (await fetch(slidesUrl, { headers: localHeaders })).json();
  assert.ok(sentSlides.slides.length > 0);
  assert.equal(new Set(sentSlides.slides.map(slide => slide.id)).size, sentSlides.slides.length);
  assert.ok(sentSlides.slides.every(slide => Object.keys(slide).sort().join() === "at,id"));
  const sentSlide = sentSlides.slides[0];
  app.store.db.prepare("INSERT OR REPLACE INTO frame_deliveries VALUES(?,?,?)").run("another-chat", sentSlide.id, "sent");
  const excluded = app.store.frame({ hash: "gallery-covered", image: "data:image/jpeg;base64,Y292ZXJlZA==" });
  app.store.db.prepare("INSERT INTO frame_deliveries VALUES(?,?,?)").run(app.store.chatId, excluded.id, "covered");
  const afterCovered = await (await fetch(slidesUrl, { headers: localHeaders })).json();
  assert.equal(afterCovered.slides.length, sentSlides.slides.length, "重複送信・未送信の画像を一覧へ加えない");
  assert.equal((await fetch(`${slidesUrl}/${excluded.id}`, { headers: localHeaders })).status, 404);
  assert.equal((await fetch(`${slidesUrl}/${sentSlide.id}`)).status, 401);
  const galleryImage = await fetch(`${slidesUrl}/${sentSlide.id}`, { headers: localHeaders });
  assert.equal(galleryImage.status, 200);
  assert.match((await galleryImage.json()).image, /^data:image\/jpeg;base64,/);
  assert.equal((await fetch(`http://127.0.0.1:44318/api/lectures/${daily.state.sessionId}/slides/${sentSlide.id}`, { headers: localHeaders })).status, 404);
  const emptySlides = await (await fetch(`http://127.0.0.1:44318/api/lectures/${daily.state.sessionId}/slides`, { headers: localHeaders })).json();
  assert.deepEqual(emptySlides.slides, []);
  const stockUrl = "http://127.0.0.1:44318/api/english-stock";
  assert.equal((await fetch(stockUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "explicit", lectureId: previousLecture }) })).status, 401);
  assert.equal((await post("english-stock", { text: " ", lectureId: previousLecture })).status, 400);
  assert.equal((await post("english-stock", { text: "a".repeat(4001), lectureId: previousLecture })).status, 400);
  assert.equal((await post("english-stock", { text: "explicit", lectureId: daily.state.sessionId })).status, 409);
  const savedStock = await post("english-stock", { text: "explicit", lectureId: previousLecture });
  assert.equal(savedStock.status, 201);
  const duplicateStock = await post("english-stock", { text: "explicit", lectureId: previousLecture });
  assert.equal(duplicateStock.status, 200);
  assert.equal((await duplicateStock.json()).item.id, (await savedStock.json()).item.id);
  await post("lectures/select", { id: daily.state.sessionId });
  assert.equal((await post("english-stock", { text: "might be", lectureId: daily.state.sessionId })).status, 201);
  const lectureExport = await (await fetch(stockUrl + "/export?scope=lecture", { headers: localHeaders })).json();
  assert.match(lectureExport.markdown, /> might be/);
  assert.doesNotMatch(lectureExport.markdown, /> explicit/);
  const allExport = await (await fetch(stockUrl + "/export?scope=all", { headers: localHeaders })).json();
  assert.match(allExport.markdown, /> explicit/);
  assert.match(allExport.markdown, /> might be/);
  assert.ok(allExport.filename.endsWith(".md"));
  assert.equal((await fetch(stockUrl + "/export?scope=invalid", { headers: localHeaders })).status, 400);
  assert.equal((await fetch(stockUrl + "/export?lectureId=missing", { headers: localHeaders })).status, 404);
  assert.equal((await fetch(stockUrl)).status, 401);
  const listing = await (await fetch(stockUrl + '?scope=lecture', { headers: localHeaders })).json();
  assert.deepEqual(listing.items.map(item => item.text), ['might be']);
  const allStocks = await (await fetch(stockUrl + '?scope=all', { headers: localHeaders })).json();
  assert.equal(allStocks.items.length, 2);
  const explicitStock = allStocks.items.find(item => item.text === 'explicit');
  assert.equal(explicitStock.lectureTitle, 'Day 14 pytest');
  assert.equal((await fetch(stockUrl + '?scope=invalid', { headers: localHeaders })).status, 400);
  const removeStock = (lectureId, headers = localHeaders) => fetch(stockUrl + '/' + explicitStock.id, { method: 'DELETE', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ lectureId }) });
  assert.equal((await removeStock(previousLecture, {})).status, 401);
  assert.equal((await removeStock(daily.state.sessionId)).status, 404);
  assert.equal(app.store.englishStock().length, 2);
  assert.equal((await removeStock(previousLecture)).status, 200);
  assert.equal((await removeStock(previousLecture)).status, 404);
  const remainingStocks = await (await fetch(stockUrl + '?scope=all', { headers: localHeaders })).json();
  assert.deepEqual(remainingStocks.items.map(item => item.text), ['might be']);
  const afterDelete = await (await fetch(stockUrl + '/export?scope=all', { headers: localHeaders })).json();
  assert.doesNotMatch(afterDelete.markdown, /> explicit/);
  await post("chat", { text: "Start receipt checks" });
  await wait(() => !app.state().busy);
  for (const received of [true, false]) {
    const original = "Caption for receipt " + received;
    app.store.caption({ key: "receipt-" + received, text: original });
    let release;
    ai.receiptEnabled = received;
    ai.questionGate = new Promise(resolve => { release = resolve; });
    await post("chat", { text: "Pending answer" });
    await wait(() => app.state().busy === "answer" && ai.prompts.at(-1)?.includes("Pending answer"));
    await post("cancel", {});
    await wait(() => !app.state().busy);
    release(); ai.questionGate = null; ai.receiptEnabled = true;
    await post("chat", { text: "Continue after cancel" });
    await wait(() => !app.state().busy && ai.prompts.at(-1)?.includes("Continue after cancel"));
    const payload = JSON.parse(ai.prompts.at(-1).slice(ai.prompts.at(-1).indexOf("\n") + 1));
    assert.equal(!!payload.lecture?.captions?.some(c => c.text === original), !received);
    app.store.caption({ key: "receipt-" + received, text: original + " corrected" });
    await post("chat", { text: "Read correction" });
    await wait(() => !app.state().busy && ai.prompts.at(-1)?.includes("Read correction"));
    const corrected = JSON.parse(ai.prompts.at(-1).slice(ai.prompts.at(-1).indexOf("\n") + 1));
    assert.equal(corrected.lecture.captions.length, 1);
    assert.equal(corrected.lecture.captions[0].text, original + " corrected");
    await post("chat", { text: "No new context" });
    await wait(() => !app.state().busy && ai.prompts.at(-1)?.includes("No new context"));
    const minimal = JSON.parse(ai.prompts.at(-1).slice(ai.prompts.at(-1).indexOf("\n") + 1));
    assert.deepEqual(Object.keys(minimal), ["request"]);
  }
  ws.close();
});


test("要約生成は既定で停止し、300語超過・手動更新でもAIを呼ばない", async t => {
  const dir = mkdtempSync(join(tmpdir(), "fde-summary-off-"));
  class Ai extends EventEmitter {
    status = { ready: true };
    calls = 0;
    async ask() { this.calls++; throw new Error("Unexpected AI call"); }
    close() {}
  }
  const ai = new Ai(), translator = new Ai();
  const app = await createApp({ root: fileURLToPath(new URL("../", import.meta.url)), dataDir: dir, port: 44319, ai, translator, resume: { capture: true }, speech: { close() {} } });
  app.http.listen(44319, "127.0.0.1");
  await once(app.http, "listening");
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  app.store.caption({ key: "finished", text: Array(350).fill("word").join(" ") });
  assert.equal(app.state().pendingWords, 350);
  await app.understand();
  const response = await fetch("http://127.0.0.1:" + app.http.address().port + "/api/summary", { method: "POST", headers: { "Content-Type": "application/json", "X-Local-Token": app.token }, body: "{}" });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /停止中/);
  assert.equal(ai.calls, 0);
  assert.equal(app.state().busy, null);
  assert.equal(app.store.captions().length, 1);
});
