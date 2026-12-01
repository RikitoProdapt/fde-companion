import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { ScreenDecisions } from "../server/screen-decisions.mjs";
import { selectScreens, recordScreens } from "../server/screen-context.mjs";

function frame(store, hash) {
  const value = store.frame({ hash, image: "data:image/jpeg;base64," + Buffer.from(hash).toString("base64") });
  store.db.prepare("UPDATE frames SET importance='{}' WHERE id=?").run(value.id);
  return value;
}

test("確実な重複だけを省き、追加内容と明示添付を残す", async () => {
  const store = new Store(":memory:");
  const probabilities = [0.999, 0.1, 0.9];
  const requests = [];
  const service = new ScreenDecisions(store, { key: "test", fetcher: async (_, options) => {
    requests.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ answers: [{ type: "predicate", name: "duplicate", probability: probabilities.shift() }], usage: { input_tokens: 3000 } }) };
  } });
  try {
    const a = frame(store, "a"), b = frame(store, "b"), c = frame(store, "c"), d = frame(store, "d");
    service.enqueue(b.id); service.enqueue(b.id); service.enqueue(c.id); service.enqueue(d.id);
    await service.queue;
    assert.equal(requests.length, 3);
    assert.equal(requests[1].input[0].content[1].image_url, a.image);
    const plan = await selectScreens(store, store.chatId, d);
    assert.deepEqual(plan.selected.map(f => f.id), [a.id, c.id, d.id]);
    assert.deepEqual(plan.covered.map(f => f.id), [b.id]);
    assert.deepEqual((await selectScreens(store, store.chatId, b, true)).selected.map(f => f.id), [a.id, c.id, d.id, b.id]);
    recordScreens(store, store.chatId, plan);
    assert.deepEqual((await selectScreens(store, store.chatId, d)).selected, []);
    const chat = store.newChat();
    assert.deepEqual((await selectScreens(store, chat, d)).selected.map(f => f.id), [a.id, c.id, d.id]);
    store.db.prepare("UPDATE frames SET image=NULL WHERE id=?").run(a.id);
    assert.ok((await selectScreens(store, chat, d)).selected.some(f => f.id === b.id));
  } finally { await service.close(); store.close(); }
});

test("判定中・API失敗・不正な判定は画像を省かず、講義をまたいで比較しない", async () => {
  const store = new Store(":memory:");
  let complete;
  const service = new ScreenDecisions(store, { key: "test", fetcher: () => new Promise(resolve => { complete = resolve; }) });
  try {
    const a = frame(store, "a"), b = frame(store, "b");
    service.enqueue(b.id);
    await Promise.resolve();
    assert.deepEqual((await selectScreens(store, store.chatId, b)).selected.map(f => f.id), [a.id, b.id]);
    complete({ ok: false, status: 429 });
    await service.queue;
    assert.equal(store.db.prepare("SELECT error FROM screen_decisions WHERE frame_id=?").get(b.id).error, "HTTP 429");
    service.fetcher = async () => ({ ok: true, json: async () => ({ answers: [{ type: "predicate", name: "duplicate", probability: "1" }] }) });
    const c = frame(store, "c"); service.enqueue(c.id); await service.queue;
    assert.equal((await selectScreens(store, store.chatId, c)).selected.length, 3);
    store.newSession();
    const other = frame(store, "other"); service.enqueue(other.id); await service.queue;
    assert.equal(store.db.prepare("SELECT 1 FROM screen_decisions WHERE frame_id=?").get(other.id), undefined);
  } finally { await service.close(); store.close(); }
});
