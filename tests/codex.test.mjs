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
  async start() { this.status.ready = true; this.status.model = this.model; }
  async rpc(method, params, _timeoutMs, onWritten) {
    this.calls.push([method, params.threadId]);
    if (method === "thread/start" || method === "thread/resume") this.threadInstructions.push(params.baseInstructions);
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

test("通常の質問用接続の動作は維持する", async () => {
  const client = new FakeTransport();
  await client.ask("question", { threadId: "question-thread" });
  assert.deepEqual(client.calls.map(([method]) => method), ["thread/resume", "turn/start", "thread/unsubscribe"]);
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
