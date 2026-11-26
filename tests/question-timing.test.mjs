import test from "node:test";
import assert from "node:assert/strict";
import { QuestionTimings } from "../src/question-timing.ts";

test("送信・受信・React反映後のフレーム境界を別々に計測し、再描画で重複記録しない", () => {
  let now = 100;
  const timing = new QuestionTimings(() => now), frames = [], records = [];
  const render = messages => timing.rendered(messages, done => frames.push(done), row => records.push(row), () => true);
  timing.start("request");
  now = 120; timing.ack("request");
  now = 200; timing.received("request", "assistant", false);
  render([{ id: "assistant", text: "" }]);
  assert.equal(frames.length, 0);
  render([{ id: "assistant", text: "PRIVATE_ANSWER" }]);
  render([{ id: "assistant", text: "PRIVATE_ANSWER" }]);
  now = 220; frames.shift()();
  assert.equal(records[0].firstResponseMs, 100);
  assert.equal(records[0].firstRenderMs, 120);
  assert.equal(records[0].postAckMs, 20);
  now = 300; timing.received("request", "assistant", true);
  render([{ id: "assistant", text: "PRIVATE_ANSWER" }]);
  now = 320; frames.shift()();
  assert.equal(records[1].completeMs, 200);
  assert.equal(records[1].completeRenderMs, 220);
  assert.equal(timing.jobs.size, 0);
  assert.equal(records.length, 2);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE_/);
});

test("ストリームなしの即時完了と送信失敗を扱い、未知の質問は計測しない", () => {
  let now = 0;
  const timing = new QuestionTimings(() => now), frames = [], records = [];
  timing.received("unknown", "other", true);
  timing.start("request");
  now = 10; timing.received("request", "assistant", true, false);
  timing.rendered([{ id: "assistant", text: "done" }], done => frames.push(done), row => records.push(row), () => false);
  now = 20; frames.forEach(done => done());
  assert.deepEqual(records.map(row => row.phase), ["first-render", "complete-render"]);
  assert.equal(records[1].visible, false);
  assert.equal(records[1].responseVisible, false);
  timing.start("failed");
  timing.drop("failed");
  assert.equal(timing.jobs.size, 0);
});
