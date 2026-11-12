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

async function applyConfig() {
  const tabs = await chrome.tabs.query({ url: TEAM_URLS });
  for (const tab of tabs) {
    const message = {
      type: "config",
      enabled: config.enabled && config.selectedTab === tab.id,
    };
    if (installing.has(tab.id)) continue;
    installing.add(tab.id);
    try {
      const version = await chrome.tabs.sendMessage(tab.id, { type: "reader-version-v2" }).catch(() => null);
      message.enabled = config.enabled && config.selectedTab === tab.id;
      if (message.enabled && version !== chrome.runtime.getManifest().version) {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames: true },
          files: ["reader.js", "captions.js"],
        });
      }
      await chrome.tabs.sendMessage(tab.id, message);
    } catch {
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
          config.selectedTab !== message.selectedTab;
        config = message;
        if (changed) applyConfig();
      }
    } catch {
      /* Invalid data cannot enable capture. */
    }
  };
  ws.onerror = () => ws.close();
  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    config = { enabled: false, selectedTab: null };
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
        candidates: message.candidates,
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
