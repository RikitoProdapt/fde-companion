import test from "node:test";
import assert from "node:assert/strict";
import { Codex } from "../server/codex.mjs";
import { TurnTiming } from "../server/turn-timing.mjs";
import { LECTURE_INSTRUCTIONS, TRANSLATION_INSTRUCTIONS } from "../server/prompts.mjs";

class FakeTransport extends Codex {
  calls = [];
  turn = 0;
  notifications = [];
  inputs = [];
  threadInstructions = [];
  threadConfigs = [];
  async start() { this.status.ready = true; this.status.model = this.model; }
  async rpc(method, params, _timeoutMs, onWritten) {
    this.calls.push([method, params.threadId]);
    if (method === "thread/start" || method === "thread/resume") this.threadInstructions.push(params.baseInstructions);
    if (method === "thread/start" || method === "thread/resume") this.threadConfigs.push(params.config);
    if (method === "thread/start") return { thread: { id: "lecture-a" } };
    if (method === "thread/resume") return { thread: { id: params.threadId } };
    if (method === "turn/start") {
      this.inputs.push(params.input);
      onWritten?.();
      const id = "turn-" + ++this.turn;
      setImmediate(() => {
        for (const notification of this.notifications) this.receive({ ...notification, params: { ...notification.params, threadId: params.threadId } });
        this.receive({ method: "item/completed", params: { threadId: params.threadId, item: { type: "agentMessage", text: params.threadId } } });
        this.receive({ method: "turn/completed", params: { threadId: params.threadId, turn: { id, status: "completed" } } });
      });
      return { turn: { id } };
    }
    return {};
  }
}

test("翻訳接続を継続し、講義切替と接続断では読み込み状態を切り替える", async () => {
  const client = new FakeTransport({ reuseThread: true });
  assert.equal(await client.ask("first", { onThread() {} }), "lecture-a");
  assert.equal(await client.ask("next", { threadId: "lecture-a" }), "lecture-a");
  assert.deepEqual(client.calls.map(([method]) => method), ["thread/start", "turn/start", "turn/start"]);
  assert.equal(await client.ask("other lecture", { threadId: "lecture-b" }), "lecture-b");
  assert.deepEqual(client.calls.slice(-3), [["thread/unsubscribe", "lecture-a"], ["thread/resume", "lecture-b"], ["turn/start", "lecture-b"]]);
  client.fail(new Error("transport disconnected"));
  assert.equal(await client.ask("reconnected", { threadId: "lecture-b" }), "lecture-b");
  assert.deepEqual(client.calls.slice(-2), [["thread/resume", "lecture-b"], ["turn/start", "lecture-b"]]);
});

test("翻訳の自動コンパクションを既存・新規スレッドに適用し、同じスレッドを維持する", async () => {
  const client = new FakeTransport({ reuseThread: true, autoCompactTokenLimit: 96000 });
  await client.ask("new", { onThread() {} });
  await client.ask("continued", { threadId: "lecture-a" });
  client.fail(new Error("reconnect"));
  await client.ask("resumed", { threadId: "lecture-a" });
  assert.deepEqual(client.threadConfigs.map(config => config.model_auto_compact_token_limit), [96000, 96000]);
  assert.equal(client.calls.filter(([method]) => method === "thread/start").length, 1);
  assert.ok(client.calls.filter(([method]) => method === "turn/start").every(([, id]) => id === "lecture-a"));
  const timing = new TurnTiming("gpt-6-luna", "low");
  timing.notification("item/started", { item: { type: "contextCompaction" } });
  timing.notification("item/completed", { item: { type: "contextCompaction" } });
  const record = timing.finish("completed");
  assert.ok(record.marks.compactionComplete >= record.marks.compactionStarted);
});

test("通常の質問用接続の動作は維持する", async () => {
  const client = new FakeTransport();
  await client.ask("question", { threadId: "question-thread" });
  assert.deepEqual(client.calls.map(([method]) => method), ["thread/resume", "turn/start", "thread/unsubscribe"]);
  assert.deepEqual(client.threadConfigs, [{ web_search: "disabled" }]);
});

