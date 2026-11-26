import test from "node:test";
import assert from "node:assert/strict";
import { openMicrophone } from "../src/microphone.ts";

function fakeAudio(t) {
  const originals = new Map(["navigator", "AudioContext", "AudioWorkletNode"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const track = { stopped: 0, stop() { this.stopped++; } };
  let node;
  class Context {
    audioWorklet = { addModule: async () => {} };
    destination = {};
    createGain() { return { gain: { value: 1 }, connect: target => target }; }
    createMediaStreamSource() { return { connect: target => target }; }
    async resume() {}
    async close() {}
  }
  class Worklet {
    constructor() { node = this; }
    port = { onmessage: null, postMessage: () => {} };
    connect(target) { return target; }
  }
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  for (const [key, value] of Object.entries({ navigator: { mediaDevices: { getUserMedia: async () => stream } }, AudioContext: Context, AudioWorkletNode: Worklet })) Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => { for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  return { track, node: () => node, emit: value => node.port.onmessage({ data: { samples: Float32Array.of(value), overlap: 0, at: value } }) };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("認識待ちが3件を超えても録音を止めず、停止時の最後の音声まで順番に処理する", async t => {
  const audio = fakeAudio(t), sent = [], errors = [], releases = [];
  const recording = await openMicrophone(chunk => { sent.push(chunk); return new Promise(resolve => releases.push(resolve)); }, error => errors.push(error));
  for (let i = 0; i < 5; i++) audio.emit(i);
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(audio.track.stopped, 0);
  assert.deepEqual(errors, []);
  audio.node().port.postMessage = () => audio.emit(99);
  const stopping = recording.stop();
  for (let i = 0; i < 6; i++) { releases.shift()(); await tick(); }
  await stopping;
  assert.deepEqual(sent.map(chunk => chunk.sequence), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(sent.map(chunk => new Float32Array(Uint8Array.from(atob(chunk.pcm), c => c.charCodeAt(0)).buffer)[0]), [0, 1, 2, 3, 4, 99]);
  assert.ok(sent.every(chunk => Number.isFinite(chunk.clientQueueMs)));
  assert.equal(audio.track.stopped, 1);
});

test("実際の送信エラーは通知し、キャンセル後は待機音声を送らない", async t => {
  const audio = fakeAudio(t), errors = [];
  let release, sent = 0;
  const recording = await openMicrophone(async () => { sent++; await new Promise(resolve => { release = resolve; }); }, error => errors.push(error));
  audio.emit(0); audio.emit(1);
  await tick();
  await recording.cancel();
  release(); await tick();
  assert.equal(sent, 1);
  assert.equal(audio.track.stopped, 1);
  assert.deepEqual(errors, []);
  const failed = await openMicrophone(async () => { throw new Error("send failed"); }, error => errors.push(error));
  audio.emit(0); await tick();
  assert.equal(errors[0].message, "send failed");
  assert.equal(audio.track.stopped, 2);
  await failed.cancel();
});
