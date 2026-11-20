import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import jpeg from "jpeg-js";
import { screenChanged, selectScreens, recordScreens } from "../server/screen-context.mjs";
import { Store } from "../server/store.mjs";
import { closeScreenSelector, selectRepresentatives } from "../server/screen-selector.mjs";
import { coverage } from "../server/screen-coverage.mjs";
after(closeScreenSelector);

function picture(rectangles = []) {
  const width = 320, height = 180, data = Buffer.alloc(width * height * 4, 255);
  for (const [left, top, w, h, color] of rectangles) for (let y = top; y < top + h; y++) for (let x = left; x < left + w; x++) {
    const i = (y * width + x) * 4;
    data[i] = color[0]; data[i + 1] = color[1]; data[i + 2] = color[2];
  }
  return "data:image/jpeg;base64," + jpeg.encode({ width, height, data }, 95).data.toString("base64");
}

test("カーソル程度の再送を除外し、小さな色付き追記・コード変更は残す", () => {
  const baseline = picture();
  assert.equal(screenChanged(baseline, picture([[100, 60, 2, 20, [0, 0, 0]]])), false);
  assert.equal(screenChanged(baseline, picture([[100, 60, 3, 15, [200, 0, 0]]])), true);
  assert.equal(screenChanged(baseline, picture([[80, 70, 90, 10, [0, 0, 0]]])), true);
  assert.equal(screenChanged("invalid", baseline), true);
});

test("OpenCVは追記を集約し、数字・色変更・消された細い書き込みを保持する", () => {
  const first = picture([[30, 35, 80, 35, [200, 0, 0]]]);
  const finished = picture([[30, 35, 80, 35, [200, 0, 0]], [180, 90, 80, 35, [0, 0, 200]]]);
  const one = picture([[100, 80, 2, 18, [0, 0, 0]]]);
  const seven = picture([[100, 80, 2, 18, [0, 0, 0]], [94, 80, 8, 2, [0, 0, 0]]]);
  for (const [before, targets, expected] of [
    [first, [finished], true],
    [finished, [first], false],
    [one, [seven], false],
    [first, [picture([[30, 35, 80, 35, [0, 0, 200]]])], false],
    [picture([[100, 60, 3, 15, [200, 0, 0]]]), [picture()], false],
  ]) {
    const result = coverage(before, targets);
    assert.equal(result.error, undefined);
    assert.equal(result.covered, expected);
    assert.equal(coverage(before, targets).covered, expected);
  }
  assert.equal(coverage("unreadable", [finished]).covered, false);
});

test("同じ場面の追記は代表へまとめ、明示した現在画面は必ず添付する", async () => {
  const store = new Store(":memory:");
  try {
    const first = store.frame({ hash: "start", image: picture([[30, 35, 80, 35, [200, 0, 0]]]), scene: "board" });
    store.db.prepare("UPDATE frames SET importance=? WHERE id=?").run('{"reason":"stable-content"}', first.id);
    const current = store.frame({ hash: "finish", image: picture([[30, 35, 80, 35, [200, 0, 0]], [180, 90, 80, 35, [0, 0, 200]]]), scene: "board" });
    const plan = await selectScreens(store, store.chatId, current, true);
    assert.deepEqual(plan.selected.map(frame => frame.id), [current.id]);
    assert.ok(plan.covered.some(frame => frame.id === first.id));
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM frame_deliveries").get().n, 0);
    recordScreens(store, store.chatId, plan);
    store.meta("frame:" + store.chatId, current.id);
    assert.deepEqual((await selectScreens(store, store.chatId, current)).selected, []);
    assert.equal((await selectScreens(store, store.chatId, current, true)).selected[0].id, current.id);
  } finally { store.close(); }
});

test("未送信候補と現在画面を選び、既出候補を再送しない", async () => {
  const store = new Store(":memory:");
  try {
    const prior = store.frame({ hash: "prior", image: picture([[50, 50, 100, 20, [0, 0, 0]]]), scene: "prior" });
    store.db.prepare("UPDATE frames SET importance=? WHERE id=?").run(JSON.stringify({ reason: "long-display", shownMs: 40000 }), prior.id);
    const current = store.frame({ hash: "current", image: picture(), scene: "current" });
    const first = await selectScreens(store, store.chatId, current);
    assert.deepEqual(first.selected.map(f => f.role), ["previous-important", "current"]);
    recordScreens(store, store.chatId, first); store.meta("frame:" + store.chatId, current.id);
    const cursor = store.frame({ hash: "cursor", image: picture([[100, 60, 2, 20, [0, 0, 0]]]), scene: "current" });
    assert.equal((await selectScreens(store, store.chatId, cursor)).selected.length, 1, "未確認の細い変更はカーソルと決めつけず残す");
    assert.equal((await selectScreens(store, store.chatId, cursor, true)).selected[0].role, "requested-current");
    assert.equal((await selectScreens(store, store.chatId, current)).selected.length, 0);
    recordScreens(store, store.chatId, await selectScreens(store, store.chatId, current));
    assert.equal(store.db.prepare("SELECT kind FROM frame_deliveries WHERE chat=? AND frame_id=?").get(store.chatId, current.id).kind, "sent", "同じ画面の再送を省いても送信済み記録は消さない");
  } finally { store.close(); }
});

test("数字の小さな書き足しを送信前の差分判定で落とさない", async () => {
  const store = new Store(":memory:");
  try {
    const first = store.frame({ hash: "one", image: picture([[100, 80, 2, 18, [0, 0, 0]]]), scene: "digits" });
    store.db.prepare("UPDATE frames SET importance=? WHERE id=?").run('{"reason":"stable-content"}', first.id);
    const current = store.frame({ hash: "seven", image: picture([[100, 80, 2, 18, [0, 0, 0]], [94, 80, 8, 2, [0, 0, 0]]]), scene: "digits" });
    assert.deepEqual((await selectScreens(store, store.chatId, current)).selected.map(frame => frame.id), [first.id, current.id]);
  } finally { store.close(); }
});

