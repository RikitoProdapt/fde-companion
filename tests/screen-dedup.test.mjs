import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "../server/store.mjs";
import { ScreenDeduplicator, SCREEN_DEDUP_METHOD, parseRepresentatives } from "../server/screen-dedup.mjs";
import { selectScreens, recordScreens } from "../server/screen-context.mjs";

function frame(store, name) {
  const value = store.frame({ hash: name, image: "data:image/jpeg;base64," + Buffer.from(name).toString("base64") });
  store.db.prepare("UPDATE frames SET importance='{}' WHERE id=?").run(value.id);
  return value;
}
const result = representatives => ({ status: "completed", output: [{ content: [{ type: "output_text", text: JSON.stringify({ representatives }) }] }], usage: { input_tokens: 1000, output_tokens: 20 } });
const response = representatives => ({ ok: true, json: async () => result(representatives) });

test("低詳細の一括判定で新しい代表へ集約し、原画像・明示添付・新スレッドを保持する", async () => {
  const store = new Store(":memory:"), requests = [];
  const service = new ScreenDeduplicator(store, { key: "test", fetcher: async (url, options) => {
    const body = JSON.parse(options.body); requests.push(body);
    assert.equal(url, "https://api.openai.com/v1/responses");
    return response(Array(body.input[0].content.length / 2).fill(body.input[0].content.length / 2 - 1));
  } });
  try {
    const frames = Array.from({ length: 6 }, (_, i) => frame(store, "slide-" + i));
    for (const f of frames.slice(1)) { service.enqueue(f.id); service.enqueue(f.id); }
    await service.flush();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, "gpt-6.2-sol");
    assert.equal(requests[0].reasoning.effort, "low");
    assert.equal(requests[0].service_tier, "default");
    assert.equal(requests[0].store, false);
    assert.equal(requests[0].input[0].content.filter(c => c.type === "input_image" && c.detail === "low").length, 6);
    const plan = await selectScreens(store, store.chatId, frames.at(-1));
    assert.deepEqual(plan.selected.map(f => f.id), [frames.at(-1).id]);
    assert.equal(plan.covered.length, 5);
    assert.equal(store.db.prepare("SELECT count(*) n FROM frames WHERE image IS NOT NULL").get().n, 6);
    assert.equal(store.db.prepare("SELECT count(*) n FROM screen_dedup_batches").get().n, 1);
    const forced = await selectScreens(store, store.chatId, frames[0], true);
    assert.ok(forced.selected.some(f => f.id === frames[0].id && f.role === "requested-current"));
    recordScreens(store, store.chatId, plan);
    assert.deepEqual((await selectScreens(store, store.chatId, frames.at(-1))).selected, []);
    store.newChat();
    assert.deepEqual((await selectScreens(store, store.chatId, frames.at(-1))).selected.map(f => f.id), [frames.at(-1).id]);
    store.db.prepare("UPDATE frames SET image=NULL WHERE id=?").run(frames.at(-1).id);
    assert.equal((await selectScreens(store, store.chatId, null)).selected.length, 5);
  } finally { await service.close(); store.close(); }
});

test("後続バッチで代表が変わっても、過去の省略先を残る画像へ直接つなぎ直す", async () => {
  const store = new Store(":memory:");
  const service = new ScreenDeduplicator(store, { key: "test", fetcher: async (_, options) => {
    const n = JSON.parse(options.body).input[0].content.length / 2;
    return response(Array(n).fill(n - 1));
  } });
  try {
    const a = frame(store, "a"), b = frame(store, "b");
    service.enqueue(a.id); service.enqueue(b.id); await service.flush();
    const c = frame(store, "c"), d = frame(store, "d");
    service.enqueue(c.id); service.enqueue(d.id); await service.flush();
    for (const f of [a, b, c]) assert.equal(store.db.prepare("SELECT reference_id FROM screen_decisions WHERE frame_id=?").get(f.id).reference_id, d.id);
    assert.deepEqual((await selectScreens(store, store.chatId, d)).selected.map(f => f.id), [d.id]);
  } finally { await service.close(); store.close(); }
});