test("手動停止と応答期限超過を異なる理由で通知する", async () => {
  for (const timeout of [false, true]) {
    const client = new FakeTransport({ reuseThread: true });
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const rpc = client.rpc.bind(client);
    client.rpc = async (method, params, ...rest) => {
      if (method === "turn/start") { started(); return { turn: { id: "waiting" } }; }
      return rpc(method, params, ...rest);
    };
    const response = client.ask("question", { threadId: "lecture-a" });
    await ready;
    await new Promise(resolve => setImmediate(resolve));
    if (timeout) client.cancel(Object.assign(new Error("AIの応答が3分以内に完了しなかったため中断しました。"), { code: "TURN_TIMEOUT" }));
    else client.cancel();
    await assert.rejects(response, error => timeout ? error.code === "TURN_TIMEOUT" && error.message.includes("3分") : error.message === "回答を停止しました。");
  }
});

test("質問用の広い圧縮閾値を既存スレッドの再開にも適用する", async () => {
  const client = new FakeTransport({ reuseThread: true, autoCompactTokenLimit: 400000 });
  await client.ask("continued", { threadId: "question-thread" });
  await client.ask("next", { threadId: "question-thread" });
  assert.equal(client.threadConfigs[0].model_auto_compact_token_limit, 400000);
  assert.equal(client.calls.filter(([method]) => method === "thread/resume").length, 1);
  assert.equal(client.calls.filter(([method]) => method === "thread/start").length, 0);
});

test("入力の受領はターンIDの一致で確認し、中断後の遅延通知では確定しない", async () => {
  for (const received of [true, false]) {
    const client = new FakeTransport({ reuseThread: true }), controller = new AbortController();
    let notifyTurn, confirmed = 0, saved = 0;
    const started = new Promise(resolve => { notifyTurn = resolve; });
    const rpc = client.rpc.bind(client);
    client.rpc = async (method, params, ...rest) => {
      if (method === "turn/start") { notifyTurn(); return { turn: { id: "accepted-turn" } }; }
      return rpc(method, params, ...rest);
    };
    const result = client.ask("question", { threadId: "lecture-a", signal: controller.signal, onInput: () => confirmed++, onThread: () => saved++ });
    await started;
    await new Promise(resolve => setImmediate(resolve));
    client.receive({ method: "item/completed", params: { threadId: "lecture-a", turnId: "other-turn", item: { type: "userMessage" } } });
    assert.equal(confirmed, 0);
    const receipt = { method: "item/completed", params: { threadId: "lecture-a", turnId: "accepted-turn", item: { type: "userMessage" } } };
    if (received) { client.receive(receipt); client.receive(receipt); }
    controller.abort();
    await assert.rejects(result, /停止/);
    client.receive(receipt);
    assert.equal(confirmed, received ? 1 : 0);
    assert.equal(saved, 0);
  }
});

test("コンパニオンの指示は新規・既存スレッドへ適用し、翻訳の指示と分離する", async () => {
  const client = new FakeTransport();
  await client.ask("question", { onThread() {} });
  await client.ask("follow-up", { threadId: "lecture-a" });
  assert.match(client.threadInstructions[0], /FDEになるための研修のコンパニオン/);
  assert.deepEqual(client.threadInstructions, [LECTURE_INSTRUCTIONS, LECTURE_INSTRUCTIONS]);
  const translator = new FakeTransport({ instructions: TRANSLATION_INSTRUCTIONS, reuseThread: true });
  await translator.ask("translate", { onThread() {} });
  assert.deepEqual(translator.threadInstructions, [TRANSLATION_INSTRUCTIONS]);
});

test("候補画像と現在画像を指定した順番で同じ質問に添付する", async () => {
  const client = new FakeTransport();
  await client.ask("explain", { image: "previous-screen", images: ["current-screen"] });
  assert.deepEqual(client.inputs[0].filter(item => item.type === "image").map(item => item.url), ["previous-screen", "current-screen"]);
});

test("質問のWeb検索設定は新規・既存スレッドへ適用し、検索回数を計測する", async () => {
  const client = new FakeTransport({ webSearch: true });
  client.notifications = [{ method: "item/completed", params: { item: { type: "webSearch" } } }];
  let timing;
  await client.ask("search", { onThread() {}, onTiming: record => { timing = record; } });
  await client.ask("follow-up", { threadId: "lecture-a" });
  assert.deepEqual(client.threadConfigs.map(c => c.web_search), ["live", "live"]);
  assert.equal(timing.webSearchCount, 1);
});

