importScripts("tab-activity.js");
const tabActivity = new FDETabActivity(chrome);
const LOCAL = "http://127.0.0.1:4318";
const TEAM_URLS = [
  "https://teams.microsoft.com/*",
  "https://teams.cloud.microsoft/*",
  "https://*.teams.microsoft.com/*",
];
let socket = null,
  token = null,
  config = { enabled: false, selectedTab: null },
  ping = null,
  reconnect = null;
const installing = new Set();
const captionQueues = new Map();
const screenCandidates = new Map();
let screenTimer = null, screenPending = false, screenForced = false, screenStatus = "";
const screenRequests = [];

function configureScreen() {
  if (screenTimer) clearInterval(screenTimer);
  screenTimer = null;
  screenStatus = "";
  if ((config.screenEnabled ?? config.enabled) && config.selectedTab != null) {
    screenTimer = setInterval(() => captureSharedScreen(), 1000);
    captureSharedScreen();
  }
}

async function captureSharedScreen(force = false, requestId = null) {
  if (screenPending) { if (requestId) screenRequests.push(requestId); else screenForced ||= force; return; }
  if (!(config.screenEnabled ?? config.enabled) || config.selectedTab == null || socket?.readyState !== WebSocket.OPEN) return;
  screenPending = true;
  const tabId = config.selectedTab, transport = socket;
  try {
    const frames = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (force) => globalThis.__fdeSharedScreen?.capture(force), args: [force],
    });
    if (!(config.screenEnabled ?? config.enabled) || config.selectedTab !== tabId || socket !== transport || transport.readyState !== WebSocket.OPEN) return;
    const results = frames.map((frame) => frame.result).filter(Boolean);
    const ready = results.filter((result) => result.status === "ready");
    const result = ready.length === 1 ? ready[0] : ready.length > 1
      ? { status: "ambiguous", message: "複数の共有映像が検出されました。" }
      : results.find((result) => result.status === "unreadable" || result.status === "ambiguous") || { status: "not-found", message: "共有画面待ち" };
    const { image, elapsedMs, change, scene, completedScene, keyframe, ...health } = result;
    const signature = JSON.stringify(health);
    if (signature !== screenStatus || force || completedScene) {
      transport.send(JSON.stringify({ type: "screen-status", tabId, ...health, elapsedMs, completedScene, requestId }));
      screenStatus = signature;
    }
    if (image) transport.send(JSON.stringify({ type: "shared-frame", tabId, image, change, elapsedMs, scene, completedScene, keyframe, requestId }));
  } catch {
    if (requestId && transport?.readyState === WebSocket.OPEN) transport.send(JSON.stringify({ type: "screen-status", tabId, status: "unreadable", requestId }));
  } finally {
    screenPending = false;
    if (screenRequests.length) captureSharedScreen(true, screenRequests.shift());
    else if (screenForced) { screenForced = false; captureSharedScreen(true); }
  }
}

// Runs in Teams' MAIN world. Read existing DOM/React identity only; no Teams actions.
function readNativeCaptions(items) {
  const nodes = [...document.querySelectorAll('[data-tid="closed-caption-text"]')];
  return items.flatMap((item) => {
    if (!Number.isInteger(item.nativeIndex) || item.nativeIndex < 0) return [item];
    const node = nodes[item.nativeIndex];
    if (!node || (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim() !== item.text) return [];
    const property = Object.keys(node).find((key) => key.startsWith('__reactFiber$'));
    let fiber = property && node[property];
    for (let depth = 0; fiber && depth < 16; depth++, fiber = fiber.return) {
      const match = typeof fiber.key === 'string' && fiber.key.match(/^\.\$([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
      if (match) return [{ ...item, key: 'teams:' + match[1] }];
    }
    return []; // Do not invent another identity when native identity cannot be read.
  });
}

async function forwardCaptions(message, sender) {
  const transport = socket;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] },
      world: 'MAIN', func: readNativeCaptions, args: [message.items.slice(0, 100)],
    });
    if (socket !== transport || transport?.readyState !== WebSocket.OPEN ||
      !config.enabled || config.selectedTab !== sender.tab.id) return;
    const items = results.flatMap((result) => result.result || []);
    if (items.length) transport.send(JSON.stringify({ type: 'captions', tabId: sender.tab.id, items }));
  } catch {
    // A closing/re-rendering frame must not create fallback duplicate captions.
  }
}

