import test from "node:test";
import assert from "node:assert/strict";
import { CAPTION_SEPARATOR, selectTranslationBatch, translationText, parseTranslations, translationSource } from "../server/translation-batch.mjs";

test("最新のマイク字幕だけを最大3件取り出し、時系列で日本語訳と対応させる", () => {
  const rows = [1, 2, 3, 4].map(id => ({ id, source_key: "mic:session:" + id, text: "English " + id }));
  rows.push({ id: 0, source_key: "10:teams:old", text: "Teams" });
  const selected = selectTranslationBatch(rows);
  assert.deepEqual(selected.map(r => r.id), [2, 3, 4]);
  assert.equal(translationText(selected), ["English 2", "English 3", "English 4"].join("\n" + CAPTION_SEPARATOR + "\n"));
  assert.deepEqual(parseTranslations(selected, "訳2\n\n" + CAPTION_SEPARATOR + "\n訳3\n" + CAPTION_SEPARATOR + "\n訳4"), [
    { id: 2, translation: "訳2" }, { id: 3, translation: "訳3" }, { id: 4, translation: "訳4" },
  ]);
  assert.deepEqual(selectTranslationBatch(rows, true).map(r => r.id), [4]);
});

test("Teamsとマイクを混ぜず、1件ならそのまま、区切りが原文にある場合も単独で送る", () => {
  const mic = { id: 1, source_key: "mic:s:1", text: "Mic" };
  const teams = { id: 2, source_key: "10:teams:2", text: "Teams" };
  assert.deepEqual(selectTranslationBatch([mic, teams]), [teams]);
  assert.deepEqual(selectTranslationBatch([mic]), [mic]);
  assert.equal(translationText([mic]), "Mic");
  assert.deepEqual(parseTranslations([mic], "マイク"), [{ id: 1, translation: "マイク" }]);
  const collision = { id: 3, source_key: "mic:s:3", text: CAPTION_SEPARATOR };
  assert.deepEqual(selectTranslationBatch([mic, collision]), [collision]);
});

test("件数不一致・空の訳・長すぎる訳は字幕へ誤って割り当てない", () => {
  const rows = [{ id: 1, text: "First" }, { id: 2, text: "Second" }];
  for (const text of ["まとめられた訳", "訳" + CAPTION_SEPARATOR, "訳" + CAPTION_SEPARATOR + "長".repeat(257)]) {
    assert.throws(() => parseTranslations(rows, text), error => error.code === "TRANSLATION_BATCH_INVALID");
  }
  assert.throws(() => parseTranslations(rows.slice(0, 1), ""));
});

test("マイクの機械的な句の連続反復だけを翻訳入力で整理し、原文・Teams・2回の反復を変えない", () => {
  const phrase = "sha 256 encryption with JWT";
  const source = "And then for security I used " + Array(15).fill(phrase).join(" ") + " and a salt.";
  const row = { id: 1, source_key: "mic:s:1", text: source };
  assert.equal(translationText([row]), "And then for security I used " + phrase + " and a salt.");
  assert.equal(row.text, source);
  assert.equal(translationSource({ ...row, source_key: "10:teams:1" }), source);
  const repeatedTwice = phrase + " " + phrase;
  assert.equal(translationSource({ ...row, text: repeatedTwice }), repeatedTwice);
  const distinct = "Use SHA 256 for hashing. Use AES 256 for encryption.";
  assert.equal(translationSource({ ...row, text: distinct }), distinct);
});
