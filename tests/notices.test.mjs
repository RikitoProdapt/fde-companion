import test from "node:test";
import assert from "node:assert/strict";
import { noticeKey, visibleNotice, retainDismissed } from "../src/notices.ts";

test("サーバー由来の通知を閉じると、同じ状態の再配信でも再表示しない", () => {
  const translation = { source: "translation", text: "翻訳のタイムアウト" };
  const notices = [{ source: "local", text: "" }, translation];
  const dismissed = new Set();
  assert.equal(visibleNotice(notices, dismissed), translation);
  dismissed.add(noticeKey(translation));
  assert.equal(visibleNotice(notices, retainDismissed(notices, dismissed)), undefined);
  const different = { source: "screen", text: "共有映像を読み取れません" };
  assert.equal(visibleNotice([...notices, different], dismissed), different);
});

test("解消した通知の閉じた状態を解除し、同じ障害が再発したら表示する", () => {
  const notice = { source: "translation", text: "翻訳のタイムアウト" };
  const dismissed = new Set([noticeKey(notice)]);
  const cleared = retainDismissed([{ source: "translation", text: null }], dismissed);
  assert.equal(cleared.size, 0);
  assert.equal(visibleNotice([notice], cleared), notice);
});
