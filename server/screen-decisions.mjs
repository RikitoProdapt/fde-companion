import { SCREEN_DUPLICATE_INSTRUCTION } from "./prompts.mjs";

export class ScreenDecisions {
  constructor(store, { key = process.env.OPENAI_API_KEY, fetcher = fetch } = {}) {
    this.store = store;
    this.key = key;
    this.fetcher = fetcher;
    this.pending = new Set();
    this.queue = Promise.resolve();
    this.abort = new AbortController();
  }
  enqueue(id) {
    if (!this.key || this.abort.signal.aborted || this.pending.has(id) || this.store.db.prepare("SELECT 1 FROM screen_decisions WHERE frame_id=?").get(id)) return;
    this.pending.add(id);
    this.queue = this.queue.then(async () => {
      if (this.abort.signal.aborted) return;
      const db = this.store.db;
      const frame = db.prepare("SELECT rowid,* FROM frames WHERE id=? AND importance IS NOT NULL AND image IS NOT NULL").get(id);
      if (!frame) return;
      const previous = db.prepare("SELECT f.* FROM frames f LEFT JOIN screen_decisions d ON d.frame_id=f.id WHERE f.session=? AND f.rowid<? AND f.importance IS NOT NULL AND f.image IS NOT NULL AND COALESCE(d.duplicate,0)=0 ORDER BY f.rowid DESC LIMIT 1").get(frame.session, frame.rowid);
      if (!previous) return;
      const started = performance.now();
      let probability = null, usage = null, error = null;
      try {
        const response = await this.fetcher("https://api.openai.com/v1/decisions", {
          method: "POST",
          headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "gpt-6-luna",
            input: [{ role: "user", content: [
              { type: "input_text", text: "Image A: retained lecture screen." },
              { type: "input_image", image_url: previous.image },
              { type: "input_text", text: "Image B: new lecture screen." },
              { type: "input_image", image_url: frame.image },
            ] }],
            questions: [{ type: "predicate", name: "duplicate", instructions: SCREEN_DUPLICATE_INSTRUCTION }],
          }),
          signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(10000)]),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const result = await response.json();
        const answer = result.answers?.find(a => a.name === "duplicate" && a.type === "predicate");
        if (typeof answer?.probability !== "number" || !Number.isFinite(answer.probability) || answer.probability < 0 || answer.probability > 1) throw new Error("invalid-answer");
        probability = answer.probability;
        usage = JSON.stringify(result.usage ?? null);
      } catch (cause) {
        error = cause.name === "TimeoutError" ? "timeout" : cause.message?.match(/^HTTP \d+$/)?.[0] || "request-failed";
      }
      if (this.abort.signal.aborted) return;
      db.prepare("INSERT OR IGNORE INTO screen_decisions VALUES(?,?,?,?,?,?,?,?)").run(frame.id, previous.id, Number(probability !== null && probability >= 0.99), probability, Math.round(performance.now() - started), usage, error, Date.now());
    }).catch(() => console.warn("画面の重複判定を保存できませんでした。画像は送信対象に残します。")).finally(() => this.pending.delete(id));
  }
  async close() {
    this.abort.abort();
    await this.queue;
  }
}
