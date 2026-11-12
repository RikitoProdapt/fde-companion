// Pair only with the local application, never with a Teams page or arbitrary site.
window.addEventListener("message", (event) => {
  if (
    event.source !== window ||
    event.origin !== location.origin ||
    event.data?.type !== "fde:pair"
  )
    return;
  const { token } = event.data;
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return;
  chrome.runtime.sendMessage({ type: "pair", token }).catch(() => {});
});
