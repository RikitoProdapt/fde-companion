(() => {
  // A stale isolated-world flag can survive an extension reload. Replace the
  // old observer rather than incorrectly treating it as an active connection.
  const retained = globalThis.__fdeCaptionReaderV2?.state;
  try {
    globalThis.__fdeCaptionReaderV2?.dispose?.();
  } catch {}
  const state = retained || { prefix: crypto.randomUUID(), nodes: new WeakMap(), counter: 0 };
  const { prefix, nodes } = state;
  let enabled = false,
    scheduled = null,
    poll = null,
    lastHealth = "",
    rediscover = false,
    watchedRoots = [],
    discoveryRoots = [];
  const send = (message) => {
    try {
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch {
      configure(false);
    }
  };
  const normalize = (value) =>
    value
      .toLowerCase()
      .replace(/[.,!?;:]/g, "")
      .trim();
  function scan(force = false) {
    scheduled = null;
    if (!enabled || !globalThis.FDECaptionReader) return;
    const { entries, health, watchRoots = [document.documentElement], discoveryRoots: nextDiscoveryRoots = [document.documentElement] } = FDECaptionReader.collect(document, rediscover),
      signature = JSON.stringify(health);
    rediscover = false;
    if (nextDiscoveryRoots.length !== discoveryRoots.length || nextDiscoveryRoots.some((root, index) => root !== discoveryRoots[index])) {
      discoveryObserver.disconnect();
      discoveryRoots = nextDiscoveryRoots;
      for (const root of discoveryRoots) discoveryObserver.observe(root, { subtree: true, childList: true });
    }
    if (watchRoots.length !== watchedRoots.length || watchRoots.some((root, index) => root !== watchedRoots[index])) {
      observer.disconnect();
      watchedRoots = watchRoots;
      for (const root of watchedRoots) observer.observe(root, { subtree: true, childList: true, characterData: true });
    }
    if (force || signature !== lastHealth) {
      send({ type: "reader-health", ...health });
      lastHealth = signature;
    }
    const items = [];
    for (const { node, text, speaker, nativeIndex } of entries) {
      if (text.length > 6000) continue;
      const previous = nodes.get(node);
      if (previous?.text === text && !force) continue;
      const common = previous
        ? text.split(" ").filter((w) => previous.text.split(" ").includes(w))
            .length / Math.max(1, text.split(" ").length)
        : 0;
      const revision =
        previous &&
        (normalize(text).startsWith(normalize(previous.text)) ||
          normalize(previous.text).startsWith(normalize(text)) ||
          common > 0.65);
      const key = revision ? previous.key : `${prefix}-${++state.counter}`;
      nodes.set(node, { text, key });
      items.push({ key, text, speaker, nativeIndex });
    }
    if (items.length) send({ type: "captions", items: items.slice(-100) });
  }
  // Throttle: ongoing Teams DOM updates must not indefinitely postpone reads.
  const observer = new MutationObserver(() => {
    if (enabled && scheduled === null)
      scheduled = setTimeout(() => scan(), 350);
  });
  const discoveryObserver = new MutationObserver(records => {
    if (!enabled || !FDECaptionReader.shouldDiscover?.(document, records)) return;
    rediscover = true;
    if (scheduled === null) scheduled = setTimeout(() => scan(), 350);
  });
  function configure(value) {
    const changed = enabled !== value;
    enabled = value;
    if (!enabled) {
      observer.disconnect();
      discoveryObserver.disconnect();
      watchedRoots = [];
      discoveryRoots = [];
      clearTimeout(scheduled);
      clearInterval(poll);
      scheduled = null;
      poll = null;
      return;
    }
    if (changed) {
      rediscover = true;
      discoveryObserver.observe(document.documentElement, { subtree: true, childList: true });
      poll = setInterval(() => scan(), 2500);
    }
    scan(true);
  }
  const onMessage = (message, _sender, respond) => {
    if (message.type === "reader-version-v2") respond("1.5.2");
    if (message.type === "config") configure(!!message.enabled);
  };
  chrome.runtime.onMessage.addListener(onMessage);
  globalThis.__fdeCaptionReaderV2 = {
    state,
    dispose() {
      configure(false);
      try {
        chrome.runtime.onMessage.removeListener(onMessage);
      } catch {}
    },
  };
  chrome.runtime
    .sendMessage({ type: "ready" })
    .then((result) => configure(!!result?.enabled))
    .catch(() => {});
})();