test("選別の時間切れは画像を残し、比較結果を再利用し、別場面は照合しない", async () => {
  const frames = [
    { id: "cached-first", scene: "cache-board", image: picture([[30, 35, 80, 35, [200, 0, 0]]]) },
    { id: "cached-last", scene: "cache-board", image: picture([[30, 35, 80, 35, [200, 0, 0]], [180, 90, 80, 35, [0, 0, 200]]]) },
  ];
  assert.deepEqual((await selectRepresentatives(frames, [], { budgetMs: 0 })).selected, frames.map(frame => frame.id));
  const first = await selectRepresentatives(frames, []);
  assert.deepEqual(first.selected, [frames[1].id]);
  const repeat = await selectRepresentatives(frames, []);
  assert.deepEqual(repeat.selected, first.selected);
  assert.equal(repeat.metrics.compared, 0);
  assert.ok(repeat.metrics.cached > 0);
  const different = await selectRepresentatives(frames.map((frame, index) => ({ ...frame, scene: String(index) })), []);
  assert.equal(different.selected.length, 2);
  assert.equal(different.metrics.compared, 0);
});

test("質問までに蓄積した重要画面をすべて残し、受領後は再送しない", async () => {
  const store = new Store(":memory:");
  try {
    const frames = [1, 2, 3].map(n => {
      const frame = store.frame({ hash: "slide-" + n, image: picture([[n * 50, 50, 35, 35, [[180, 0, 0], [0, 180, 0], [0, 0, 180]][n - 1]]]), scene: "slide-" + n });
      store.db.prepare("UPDATE frames SET importance=? WHERE id=?").run('{"reason":"stable-content"}', frame.id);
      return frame;
    });
    const current = store.frame({ hash: "now", image: picture(), scene: "now" });
    const plan = await selectScreens(store, store.chatId, current);
    assert.deepEqual(plan.selected.map(frame => frame.id), [...frames.map(frame => frame.id), current.id]);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM frame_deliveries").get().n, 0);
    recordScreens(store, store.chatId, plan);
    store.meta("frame:" + store.chatId, current.id);
    assert.deepEqual((await selectScreens(store, store.chatId, current)).selected, []);
  } finally { store.close(); }
});

test("長時間表示の切り替え前を候補化し、一瞬の画面は候補にしない", () => {
  let now = 0, number = 0, pixels = new Uint8ClampedArray(40 * 40 * 4);
  const video = { readyState: 2, videoWidth: 40, videoHeight: 40, getBoundingClientRect: () => ({ width: 40, height: 40 }), getAttribute: key => key === "data-stream-type" ? "ScreenSharing" : null, play() { throw Error("Never operate Teams"); } };
  const ctx = createContext({ performance: { now: () => now }, crypto: { randomUUID: () => "scene-" + ++number }, document: { body: {}, querySelectorAll: () => [video], createElement: () => ({ getContext: () => ({ drawImage() {}, getImageData: () => ({ data: pixels }) }), toDataURL: () => "captured" }) } });
  runInContext(readFileSync(new URL("../extension/screen.js", import.meta.url), "utf8"), ctx);
  const capture = () => ctx.__fdeSharedScreen.capture();
  capture(); now = 2000; const first = capture();
  now = 40000; pixels = new Uint8ClampedArray(pixels.length).fill(255); capture();
  now = 42000; const next = capture();
  assert.equal(next.completedScene.id, first.scene);
  assert.equal(next.completedScene.reason, "long-display");
  assert.equal(next.completedScene.shownMs, 38000);
  assert.notEqual(next.scene, first.scene);
  now = 43000; pixels = new Uint8ClampedArray(pixels.length); capture();
  now = 45000; assert.equal(capture().completedScene, null);
});

test("同じ背景の表を表示中に安定フレーム化し、短い切替とカーソルでは再送候補を増やさない", () => {
  let now = 0, pixels = new Uint8ClampedArray(320 * 180 * 4).fill(30);
  const video = { readyState: 2, videoWidth: 320, videoHeight: 180, getBoundingClientRect: () => ({ width: 320, height: 180 }), getAttribute: key => key === "data-stream-type" ? "ScreenSharing" : null, play() { throw Error("Never operate Teams"); } };
  const ctx = createContext({ performance: { now: () => now }, crypto: { randomUUID: () => "scene" }, document: { body: {}, querySelectorAll: () => [video], createElement: () => ({ getContext: () => ({ drawImage() {}, getImageData: () => ({ data: pixels }) }), toDataURL: () => "captured" }) } });
  runInContext(readFileSync(new URL("../extension/screen.js", import.meta.url), "utf8"), ctx);
  const capture = () => ctx.__fdeSharedScreen.capture();
  capture(); now = 2000; capture(); now = 7000;
  assert.equal(capture().keyframe.reason, "stable-content");
  for (let y = 50; y < 100; y++) for (let x = 100; x < 160; x++) for (let c = 0; c < 3; c++) pixels[(y * 320 + x) * 4 + c] = 240;
  now = 8000; assert.equal(capture().keyframe, undefined);
  now = 10000; assert.equal(capture().keyframe, undefined);
  now = 13000; const table = capture();
  assert.equal(table.keyframe.reason, "stable-content");
  assert.equal(table.completedScene, undefined, "20%未満の表追加でも場面切替を待たない");
  now = 14000; pixels[(120 * 320 + 190) * 4] = 240; capture();
  now = 20000; assert.equal(capture().keyframe, undefined, "小さいカーソル差では再送しない");
});
