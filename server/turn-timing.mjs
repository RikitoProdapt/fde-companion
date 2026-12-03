import { performance } from "node:perf_hooks";

// Keep only timings, counters and protocol IDs. Never retain message bodies.
export class TurnTiming {
  constructor(model, effort, clock = () => performance.now()) {
    this.clock = clock;
    this.started = clock();
    this.record = { at: new Date().toISOString(), model, effort, marks: {}, deltaCount: 0, outputCharacters: 0, maxDeltaGapMs: 0, gapsOver1s: [], reportedRetries: [] };
    this.lastDelta = null;
  }
  elapsed() { return Math.round((this.clock() - this.started) * 10) / 10; }
  mark(name) { this.record.marks[name] = this.elapsed(); }
  notification(method, params) {
    if (method === "item/completed" && params.item?.type === "webSearch") this.record.webSearchCount = (this.record.webSearchCount || 0) + 1;
    if (params.item?.type === "contextCompaction") {
      if (method === "item/started") this.mark("compactionStarted");
      if (method === "item/completed") this.mark("compactionComplete");
    }
    if (method === "thread/compacted") this.mark("compactionComplete");
    if (method === "item/agentMessage/delta") {
      const at = this.elapsed();
      if (this.lastDelta !== null) {
        const gap = Math.round((at - this.lastDelta) * 10) / 10;
        this.record.maxDeltaGapMs = Math.max(this.record.maxDeltaGapMs, gap);
        if (gap >= 1000) this.record.gapsOver1s.push({ afterMs: this.lastDelta, gapMs: gap });
      } else this.record.marks.firstDelta = at;
      this.lastDelta = at;
      this.record.marks.lastDelta = at;
      this.record.deltaCount++;
      this.record.outputCharacters += params.delta.length;
    }
    if (method === "item/completed" && params.item?.type === "agentMessage") this.mark("messageComplete");
    if (method === "turn/completed") this.mark("turnComplete");
    if (method === "error" && params.willRetry) this.record.reportedRetries.push({ atMs: this.elapsed() });
    if (method === "thread/tokenUsage/updated") {
      const usage = params.tokenUsage?.last;
      if (usage) this.record.tokens = Object.fromEntries(["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens"].filter(key => Number.isFinite(usage[key])).map(key => [key, usage[key]]));
    }
  }
  finish(status) { return { ...this.record, status, durationMs: this.elapsed() }; }
}
