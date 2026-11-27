(() => {
  // Read DOM text/attributes only. No clicks, events, DOM/media writes or Teams APIs.
  const exact = [
    "closed-caption-text",
    "closed-caption-text-content",
    "transcript-text",
    "transcript-message-content",
    "transcript-utterance",
    "transcript-message-text",
    "caption-text",
    "caption-text-content",
    "closed-captions-text",
    "closed-caption-v2-text",
    "transcript-entry-content",
    "transcript-text-content",
  ]
    .map((tid) => `[data-tid="${tid}"]`)
    .concat('[data-tid="closed-caption-renderer"] [data-tid="message-body"]')
    .join(",");
  const controls =
    'button,input,textarea,select,[role="button"],[role="menu"],[role="toolbar"]';
  const label =
    /^(?:live captions?|live transcription|transcript|ライブ字幕|ライブキャプション|文字起こし)$/i;
  const text = (node) =>
    (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
  const usable = (node) =>
    !node.closest(controls) &&
    !/(?:speaker|author|language|title|timestamp)/i.test(
      node.getAttribute("data-tid") || "",
    ) &&
    text(node).length > 0;
  function rootsOf(root) {
    const roots = [root];
    for (const node of root.querySelectorAll("*"))
      if (node.shadowRoot) roots.push(...rootsOf(node.shadowRoot));
    return roots;
  }
  function leaf(nodes) {
    const set = [...new Set(nodes)].filter(usable);
    return set.filter(
      (node) => !set.some((other) => other !== node && node.contains(other)),
    );
  }
  const scopesByDocument = new WeakMap();
  const scopeSelector = '[data-tid="closed-caption-renderer-wrapper"],[data-tid="closed-caption-renderer"],[data-tid="closed-captions-renderer"],[data-tid="closed-caption-container"],[data-tid="transcript-list"],[role="log"],[role="region"],section[aria-label]';
  const discoverySelector = exact + ',[data-tid*="caption" i],[data-tid*="transcript" i],[class*="caption" i],[class*="transcript" i],[aria-label*="caption" i],[aria-label*="transcript" i],[aria-label*="字幕"],[aria-label*="文字起こし"],h1,h2,h3,[role="heading"]';
  function find(root, selector) {
    return [...(root.matches?.(selector) ? [root] : []), ...root.querySelectorAll(selector)];
  }
  function collect(document, rediscover = false) {
    const previous = scopesByDocument.get(document);
    const cached = !rediscover && previous?.scopes.length && previous.scopes.every(root => root.isConnected) ? previous : null;
    const roots = cached ? cached.scopes : rootsOf(document);
    let nodes = leaf(
        roots.flatMap((root) => find(root, exact)),
      ),
      method = "exact";
    if (!nodes.length) {
      nodes = leaf(
        roots.flatMap((root) =>
          find(root, "[data-tid]").filter((node) =>
            /(?:closed.?captions?|caption|transcript).*(?:text|content|utterance|message-body)/i.test(
              node.getAttribute("data-tid") || "",
            ),
          ),
        ),
      );
      method = "caption-attributes";
    }
    if (!nodes.length) {
      const scopes = roots.flatMap((root) =>
        [
          ...find(root,
            '[role="region"][aria-label],section[aria-label],[role="complementary"][aria-label],[data-tid="closed-caption-renderer"],[data-tid="closed-captions-renderer"],[data-tid="closed-caption-container"]',
          ),
        ].filter((node) =>
          /caption|transcript|字幕|文字起こし/i.test(
            node.getAttribute("aria-label") ||
              node.getAttribute("data-tid") ||
              "",
          ),
        ),
      );
      for (const root of roots)
        for (const heading of find(root,
          'h1,h2,h3,[role="heading"]',
        )) {
          if (!label.test(text(heading))) continue;
          let ancestor = heading.parentElement;
          for (
            let depth = 0;
            ancestor && depth < 5;
            depth++, ancestor = ancestor.parentElement
          ) {
            if (
              ancestor === document.body ||
              ancestor === document.documentElement
            )
              break;
            const body = text(ancestor);
            if (
              body.length > text(heading).length + 30 &&
              body.length < 12000 &&
              ancestor.querySelectorAll("button").length < 8
            ) {
              scopes.push(ancestor);
              break;
            }
          }
        }
      nodes = leaf(
        scopes.flatMap((scope) => {
          const bodies = leaf([
            ...scope.querySelectorAll(
              '[data-tid="message-body"],[role="listitem"],p,[dir="auto"],[class*="caption-text" i]',
            ),
          ]);
          return bodies.length ? bodies : [scope];
        }),
      );
      method = "caption-panel";
    }
    const nativeNodes = [...document.querySelectorAll('[data-tid="closed-caption-text"]')];
    const entries = nodes
      .map((node) => {
        const row = node.closest(
          '[data-tid="transcript-message"],[data-tid="transcript-entry"],[data-tid*="caption-container"],li',
        );
        const speaker =
          row
            ?.querySelector(
              '[data-tid="author"],[data-tid="speaker-name"],[data-tid*="caption-speaker"],[data-tid="transcript-speaker-name"]',
            )
            ?.textContent?.trim() || "";
        return {
          node,
          nativeIndex: nativeNodes.indexOf(node),
          text: text(node).replace(
            /^(?:Live Captions|ライブ字幕|文字起こし)\s*/i,
            "",
          ),
          speaker,
        };
      })
      .filter((entry) => entry.text.length > 0 && !label.test(entry.text));
    const scopes = cached?.scopes || [...new Set(nodes.map(node => node.closest(scopeSelector) || node.parentElement || node.getRootNode()))];
    const discoveryRoots = cached?.discoveryRoots || roots;
    const result = {
      entries,
      discoveryRoots,
      watchRoots: scopes,
      health: {
        method: entries.length ? method : "not-found",
        nodes: entries.length,
        roots: roots.length,
        candidates: cached?.candidates || roots
          .flatMap((root) =>
            [...root.querySelectorAll("[data-tid],[aria-label],[class]")]
              .filter((node) =>
                /caption|transcri|字幕|文字起こし/i.test(
                  [
                    node.getAttribute("data-tid"),
                    node.getAttribute("aria-label"),
                    node.getAttribute("class"),
                  ].join(" "),
                ),
              )
              .slice(0, 60)
              .map((node) => ({
                tag: node.tagName,
                tid: node.getAttribute("data-tid") || "",
                cls: (node.getAttribute("class") || "").slice(0, 180),
                role: node.getAttribute("role") || "",
                characters: text(node).length,
                children: [...node.children].slice(0, 6).map((child) => ({
                  tag: child.tagName,
                  tid: child.getAttribute("data-tid") || "",
                  cls: (child.getAttribute("class") || "").slice(0, 150),
                })),
              })),
          )
          .slice(0, 80),
      },
    };
    scopesByDocument.set(document, { scopes, discoveryRoots, candidates: result.health.candidates });
    return result;
  }
  function shouldDiscover(document, records) {
    const scopes = scopesByDocument.get(document)?.scopes || [];
    return records.some(record => {
      if (scopes.some(root => root.contains(record.target))) return false;
      if ([...record.removedNodes].some(node => scopes.some(root => node === root || node.contains?.(root)))) return true;
      return [...record.addedNodes].some(node => node.nodeType === 1 && (node.shadowRoot || node.matches(discoverySelector) || node.querySelector(discoverySelector)));
    });
  }
  globalThis.FDECaptionReader = { collect, shouldDiscover };
})();
