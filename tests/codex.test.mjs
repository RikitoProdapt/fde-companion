import test from "node:test";
import assert from "node:assert/strict";
import { Codex } from "../server/codex.mjs";

class FakeTransport extends Codex {
  calls = [];
  turn = 0;
  async start() { this.status.ready = true; this.status.model = this.model; }
  async rpc(method, params) {
    this.calls.push([method, params.threadId]);
    if (method === "thread/start") return { thread: { id: "lecture-a" } };
    if (method === "thread/resume") return { thread: { id: params.threadId } };
    if (method === "turn/start") {
      const id = "turn-" + ++this.turn;
      setImmediate(() => {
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