async function readerRequest(operation, milliseconds = 3000) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Reader request timed out")), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}
async function applyConfig() {
  const tabs = await chrome.tabs.query({ url: TEAM_URLS });
  const keepActive = socket?.readyState === WebSocket.OPEN && (config.enabled || config.screenEnabled) && tabs.some(tab => tab.id === config.selectedTab);
  await tabActivity.setTarget(keepActive ? config.selectedTab : null).catch(error => console.warn("Teams tab activity failed:", error.message));
  for (const tab of tabs) {
    const message = {
      type: "config",
      enabled: config.enabled && config.selectedTab === tab.id,
    };
    if (installing.has(tab.id)) continue;
    installing.add(tab.id);
    let stage = "version";
    try {
      const version = await readerRequest(chrome.tabs.sendMessage(tab.id, { type: "reader-version-v2" }, { frameId: 0 }), 1000).catch(() => null);
      message.enabled = config.enabled && config.selectedTab === tab.id;
      const readingScreen = (config.screenEnabled ?? config.enabled) && config.selectedTab === tab.id;
      if ((message.enabled || readingScreen) && version !== chrome.runtime.getManifest().version) {
        stage = "inject";
        const files = ["reader.js", "captions.js", "screen.js"];
        const main = chrome.scripting.executeScript({ injectImmediately: true, target: { tabId: tab.id, frameIds: [0] }, files });
        chrome.scripting.executeScript({ injectImmediately: true, target: { tabId: tab.id, allFrames: true }, files }).catch(() => {});
        await readerRequest(main);

      }
      stage = "configure";
      await readerRequest(chrome.tabs.sendMessage(tab.id, message, { frameId: 0 }));
      chrome.tabs.sendMessage(tab.id, message).catch(() => {});
      if (message.enabled || readingScreen) {
        stage = "video-metadata";
        const frames = await readerRequest(chrome.scripting.executeScript({
          injectImmediately: true,
          target: { tabId: tab.id, allFrames: true }, world: "MAIN",
          func: () => [...document.querySelectorAll("video")].map((video) => {
            const ancestors = [];
            for (let el = video, i = 0; el && i < 8; el = el.parentElement, i++) {
              ancestors.push({ tag: el.tagName, attributes: Object.fromEntries([...el.attributes]
                .filter(({ name }) => name === "id" || name === "role" || name === "class" || name.startsWith("data-") || name.startsWith("aria-"))
                .map(({ name, value }) => [name, value.slice(0, 240)])) });
            }
            return { tag: "VIDEO_METADATA", width: video.videoWidth, height: video.videoHeight, readyState: video.readyState, paused: video.paused, ancestors };
          }),
        }));
        screenCandidates.set(tab.id, frames.flatMap((frame) => frame.result || []));
      }
    } catch (error) {
      if (socket?.readyState === WebSocket.OPEN && config.enabled && tab.id === config.selectedTab) socket.send(JSON.stringify({ type: "reader-health", tabId: tab.id, method: "not-found", nodes: 0, version: chrome.runtime.getManifest().version, candidates: [{ tag: "READER_ERROR", stage, error: String(error.message) }] }));
      /* Reader health reports whether injection succeeded. */
    } finally {
      installing.delete(tab.id);
    }
  }
  if (socket?.readyState === WebSocket.OPEN)
    socket.send(
      JSON.stringify({
        type: "tabs",
        tabs: tabs.map((tab) => ({ id: tab.id, title: tab.title || "Teams" })),
      }),
    );
}
function connect() {
  if (
    !token ||
    socket?.readyState === WebSocket.OPEN ||
    socket?.readyState === WebSocket.CONNECTING
  )
    return;
  const ws = new WebSocket("ws://127.0.0.1:4318/extension?token=" + token);
  socket = ws;
  ws.onopen = () => {
    clearInterval(ping);
    ping = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send('{"type":"pong"}');
        applyConfig();
      }
    }, 20000);
    applyConfig();
  };
  ws.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === "config") {
        const changed =
          config.enabled !== message.enabled ||
          config.screenEnabled !== message.screenEnabled ||
          config.selectedTab !== message.selectedTab;
        config = message;
        if (changed) { applyConfig(); configureScreen(); }
      }
      if (message.type === "capture-frame" && message.tabId === config.selectedTab) captureSharedScreen(true, message.requestId || null);
    } catch {
      /* Invalid data cannot enable capture. */
    }
  };
  ws.onerror = () => ws.close();
  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    config = { enabled: false, selectedTab: null };
    configureScreen();
    clearInterval(ping);
    applyConfig();
    clearTimeout(reconnect);
    reconnect = setTimeout(connect, 3000);
  };
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type === "pair") {
    if (
      !sender.tab?.url ||
      ![LOCAL, "http://localhost:4318"].some(
        (origin) => new URL(sender.tab.url).origin === origin,
      )
    )
      return;
    if (
      typeof message.token !== "string" ||
      !/^[a-f0-9]{64}$/.test(message.token)
    )
      return;
    if (token !== message.token) {
      const previous = socket;
      socket = null;
      previous?.close();
      token = message.token;
      chrome.storage.local.set({ token });
    }
    connect();
    respond({ ok: true });
  }
  if (message.type === "ready" && sender.tab?.id) {
    respond({
      enabled: config.enabled && sender.tab.id === config.selectedTab,
    });
    applyConfig();
  }
  if (
    message.type === "reader-health" &&
    sender.tab?.id === config.selectedTab &&
    config.enabled &&
    socket?.readyState === WebSocket.OPEN
  )
    socket.send(
      JSON.stringify({
        type: "reader-health",
        tabId: sender.tab.id,
        method: message.method,
        nodes: message.nodes,
        roots: message.roots,
        frameId: sender.frameId,
        version: chrome.runtime.getManifest().version,
        candidates: [...(screenCandidates.get(sender.tab.id) || []), ...(message.candidates || [])],
      }),
    );
  if (
    message.type === "captions" &&
    sender.tab?.id === config.selectedTab &&
    config.enabled &&
    socket?.readyState === WebSocket.OPEN
  ) {
    const previous = captionQueues.get(sender.tab.id) || Promise.resolve();
    const job = previous.then(() => forwardCaptions(message, sender)).catch(() => {});
    captionQueues.set(sender.tab.id, job);
    job.finally(() => { if (captionQueues.get(sender.tab.id) === job) captionQueues.delete(sender.tab.id); });
  }
});
chrome.tabs.onUpdated.addListener((_id, change) => {
  if (change.status === "complete") applyConfig();
});
chrome.tabs.onRemoved.addListener(() => applyConfig());
chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: LOCAL }));
chrome.alarms.create("reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => connect());
chrome.storage.local.get("token").then((data) => {
  token = data.token;
  connect();
});
