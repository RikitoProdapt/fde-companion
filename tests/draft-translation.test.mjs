import test from "node:test";
import assert from "node:assert/strict";
import { DraftTranslations } from "../src/draft-translation.ts";

const tick = () => new Promise(resolve => setImmediate(resolve));
const caption = (id, text, translation = null) => ({ id, text, translation });

test("途中字幕のChrome仮訳を作り、Luna本翻訳が届いたら仮訳を破棄する", async () => {
  const calls = [];
  const drafts = new DraftTranslations({ create: async () => ({
    translate: async text => { calls.push(text); return "仮訳:" + text; }, destroy() {},
  }) }, () => {});
  drafts.update("lecture", [caption(1, "Hello")]);
  await tick();
  assert.equal(drafts.get(1, "Hello"), "仮訳:Hello");
  drafts.update("lecture", [caption(1, "Hello", "こんにちは")]);
  assert.equal(drafts.get(1, "Hello"), null);
  assert.deepEqual(calls, ["Hello"]);
  drafts.dispose();
});

test("処理中に増えた字幕は最新版へまとめ、古い結果を表示しない", async () => {
  const calls = [], resolve = [];
  const drafts = new DraftTranslations({ create: async () => ({
    translate: text => { calls.push(text); return new Promise(done => resolve.push(done)); }, destroy() {},
  }) }, () => {});
  drafts.update("lecture", [caption(1, "Do not")]);
  await tick();
  drafts.update("lecture", [caption(1, "Do not call")]);
  drafts.update("lecture", [caption(1, "Do not call the API")]);
  resolve.shift()("古い訳");
  await tick();
  assert.equal(drafts.get(1, "Do not call the API"), null);
  assert.deepEqual(calls, ["Do not", "Do not call the API"]);
  resolve.shift()("APIを呼ばない");
  await tick();
  assert.equal(drafts.get(1, "Do not call the API"), "APIを呼ばない");
  drafts.update("lecture", [caption(1, "Do not call the API yet")]);
  assert.equal(drafts.display("lecture", 1), "APIを呼ばない");
  assert.equal(drafts.display("other-lecture", 1), null);
  resolve.shift()("まだAPIを呼ばない");
  await tick();
  assert.equal(drafts.display("lecture", 1), "まだAPIを呼ばない");
  drafts.update("lecture", [caption(1, "Do not call the API yet", "本翻訳")]);
  drafts.update("lecture", [caption(1, "Do not call the API yet. Wait.")]);
  assert.equal(drafts.display("lecture", 1), "本翻訳");
  resolve.shift()("更新後の仮訳");
  await tick();
  drafts.dispose();
});

test("Luna到着・講義切替・終了より遅れて返った仮訳を採用しない", async () => {
  const resolve = [];
  const drafts = new DraftTranslations({ create: async () => ({
    translate: () => new Promise(done => resolve.push(done)), destroy() {},
  }) }, () => {});
  drafts.update("A", [caption(1, "Hello")]);
  await tick();
  drafts.update("A", [caption(1, "Hello", "本翻訳")]);
  resolve.shift()("遅い仮訳");
  await tick();
  assert.equal(drafts.get(1, "Hello"), null);
  drafts.update("A", [caption(2, "Bye")]);
  drafts.update("B", []);
  resolve.shift()("別講義の訳");
  await tick();
  assert.equal(drafts.get(2, "Bye"), null);
  drafts.update("B", [caption(3, "Thanks")]);
  drafts.dispose();
  resolve.shift()("終了後の訳");
  await tick();
  assert.equal(drafts.get(3, "Thanks"), null);
});

test("API非対応・初回クリック要求・翻訳失敗でも本翻訳経路を妨げず再試行できる", async () => {
  const unsupported = new DraftTranslations(undefined, () => {});
  unsupported.update("A", [caption(1, "Hello")]);
  assert.equal(unsupported.status, "unavailable");
  let activation = false, failure = true;
  const drafts = new DraftTranslations({ create: async () => {
    if (!activation) throw Object.assign(new Error(), { name: "NotAllowedError" });
    return { translate: async () => { if (failure) throw new Error("failed"); return "仮訳"; }, destroy() {} };
  } }, () => {});
  drafts.update("A", [caption(1, "Hello")]);
  await tick();
  assert.equal(drafts.status, "activation");
  activation = true;
  await drafts.prepare();
  await tick();
  assert.equal(drafts.status, "error");
  failure = false;
  await drafts.prepare();
  await tick();
  assert.equal(drafts.get(1, "Hello"), "仮訳");
  drafts.dispose();
});
