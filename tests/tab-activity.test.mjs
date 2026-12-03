import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function fixture({ rejectAttach = false, waitAttach } = {}) {
  const calls = [], detached = [];
  const tabs = new Map([[1, { url: "https://teams.microsoft.com/v2/", autoDiscardable: true }], [2, { url: "https://teams.cloud.microsoft/", autoDiscardable: false }], [3, { url: "https://example.com", autoDiscardable: true }]]);
  const api = {
    tabs: {
      get: async id => { if (!tabs.has(id)) throw new Error("Tab closed"); return { ...tabs.get(id) }; },
      update: async (id, value) => { calls.push(["update", id, value]); Object.assign(tabs.get(id), value); },
    },
    debugger: {
      onDetach: { addListener: callback => detached.push(callback) },
      attach: async source => { calls.push(["attach", source.tabId]); if (waitAttach) await waitAttach; if (rejectAttach) throw new Error("Another debugger is attached"); },
      sendCommand: async (source, method, value) => calls.push([method, source.tabId, value]),
      detach: async source => { calls.push(["detach", source.tabId]); detached.forEach(fn => fn(source)); },
    },
  };
  const context = vm.createContext({ URL, console });
  vm.runInContext(readFileSync(new URL("../extension/tab-activity.js", import.meta.url), "utf8"), context);
  return { activity: new context.FDETabActivity(api), calls, tabs, detached };
}

test("対象のTeamsだけ表示中として扱い、タブ変更・停止では元に戻す", async () => {
  const { activity, calls, tabs } = fixture();
  await activity.setTarget(1);
  await activity.setTarget(1);
  assert.equal(calls.filter(c => c[0] === "attach").length, 1);
  assert.equal(tabs.get(1).autoDiscardable, false);
  assert.ok(calls.some(c => c[0] === "Emulation.setFocusEmulationEnabled" && c[2].enabled));
  await activity.setTarget(2);
  assert.equal(tabs.get(1).autoDiscardable, true);
  assert.ok(calls.findIndex(c => c[0] === "detach" && c[1] === 1) < calls.findIndex(c => c[0] === "attach" && c[1] === 2));
  await activity.setTarget(null);
  assert.equal(tabs.get(2).autoDiscardable, false);
  await activity.setTarget(3);
  assert.equal(calls.some(c => c[0] === "attach" && c[1] === 3), false);
  assert.ok(calls.filter(c => c[0] === "update").every(c => Object.keys(c[2]).join() === "autoDiscardable"));
});

test("他のデバッガーが使用中なら触らず、ユーザーによる解除後は勝手に再接続しない", async () => {
  const failed = fixture({ rejectAttach: true });
  await assert.rejects(failed.activity.setTarget(1), /Another debugger/);
  assert.equal(failed.tabs.get(1).autoDiscardable, true);
  assert.equal(failed.calls.some(c => c[0] === "detach"), false);
  await failed.activity.setTarget(1);
  assert.equal(failed.calls.filter(c => c[0] === "attach").length, 1);
  const { activity, calls, detached, tabs } = fixture();
  await activity.setTarget(1);
  detached.forEach(fn => fn({ tabId: 1 }));
  await activity.setTarget(1);
  assert.equal(calls.filter(c => c[0] === "attach").length, 1);
  assert.equal(tabs.get(1).autoDiscardable, true);
  await activity.setTarget(null);
  await activity.setTarget(1);
  assert.equal(calls.filter(c => c[0] === "attach").length, 2);
  await activity.setTarget(null);
});

test("接続中に停止されても最後に解除し、前面化や会議操作のコマンドを送らない", async () => {
  let finish;
  const waitAttach = new Promise(resolve => { finish = resolve; });
  const { activity, calls } = fixture({ waitAttach });
  const start = activity.setTarget(1);
  await new Promise(resolve => setImmediate(resolve));
  const stop = activity.setTarget(null);
  finish();
  await Promise.all([start, stop]);
  assert.equal(activity.active, null);
  assert.equal(calls.at(-1)[0], "update");
  assert.equal(calls.at(-1)[2].autoDiscardable, true);
  assert.ok(calls.every(c => ["attach", "detach", "update", "Emulation.setFocusEmulationEnabled"].includes(c[0])));
});
