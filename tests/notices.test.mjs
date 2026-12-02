import test from "node:test";
import assert from "node:assert/strict";
import { noticeKey, visibleNotice, retainDismissed } from "../src/notices.ts";

test("サーバー由来の通知を閉じると、同じ状態の再配信でも再表示しない", () => {
  const translation = { source: "ai", text: "回答のタイムアウト" };
  const notices = [{ source: "local", text: "" }, translation];
  const dismissed = new Set();
  assert.equal(visibleNotice(notices, dismissed), translation);
  dismissed.add(noticeKey(translation));
  assert.equal(visibleNotice(notices, retainDismissed(notices, dismissed)), undefined);
  const different = { source: "screen", text: "共有映像を読み取れません" };
  assert.equal(visibleNotice([...notices, different], dismissed), different);
});

test("解消した通知の閉じた状態を解除し、同じ障害が再発したら表示する", () => {
  const notice = { source: "ai", text: "回答のタイムアウト" };
  const dismissed = new Set([noticeKey(notice)]);
  const cleared = retainDismissed([{ source: "ai", text: null }], dismissed);
  assert.equal(cleared.size, 0);
  assert.equal(visibleNotice([notice], cleared), notice);
});

test("翻訳処理と翻訳接続のエラーは常設通知に出さず、質問の操作エラーは表示する", () => {
  const background = [{ source: "translation", text: "翻訳の件数または長さが原文と一致しません。" }, { source: "translator", text: "接続エラー" }];
  assert.equal(visibleNotice(background, new Set()), undefined);
  const foreground = { source: "local", text: "質問を送信できませんでした。" };
  assert.equal(visibleNotice([...background, foreground], new Set()), foreground);
});
