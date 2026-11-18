import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { exportEnglishStock } from "../server/english-stock.mjs";

test("英語ストックは講義ごとに保存し、重複を増やさず講義別・全体で書き出す", () => {
  const store = new Store(":memory:");
  try {
    const first = store.id;
    const saved = store.saveEnglishStock("explicit\nsecond line");
    assert.equal(saved.created, true);
    assert.equal(store.saveEnglishStock("explicit\nsecond line").item.id, saved.item.id);
    assert.equal(store.englishStock(first).length, 1);
    store.newSession(); store.activate(store.id);
    const second = store.id;
    store.db.prepare("UPDATE sessions SET title=? WHERE id=?").run("Second lecture", second);
    store.saveEnglishStock("might be");
    assert.equal(store.englishStock(first)[0].text, "explicit\nsecond line");
    assert.equal(store.englishStock(second)[0].text, "might be");
    assert.equal(store.englishStock().length, 2);
    const all = exportEnglishStock(store.englishStock());
    assert.match(all, /> explicit\n> second line/);
    assert.match(all, /## Second lecture/);
    assert.match(all, /> might be/);
    assert.doesNotMatch(exportEnglishStock(store.englishStock(first)), /might be/);
    assert.match(exportEnglishStock([]), /保存された項目はありません/);
  } finally { store.close(); }
});