test("スレッド再開中に中断された要約は新しい生成を開始しない", async () => {
  const client = new FakeTransport(), controller = new AbortController();
  const rpc = client.rpc.bind(client);
  client.rpc = async (...args) => {
    if (args[0] === "thread/resume") controller.abort();
    return rpc(...args);
  };
  await assert.rejects(client.ask("summary", { threadId: "lecture-a", signal: controller.signal }), /停止/);
  assert.equal(client.calls.some(([method]) => method === "turn/start"), false);
});

test("講義切替で初回処理を中断したスレッドIDを保存しない", async () => {
  const controller = new AbortController(), client = new FakeTransport();
  let saved = null;
  const rpc = client.rpc.bind(client);
  client.rpc = async (...args) => {
    const result = await rpc(...args);
    if (args[0] === "thread/start") controller.abort();
    return result;
  };
  await assert.rejects(client.ask("first", { signal: controller.signal, onThread: id => { saved = id; } }), /停止/);
  assert.equal(saved, null);
  assert.equal(client.calls.some(([method]) => method === "turn/start"), false);
});

test("初回ターンが失敗したIDは保存せず、正常完了したIDだけ保存する", async () => {
  const client = new FakeTransport();
  let saved = null;
  const rpc = client.rpc.bind(client);
  client.rpc = async (...args) => {
    if (args[0] === "turn/start") throw new Error("initial turn failed");
    return rpc(...args);
  };
  await assert.rejects(client.ask("first", { onThread: id => { saved = id; } }), /initial turn failed/);
  assert.equal(saved, null);
  client.rpc = rpc;
  await client.ask("retry", { onThread: id => { saved = id; } });
  assert.equal(saved, "lecture-a");
});

test("中断した要約の遅延通知が次の質問を終了させない", () => {
  const client = new FakeTransport();
  client.cancelledTurnId = "old-summary";
  const job = { threadId: "lecture-a", turnId: "new-question", text: "", final: "" };
  client.active = job;
  client.receive({ method: "item/agentMessage/delta", params: { threadId: "lecture-a", turnId: "old-summary", delta: "old" } });
  client.receive({ method: "turn/completed", params: { threadId: "lecture-a", turn: { id: "old-summary", status: "interrupted" } } });
  assert.equal(client.active, job);
  assert.equal(job.text, "");
  client.receive({ method: "item/agentMessage/delta", params: { threadId: "lecture-a", turnId: "new-question", delta: "answer" } });
  assert.equal(job.text, "answer");
});

test("受信停止と再試行を数値化し、本文やエラー文を記録しない", () => {
  let now = 0;
  const timing = new TurnTiming("gpt-6-luna", "low", () => now);
  now = 100; timing.notification("item/agentMessage/delta", { delta: "PRIVATE_TRANSLATION" });
  now = 3200; timing.notification("item/agentMessage/delta", { delta: "PRIVATE_TRANSLATION" });
  timing.notification("error", { willRetry: true, error: { message: "PRIVATE_ERROR" } });
  const record = timing.finish("completed");
  assert.equal(record.maxDeltaGapMs, 3100);
  assert.deepEqual(record.gapsOver1s, [{ afterMs: 100, gapMs: 3100 }]);
  assert.equal(record.reportedRetries.length, 1);
  assert.equal(record.deltaCount, 2);
  assert.doesNotMatch(JSON.stringify(record), /PRIVATE_/);
});

test("翻訳完了時に計測を一度返し、失敗しても本文を計測へ混ぜない", async () => {
  const records = [], client = new FakeTransport({ reuseThread: true });
  client.notifications = [{ method: "item/agentMessage/delta", params: { delta: "PRIVATE_TRANSLATION" } }];
  await client.ask("PRIVATE_PROMPT", { onThread() {}, onTiming: record => records.push(record) });
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "completed");
  assert.equal(records[0].deltaCount, 1);
  assert.ok(Number.isFinite(records[0].marks.stdioWritten));
  assert.ok(Number.isFinite(records[0].marks.firstDelta));
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE_/);
  client.rpc = async () => { throw new Error("PRIVATE_ERROR"); };
  await assert.rejects(client.ask("PRIVATE_PROMPT", { threadId: "other", onTiming: record => records.push(record) }));
  assert.equal(records.length, 2);
  assert.equal(records[1].status, "failed");
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE_/);
});
