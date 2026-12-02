
export const SCREEN_DEDUP_METHOD = "model-batch-v2";

export function parseRepresentatives(result, count) {
  const representatives = JSON.parse(result).representatives;
  if (!Array.isArray(representatives) || representatives.length !== count || !representatives.every(index => Number.isInteger(index) && index >= 0 && index < count && representatives[index] === index)) throw new Error("invalid-output");
  return representatives;
}

export class ScreenDeduplicator {
  constructor(store, { ai, waitMs = 60000 } = {}) {
    this.store = store;
    this.ai = ai;
    this.waitMs = waitMs;
    this.pending = new Map();
    this.running = new Set();
    this.job = null;
    this.timer = null;
    this.abort = new AbortController();
  }
  enqueue(id) {
    if (this.abort.signal.aborted || this.running.has(id)) return;
    const db = this.store.db;
    const frame = db.prepare("SELECT session FROM frames WHERE id=? AND importance IS NOT NULL AND image IS NOT NULL").get(id);
    if (!frame || db.prepare("SELECT 1 FROM screen_decisions WHERE frame_id=? AND method=?").get(id, SCREEN_DEDUP_METHOD)) return;
    let group = this.pending.get(frame.session);
    if (!group) this.pending.set(frame.session, group = { ids: new Set(), since: Date.now() });
    group.ids.add(id);
    this.schedule();
  }
  schedule() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.job || this.abort.signal.aborted || !this.pending.size) return;
    const group = [...this.pending.values()].sort((a, b) => a.since - b.since)[0];
    const delay = group.ids.size >= 5 ? 0 : Math.max(0, group.since + this.waitMs - Date.now());
    this.timer = setTimeout(() => { void this.flush(); }, delay);
    this.timer.unref?.();
  }
  flush() {
    if (this.job) return this.job;
    if (this.abort.signal.aborted || !this.pending.size) return Promise.resolve();
    clearTimeout(this.timer);
    this.timer = null;
    const [session, group] = [...this.pending.entries()].sort((a, b) => a[1].since - b[1].since)[0];
    const ids = [...group.ids].slice(0, 5);
    for (const id of ids) this.running.add(id);
    for (const id of ids) group.ids.delete(id);
    if (!group.ids.size) this.pending.delete(session);
    this.job = this.runBatch(session, ids)
      .catch(() => console.warn("画面の重複判定を保存できませんでした。画像は送信対象に残します。"))
      .finally(() => { for (const id of ids) this.running.delete(id); this.job = null; this.schedule(); });
    return this.job;
  }
  async runBatch(session, ids) {
    const db = this.store.db;
    const get = db.prepare("SELECT * FROM frames WHERE id=? AND session=? AND importance IS NOT NULL AND image IS NOT NULL");
    const fresh = ids.map(id => get.get(id, session)).filter(Boolean);
    if (!fresh.length) return;
    const excluded = [...ids, ...(this.pending.get(session)?.ids || [])];
    const previous = db.prepare(`SELECT f.* FROM frames f LEFT JOIN screen_decisions d ON d.frame_id=f.id AND d.method=? WHERE f.session=? AND f.importance IS NOT NULL AND f.image IS NOT NULL AND COALESCE(d.duplicate,0)=0 AND f.id NOT IN (${excluded.map(() => "?").join(",")}) ORDER BY f.at DESC,f.rowid DESC LIMIT 5`).all(SCREEN_DEDUP_METHOD, session, ...excluded).reverse();
    const frames = [...previous, ...fresh];
    const started = performance.now();
    let representatives = frames.map((_, index) => index), usage = null, error = null;
    if (frames.length > 1) {
      try {
        const result = await this.ai.ask(
          frames.map((frame, index) => `Image ${index}; captured ${frame.at}`).join("\n"),
          {
            images: frames.map(frame => frame.image),
            signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(12000)]),
            outputSchema: {
              type: "object", additionalProperties: false, required: ["representatives"], properties: {
                representatives: { type: "array", minItems: frames.length, maxItems: frames.length, items: { type: "integer", minimum: 0, maximum: frames.length - 1 } },
              },
            },
            onTiming: record => { usage = { model: record.model, auth: this.ai.status?.auth, tokens: record.tokens }; },
          },
        );
        representatives = parseRepresentatives(result, frames.length);
      } catch (cause) {
        error = cause.name === "TimeoutError" ? "timeout" : cause.message?.match(/^HTTP \d+$/)?.[0] || "invalid-or-failed-response";
      }
    }
    if (this.abort.signal.aborted) return;
    const elapsed = Math.round(performance.now() - started), now = Date.now();
    const save = db.prepare("INSERT OR REPLACE INTO screen_decisions(frame_id,reference_id,duplicate,probability,elapsed_ms,usage,error,created,method) VALUES(?,?,?,NULL,?,NULL,?,?,?)");
    const move = db.prepare("UPDATE screen_decisions SET reference_id=? WHERE reference_id=? AND duplicate=1 AND method=?");
    db.exec("BEGIN");
    try {
      for (let index = 0; index < frames.length; index++) {
        if (error && index < previous.length) continue;
        const frame = frames[index], representative = frames[representatives[index]];
        save.run(frame.id, representative.id, Number(frame.id !== representative.id), elapsed, error, now, SCREEN_DEDUP_METHOD);
      }
      if (!error) for (let index = 0; index < frames.length; index++) {
        if (representatives[index] !== index) move.run(frames[representatives[index]].id, frames[index].id, SCREEN_DEDUP_METHOD);
      }
      if (frames.length > 1) db.prepare("INSERT INTO screen_dedup_batches(session,method,frame_ids,representatives,elapsed_ms,usage,error,created) VALUES(?,?,?,?,?,?,?,?)").run(session, SCREEN_DEDUP_METHOD, JSON.stringify(frames.map(f => f.id)), error ? null : JSON.stringify(representatives), elapsed, JSON.stringify(usage), error, now);
      db.exec("COMMIT");
    } catch (cause) {
      db.exec("ROLLBACK");
      throw cause;
    }
  }
  async close() {
    this.abort.abort();
    this.ai.close();
    clearTimeout(this.timer);
    this.pending.clear();
    await this.job;
  }
}
