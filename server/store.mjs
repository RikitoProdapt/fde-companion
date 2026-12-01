import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
export const wordCount = (text) =>
  (text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) || []).length;
export const lectureDate = (at = Date.now()) => new Date(at).toLocaleDateString("ja-JP", {
  timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
});

export class Store {
  constructor(path) {
    this.db = new DatabaseSync(path);
    const hasAnalysis = !!this.db
      .prepare("SELECT name FROM sqlite_master WHERE name='caption_analysis'")
      .get();
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, title TEXT, created INTEGER, summary TEXT DEFAULT '', summary_cursor INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS english_stock(id TEXT PRIMARY KEY,session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,text TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(session,text));
      CREATE TABLE IF NOT EXISTS captions(id INTEGER PRIMARY KEY, session TEXT REFERENCES sessions(id) ON DELETE CASCADE, source_key TEXT, text TEXT, speaker TEXT, at INTEGER, updated INTEGER, UNIQUE(session,source_key));
      CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, session TEXT REFERENCES sessions(id) ON DELETE CASCADE, role TEXT, text TEXT, at INTEGER, context TEXT);
      CREATE TABLE IF NOT EXISTS frames(id TEXT PRIMARY KEY, session TEXT REFERENCES sessions(id) ON DELETE CASCADE, hash TEXT, image TEXT, ocr TEXT, at INTEGER, updated INTEGER);
      CREATE INDEX IF NOT EXISTS frames_session_at ON frames(session,at DESC);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS caption_analysis(caption_id INTEGER PRIMARY KEY REFERENCES captions(id) ON DELETE CASCADE,source TEXT NOT NULL,words INTEGER NOT NULL,translation TEXT);
      CREATE TABLE IF NOT EXISTS caption_translations(caption_id INTEGER PRIMARY KEY REFERENCES captions(id) ON DELETE CASCADE,source TEXT NOT NULL,translation TEXT NOT NULL);
      INSERT OR IGNORE INTO caption_translations SELECT caption_id,source,translation FROM caption_analysis WHERE translation IS NOT NULL;
      CREATE TABLE IF NOT EXISTS thread_captions(chat TEXT,caption_id INTEGER REFERENCES captions(id) ON DELETE CASCADE,source TEXT,PRIMARY KEY(chat,caption_id));
      CREATE TABLE IF NOT EXISTS frame_deliveries(chat TEXT,frame_id TEXT REFERENCES frames(id) ON DELETE CASCADE,kind TEXT NOT NULL,PRIMARY KEY(chat,frame_id));
      CREATE TABLE IF NOT EXISTS screen_decisions(frame_id TEXT PRIMARY KEY REFERENCES frames(id) ON DELETE CASCADE,reference_id TEXT NOT NULL REFERENCES frames(id) ON DELETE CASCADE,duplicate INTEGER NOT NULL,probability REAL,elapsed_ms INTEGER NOT NULL,usage TEXT,error TEXT,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS screen_dedup_batches(id INTEGER PRIMARY KEY,session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,method TEXT NOT NULL,frame_ids TEXT NOT NULL,representatives TEXT,elapsed_ms INTEGER NOT NULL,usage TEXT,error TEXT,created INTEGER NOT NULL);
    `);
    const frameColumns = this.db.prepare("PRAGMA table_info(frames)").all();
    if (!this.db.prepare("PRAGMA table_info(screen_decisions)").all().some(column => column.name === "method")) this.db.exec("ALTER TABLE screen_decisions ADD COLUMN method TEXT");
    for (const column of ["scene", "importance"])
      if (!frameColumns.some(c => c.name === column)) this.db.exec(`ALTER TABLE frames ADD COLUMN ${column} TEXT`);
    if (!hasAnalysis) {
      const save = this.db.prepare(
        "INSERT OR IGNORE INTO caption_analysis VALUES(?,?,?,NULL)",
      );
      for (const row of this.db
        .prepare(
          "SELECT c.id,c.text FROM captions c JOIN sessions s ON s.id=c.session WHERE c.updated<=s.summary_cursor",
        )
        .all())
        save.run(row.id, row.text, wordCount(row.text));
    }
    this.id = this.db
      .prepare("SELECT value FROM meta WHERE key=?")
      .get("active")?.value;
    if (
      !this.id ||
      !this.db.prepare("SELECT id FROM sessions WHERE id=?").get(this.id)
    )
      this.newSession();
    const columns = this.db.prepare("PRAGMA table_info(messages)").all();
    if (!columns.some((c) => c.name === "chat"))
      this.db.exec("ALTER TABLE messages ADD COLUMN chat TEXT");
    this.chatId = this.meta("active_chat:" + this.id) || this.newChat();
    this.db
      .prepare("UPDATE messages SET chat=? WHERE session=? AND chat IS NULL")
      .run(this.chatId, this.id);
  }
  meta(key, value) {
    if (value !== undefined)
      this.db
        .prepare("INSERT OR REPLACE INTO meta VALUES(?,?)")
        .run(key, value);
    return this.db.prepare("SELECT value FROM meta WHERE key=?").get(key)
      ?.value;
  }
  newChat() {
    this.chatId = randomUUID();
    this.meta("active_chat:" + this.id, this.chatId);
    return this.chatId;
  }
  chats() {
    const rows = this.db
      .prepare(
        "SELECT m.chat AS id,MIN(m.at) AS created,MAX(m.at) AS updated,(SELECT text FROM messages f WHERE f.session=m.session AND f.chat=m.chat AND f.role='user' ORDER BY f.at,f.rowid LIMIT 1) AS title FROM messages m WHERE m.session=? AND m.chat IS NOT NULL GROUP BY m.chat ORDER BY updated DESC",
      )
      .all(this.id);
    if (!rows.some((row) => row.id === this.chatId))
      rows.unshift({
        id: this.chatId,
        created: null,
        updated: null,
        title: "新しいスレッド",
      });
    return rows.map((row) => ({
      ...row,
      title: (row.title || "新しいスレッド").replace(/\s+/g, " ").slice(0, 80),
    }));
  }
  activateChat(id) {
    if (!this.chats().some((row) => row.id === id)) return false;
    this.chatId = id;
    this.meta("active_chat:" + this.id, id);
    return true;
  }
  nativeThread(id = this.chatId, value) {
    return this.meta("thread:" + id, value);
  }
  lectureDelta(chat = this.chatId) {
    return this.db
      .prepare(
        "SELECT c.id,c.text,c.speaker,c.at FROM captions c LEFT JOIN thread_captions t ON t.chat=? AND t.caption_id=c.id WHERE c.session=? AND (t.source IS NULL OR t.source<>c.text) ORDER BY c.id",
      )
      .all(chat, this.id);
  }
  delivered(captions, chat = this.chatId) {
    const save = this.db.prepare(
      "INSERT OR REPLACE INTO thread_captions VALUES(?,?,?)",
    );
    for (const row of captions) save.run(chat, row.id, row.text);
  }
  newSession() {
    this.id = randomUUID();
    this.db
      .prepare("INSERT INTO sessions(id,title,created) VALUES(?,?,?)")
      .run(this.id, lectureDate() + " 講義", Date.now());
    this.db
      .prepare("INSERT OR REPLACE INTO meta VALUES(?,?)")
      .run("active", this.id);
    return this.id;
  }
  sessionForDay(at = Date.now()) {
    const start = Date.parse(lectureDate(at).replaceAll("/", "-") + "T00:00:00+05:30");
    return this.db.prepare("SELECT id FROM sessions WHERE created>=? AND created<? ORDER BY created DESC,rowid DESC LIMIT 1").get(start, start + 86400000);
  }
  session() {
    return this.db.prepare("SELECT * FROM sessions WHERE id=?").get(this.id);
  }
  saveEnglishStock(text) {
    const saved = this.db.prepare("INSERT OR IGNORE INTO english_stock VALUES(?,?,?,?)").run(randomUUID(), this.id, text, Date.now());
    const item = this.db.prepare("SELECT id,text,created FROM english_stock WHERE session=? AND text=?").get(this.id, text);
    return { item, created: !!saved.changes };
  }
  englishStock(session = null) {
    return this.db.prepare("SELECT e.*,s.title AS lectureTitle FROM english_stock e JOIN sessions s ON s.id=e.session WHERE (? IS NULL OR e.session=?) ORDER BY s.created,s.rowid,e.created,e.rowid").all(session, session);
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
    this.chatId = this.meta("active_chat:" + id) || this.newChat();
    this.db
      .prepare("INSERT OR REPLACE INTO meta VALUES(?,?)")
      .run("active", id);
    return true;
  }
  adoptNativeCaptions(tabId, items) {
    const marker = "native-captions:" + this.id + ":" + tabId;
    if (this.meta(marker)) return;
    const incoming = items.filter((item) => typeof item.key === "string" && /^teams:[0-9a-f-]{36}$/i.test(item.key) && typeof item.text === "string");
    if (!incoming.length) return;
    const previous = this.db.prepare("SELECT id,text,source_key FROM captions WHERE session=? AND source_key LIKE ? ORDER BY id DESC LIMIT 500").all(this.id, tabId + ":%").reverse();
    const matches = [];
    let end = previous.length;
    for (let i = incoming.length - 1; i >= 0; i--) {
      const text = incoming[i].text.replace(/\s+/g, " ").trim().slice(0, 6000);
      for (let j = end - 1; j >= 0; j--) {
        if (previous[j].text === text && !previous[j].source_key.startsWith(tabId + ":teams:")) {
          matches.unshift({ row: previous[j], key: tabId + ":" + incoming[i].key, oldIndex: j, newIndex: i });
          end = j;
          break;
        }
      }
    }
    // Adopt an ordered replay, not a single repeated word such as "Yes".
    if (matches.some((match, i) => i > 0 && match.oldIndex === matches[i - 1].oldIndex + 1 && match.newIndex === matches[i - 1].newIndex + 1)) {
      const save = this.db.prepare("UPDATE captions SET source_key=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM captions WHERE session=? AND source_key=?)");
      for (const match of matches) save.run(match.key, match.row.id, this.id, match.key);
    }
    this.meta(marker, "1");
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
  pendingSummary() {
    const rows = this.db
      .prepare(
        "SELECT c.*,a.source AS processed,a.words AS processed_words FROM captions c LEFT JOIN caption_analysis a ON a.caption_id=c.id WHERE c.session=? ORDER BY c.id",
      )
      .all(this.id);
    const captions = rows
      .filter((r) => r.text !== r.processed)
      .map((r) => ({
        ...r,
        addedWords: Math.max(0, wordCount(r.text) - (r.processed_words || 0)),
      }));
    return { captions, words: captions.reduce((n, r) => n + r.addedWords, 0) };
  }
  translatedCaptions(limit = 150) {
    return this.db
      .prepare(
        "SELECT c.id,c.text,c.speaker,c.at,CASE WHEN a.source=c.text THEN a.translation ELSE NULL END AS translation FROM captions c LEFT JOIN caption_translations a ON a.caption_id=c.id WHERE c.session=? ORDER BY c.id DESC LIMIT ?",
      )
      .all(this.id, limit)
      .reverse();
  }
  frame({ hash, image, scene = null }) {
    const previous = this.latestFrame();
    if (previous?.hash === hash) return previous;
    const row = {
      id: randomUUID(),
      session: this.id,
      hash,
      image,
      ocr: "", // Retain the legacy database column for existing recordings.
      at: Date.now(),
      updated: Date.now(),
      scene,
      importance: null,
    };
    this.db
      .prepare("INSERT INTO frames(id,session,hash,image,ocr,at,updated,scene,importance) VALUES(?,?,?,?,?,?,?,?,?)")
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
  frames(limit = 8) {
    return this.db
      .prepare(
        "SELECT id,at,updated FROM frames WHERE session=? ORDER BY at DESC LIMIT ?",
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
      .prepare(
        "INSERT INTO messages(id,session,role,text,at,context,chat) VALUES(?,?,?,?,?,?,?)",
      )
      .run(...Object.values(row), this.chatId);
    return row;
  }
  messages(limit = 100) {
    return this.db
      .prepare(
        "SELECT * FROM messages WHERE session=? AND chat=? ORDER BY at DESC, rowid DESC LIMIT ?",
      )
      .all(this.id, this.chatId, limit)
      .reverse();
  }
  updateMessage(id, text) {
    this.db
      .prepare("UPDATE messages SET text=? WHERE id=? AND session=?")
      .run(text, id, this.id);
  }
  updateMessageContext(id, context) {
    const value = JSON.stringify(context);
    this.db.prepare("UPDATE messages SET context=? WHERE id=?").run(value, id);
    return value;
  }
  saveTranslations(captions, translations) {
    const save = this.db.prepare("INSERT OR REPLACE INTO caption_translations VALUES(?,?,?)");
    for (const row of captions) {
      const translated = translations.find((t) => t.id === row.id);
      if (translated) save.run(row.id, row.text, translated.translation);
    }
  }
  setSummary(text, cursor, captions = []) {
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("UPDATE sessions SET summary=?,summary_cursor=? WHERE id=?")
        .run(text, cursor, this.id);
      const save = this.db.prepare(
        "INSERT OR REPLACE INTO caption_analysis VALUES(?,?,?,?)",
      );
      for (const row of captions)
        save.run(
          row.id,
          row.text,
          wordCount(row.text),
          null,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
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
            `[${new Date(f.at).toISOString()}] 共有画面の画像`,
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
