import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { randomUUID } from 'node:crypto';

test('読み取り処理を再登録しても同じDOM字幕のIDを保持する', async () => {
  const source = readFileSync(new URL('../extension/captions.js', import.meta.url), 'utf8');
  const sent = [], listeners = new Set();
  const entry = { node: {}, text: 'An API is idempotent.', speaker: '' };
  const context = createContext({
    crypto: { randomUUID }, WeakMap, Set,
    document: { documentElement: {} },
    FDECaptionReader: { collect: () => ({ entries: [entry], health: {} }) },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    chrome: { runtime: {
      sendMessage: async (message) => { sent.push(message); return { enabled: true }; },
      onMessage: { addListener: (listener) => listeners.add(listener), removeListener: (listener) => listeners.delete(listener) },
    } },
  });
  runInContext(source, context);
  await Promise.resolve();
  const first = sent.find((m) => m.type === 'captions').items[0].key;
  runInContext(source, context);
  await Promise.resolve();
  assert.equal(sent.filter((m) => m.type === 'captions').at(-1).items[0].key, first);
  assert.equal(listeners.size, 1);
  entry.text += ' Retrying does not change the result.';
  for (const listener of listeners) listener({ type: 'config', enabled: true });
  assert.equal(sent.filter((m) => m.type === 'captions').at(-1).items[0].key, first);
  const listener = { addListener() {} };
  const background = createContext({ chrome: {
    runtime: { onMessage: listener }, tabs: { onUpdated: listener, onRemoved: listener },
    action: { onClicked: listener }, alarms: { create() {}, onAlarm: listener },
    storage: { local: { get: async () => ({}) } },
  } });
  runInContext(readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8'), background);
  const id = '9f4e62a8-8034-4e9f-a15d-c72154dbaafa';
  const makeNode = (text, uuid) => ({ textContent: text, '__reactFiber$test': { key: null, return: { key: '.$' + uuid } } });
  let nodes = [makeNode('An API is idempotent.', id)];
  background.document = { querySelectorAll: () => nodes };
  const read = (text, nativeIndex = 0) => background.readNativeCaptions([{ text, nativeIndex, key: 'random' }]);
  assert.equal(read(nodes[0].textContent)[0].key, 'teams:' + id);
  // A replacement DOM node with completely corrected text retains Teams' utterance identity.
  nodes = [makeNode('A transaction either succeeds or fails.', id)];
  assert.equal(read(nodes[0].textContent)[0].key, 'teams:' + id);
  assert.equal(read('Outdated DOM text').length, 0);
  nodes = [makeNode('Yes', id), makeNode('Yes', '69829c2c-739f-413e-92ca-f6d3fa73415f')];
  assert.notEqual(read('Yes', 0)[0].key, read('Yes', 1)[0].key);
});

test('マイク入力中も共有画面を読み取り、Teams字幕は無効のままにする', async () => {
  const scripts = [], messages = [], listener = { addListener() {} };
  const context = createContext({
    chrome: {
      runtime: { onMessage: listener, getManifest: () => ({ version: '1.4.0' }) },
      tabs: { query: async () => [{ id: 12 }], sendMessage: async (_tab, message) => { if (message.type === 'reader-version-v2') return '1.3.2'; messages.push(message); }, onUpdated: listener, onRemoved: listener },
      scripting: { executeScript: async options => { scripts.push(options); return [{ result: [] }]; } },
      storage: { local: { get: async () => ({}) } },
      action: { onClicked: listener }, alarms: { create() {}, onAlarm: listener },
    },
    WebSocket: { OPEN: 1 },
  });
  runInContext(readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8'), context);
  runInContext('config = { enabled: false, screenEnabled: true, selectedTab: 12 }', context);
  await runInContext('applyConfig()', context);
  assert.ok(scripts.some(call => call.files?.includes('screen.js')));
  assert.equal(messages[0].enabled, false);
});