test("判定待ちで質問を待たせず、処理中の同じ画像を再登録しない", async () => {
  const store = new Store(":memory:"); let complete;
  const service = new ScreenDeduplicator(store, { key: "test", fetcher: () => new Promise(resolve => { complete = resolve; }) });
  try {
    const a = frame(store, "a"), b = frame(store, "b");
    service.enqueue(a.id); service.enqueue(b.id);
    const job = service.flush();
    service.enqueue(b.id);
    assert.equal(service.pending.size, 0);
    assert.equal((await selectScreens(store, store.chatId, b)).selected.length, 2);
    complete(response([1, 1])); await job;
    assert.deepEqual((await selectScreens(store, store.chatId, b)).selected.map(f => f.id), [b.id]);
  } finally { await service.close(); store.close(); }
});

test("失敗・不完全な回答・循環・不正な番号では新規画像をすべて残す", async () => {
  for (const mock of [
    { ok: false, status: 429 },
    { ok: true, json: async () => ({ ...result([1, 1]), status: "incomplete" }) },
    response([1, 0]), response([2, 2]), response([1]),
  ]) {
    const store = new Store(":memory:");
    const service = new ScreenDeduplicator(store, { key: "test", fetcher: async () => mock });
    try {
      const a = frame(store, "a"), b = frame(store, "b");
      service.enqueue(a.id); service.enqueue(b.id); await service.flush();
      assert.equal((await selectScreens(store, store.chatId, b)).selected.length, 2);
      assert.equal(store.db.prepare("SELECT count(*) n FROM screen_decisions WHERE duplicate=1").get().n, 0);
      assert.ok(store.db.prepare("SELECT error FROM screen_dedup_batches").get().error);
    } finally { await service.close(); store.close(); }
  }
  assert.throws(() => parseRepresentatives(result([0, null]), 2));
});

test("少数でも待機期限に実行し、講義を混ぜず、比較は最大10枚とする", async () => {
  const store = new Store(":memory:"), counts = [];
  const service = new ScreenDeduplicator(store, { key: "test", waitMs: 20, fetcher: async (_, options) => {
    const n = JSON.parse(options.body).input[0].content.length / 2; counts.push(n);
    return response(Array.from({ length: n }, (_, i) => i));
  } });
  try {
    for (let i = 0; i < 10; i++) frame(store, "history-" + i);
    const fresh = frame(store, "fresh"); service.enqueue(fresh.id);
    store.newSession();
    const a = frame(store, "lecture2-a"), b = frame(store, "lecture2-b");
    service.enqueue(a.id); service.enqueue(b.id);
    for (let attempt = 0; attempt < 10 && counts.length < 2; attempt++) await delay(10);
    assert.deepEqual(counts, [6, 2]);
    for (let i = 0; i < 7; i++) frame(store, "other-history-" + i);
    const five = Array.from({ length: 5 }, (_, i) => frame(store, "new-" + i));
    five.forEach(f => service.enqueue(f.id)); await service.flush();
    assert.equal(counts.at(-1), 10);
    assert.equal(store.db.prepare("SELECT method FROM screen_decisions WHERE frame_id=?").get(fresh.id).method, SCREEN_DEDUP_METHOD);
  } finally { await service.close(); store.close(); }
});

test("旧判定・対応先なし・循環では省かず、キーなしではAPIを呼ばない", async () => {
  const store = new Store(":memory:");
  const service = new ScreenDeduplicator(store, { key: "", fetcher: async () => { throw new Error("must not call"); } });
  try {
    const a = frame(store, "a"), b = frame(store, "b");
    store.db.prepare("INSERT INTO screen_decisions(frame_id,reference_id,duplicate,probability,elapsed_ms,created) VALUES(?,?,1,1,1,1)").run(a.id, b.id);
    assert.equal((await selectScreens(store, store.chatId, b)).selected.length, 2);
    store.db.prepare("UPDATE screen_decisions SET method=?").run(SCREEN_DEDUP_METHOD);
    store.db.prepare("INSERT INTO screen_decisions(frame_id,reference_id,duplicate,elapsed_ms,created,method) VALUES(?,?,1,1,1,?)").run(b.id, a.id, SCREEN_DEDUP_METHOD);
    assert.equal((await selectScreens(store, store.chatId, b)).selected.length, 2);
    service.enqueue(a.id);
    assert.equal(service.pending.size, 0);
    store.db.prepare("DELETE FROM screen_decisions WHERE frame_id=?").run(b.id);
    store.db.prepare("UPDATE frames SET image=NULL WHERE id=?").run(b.id);
    assert.deepEqual((await selectScreens(store, store.chatId, null)).selected.map(f => f.id), [a.id]);
  } finally { await service.close(); store.close(); }
});
