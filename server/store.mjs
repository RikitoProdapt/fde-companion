import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

export class Store {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, title TEXT, created INTEGER, summary TEXT DEFAULT '', summary_cursor INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS captions(id INTEGER PRIMARY KEY, session TEXT REFERENCES sessions(id) ON DELETE CASCADE, source_key TEXT, text TEXT, speaker TEXT, at INTEGER, updated INTEGER, UNIQUE(session,source_key));
      CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, session TEXT REFERENCES sessions(id) ON DELETE CASCADE, role TEXT, text TEXT, at INTEGER, context TEXT);
      CREATE TABLE IF NOT EXISTS frames(id TEXT PRIMARY KEY, session TEXT REFERENCES sessions(id) ON DELETE CASCADE, hash TEXT, image TEXT, ocr TEXT, at INTEGER, updated INTEGER);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    `);
    this.id = this.db
      .prepare("SELECT value FROM meta WHERE key=?")
      .get("active")?.value;
    if (
      !this.id ||
      !this.db.prepare("SELECT id FROM sessions WHERE id=?").get(this.id)
    )
      this.newSession();
  }
  newSession() {
    this.id = randomUUID();
    this.db
      .prepare("INSERT INTO sessions(id,title,created) VALUES(?,?,?)")
      .run(this.id, "FDE 研修", Date.now());
    this.db
      .prepare("INSERT OR REPLACE INTO meta VALUES(?,?)")
      .run("active", this.id);
    return this.id;
  }
  session() {
    return this.db.prepare("SELECT * FROM sessions WHERE id=?").get(this.id);
  }
  sessions() {
    return this.db
      .prepare(
        "SELECT id,title,created,substr(summary,1,160) AS preview FROM sessions ORDER BY created DESC LIMIT 100",
      )
      .all();
  }
  activate(id) {
    if (!this.db.prepare("SELECT id FROM sessions WHERE id=?").get(id))
      return false;
    this.id = id;
    this.db
      .prepare("INSERT OR REPLACE INTO meta VALUES(?,?)")
      .run("active", id);
    return true;
  }
  caption({ key, text, speaker = "", at = Date.now() }) {
    text = text.replace(/\s+/g, " ").trim().slice(0, 6000);
    if (!text || typeof key !== "string") return false;
    const row = this.db
      .prepare("SELECT * FROM captions WHERE session=? AND source_key=?")
      .get(this.id, key);
    if (row?.text === text && row?.speaker === speaker) return false;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO captions(session,source_key,text,speaker,at,updated) VALUES(?,?,?,?,?,?)
      ON CONFLICT(session,source_key) DO UPDATE SET text=excluded.text,speaker=excluded.speaker,updated=excluded.updated`,
      )
      .run(this.id, key.slice(0, 300), text, speaker.slice(0, 100), at, now);
    return true;
  }
  captions(limit = 80) {
    return this.db
      .prepare(
        "SELECT * FROM (SELECT * FROM captions WHERE session=? ORDER BY id DESC LIMIT ?) ORDER BY id",
      )
      .all(this.id, limit);
  }
  frame({ hash, image, ocr = "" }) {
    const previous = this.latestFrame();
    if (previous?.hash === hash) return previous;
    const row = {
      id: randomUUID(),
      session: this.id,
      hash,
      image,
      ocr,
      at: Date.now(),
      updated: Date.now(),
    };
    this.db
      .prepare("INSERT INTO frames VALUES(?,?,?,?,?,?,?)")
      .run(...Object.values(row));
    return row;
  }
  latestFrame() {
    return this.db
      .prepare(
        "SELECT * FROM frames WHERE session=? ORDER BY at DESC, rowid DESC LIMIT 1",
      )
      .get(this.id);
  }
  setOcr(id, text) {
    this.db
      .prepare("UPDATE frames SET ocr=?,updated=? WHERE id=? AND session=?")
      .run(text.slice(0, 16000), Date.now(), id, this.id);
  }
  frames(limit = 8) {
    return this.db
      .prepare(
        "SELECT id,ocr,at,updated FROM frames WHERE session=? ORDER BY at DESC LIMIT ?",
      )
      .all(this.id, limit);
  }
  message(role, text, context = null, id = randomUUID()) {
    const row = {
      id,
      session: this.id,
      role,
      text,
      at: Date.now(),
      context: context ? JSON.stringify(context) : null,
    };
    this.db
      .prepare("INSERT INTO messages VALUES(?,?,?,?,?,?)")
      .run(...Object.values(row));
    return row;
  }
  messages(limit = 100) {
    return this.db
      .prepare(
        "SELECT * FROM messages WHERE session=? ORDER BY at DESC, rowid DESC LIMIT ?",
      )
      .all(this.id, limit)
      .reverse();
  }
  updateMessage(id, text) {
    this.db
      .prepare("UPDATE messages SET text=? WHERE id=? AND session=?")
      .run(text, id, this.id);
  }
  setSummary(text, cursor) {
    this.db
      .prepare("UPDATE sessions SET summary=?,summary_cursor=? WHERE id=?")
      .run(text, cursor, this.id);
  }
  context(question = "") {
    const recent = this.captions(60);
    const words = question.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? [];
    const relevant = words.length
      ? this.db
          .prepare(
            "SELECT * FROM captions WHERE session=? ORDER BY id DESC LIMIT 4000",
          )
          .all(this.id)
          .map((r) => ({
            ...r,
            score: words.filter((w) => r.text.toLowerCase().includes(w)).length,
          }))
          .filter((r) => r.score && !recent.some((c) => c.id === r.id))
          .sort((a, b) => b.score - a.score)
          .slice(0, 10)
      : [];
    const format = (r) =>
      `[${new Date(r.at).toISOString()}] ${r.speaker ? r.speaker + ": " : ""}${r.text}`;
    const session = this.session();
    const frames = this.frames();
    return {
      summary: session.summary,
      recent: recent.map(format).join("\n").slice(-24000),
      related: relevant.map(format).join("\n").slice(0, 7000),
      slides: frames
        .reverse()
        .map(
          (f) =>
            `[${new Date(f.at).toISOString()}] ${f.ocr || "(OCR処理中・画像を参照)"}`,
        )
        .join("\n")
        .slice(-16000),
      conversation: this.messages(12)
        .filter((m) => m.role !== "system")
        .map((m) => `${m.role}: ${m.text}`)
        .join("\n")
        .slice(-12000),
      count: recent.length,
      frameAt: this.latestFrame()?.at ?? null,
    };
  }
  deleteCurrent() {
    const id = this.id;
    this.db.prepare("DELETE FROM sessions WHERE id=?").run(id);
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    this.newSession();
  }
  close() {
    this.db.close();
  }
}
