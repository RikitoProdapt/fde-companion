globalThis.FDETabActivity = class {
  constructor(api) {
    this.api = api;
    this.target = null;
    this.active = null;
    this.blocked = null;
    this.pending = Promise.resolve();
    api.debugger.onDetach.addListener(source => {
      if (this.active?.tabId !== source.tabId) return;
      const previous = this.active;
      this.active = null;
      this.blocked = source.tabId;
      this.restore(previous).catch(error => console.warn("Teams tab activity restore failed:", error.message));
    });
  }
  setTarget(tabId) {
    if (this.target !== tabId) this.blocked = null;
    this.target = tabId;
    const job = this.pending.then(async () => {
      if (this.active?.tabId !== this.target) await this.release();
      const target = this.target;
      if (target == null || this.active || this.blocked === target) return;
      const tab = await this.api.tabs.get(target);
      const url = new URL(tab.url);
      if (url.protocol !== "https:" || !(url.hostname === "teams.microsoft.com" || url.hostname === "teams.cloud.microsoft" || url.hostname.endsWith(".teams.microsoft.com"))) return;
      if (target !== this.target) return;
      const state = { tabId: target, autoDiscardable: tab.autoDiscardable !== false, attached: false };
      this.active = state;
      try {
        await this.api.tabs.update(target, { autoDiscardable: false });
        await this.api.debugger.attach({ tabId: target }, "1.3");
        state.attached = true;
        await this.api.debugger.sendCommand({ tabId: target }, "Emulation.setFocusEmulationEnabled", { enabled: true });
      } catch (error) {
        this.blocked = target;
        await this.release();
        throw error;
      }
    });
    this.pending = job.catch(() => {});
    return job;
  }
  async restore(state) {
    let tab;
    try { tab = await this.api.tabs.get(state.tabId); }
    catch { return; }
    if (tab.autoDiscardable !== state.autoDiscardable)
      await this.api.tabs.update(state.tabId, { autoDiscardable: state.autoDiscardable });
  }
  async release() {
    const state = this.active;
    this.active = null;
    if (!state) return;
    try {
      if (state.attached) {
        try { await this.api.debugger.sendCommand({ tabId: state.tabId }, "Emulation.setFocusEmulationEnabled", { enabled: false }); }
        finally { await this.api.debugger.detach({ tabId: state.tabId }); }
      }
    } finally { await this.restore(state); }
  }
};
