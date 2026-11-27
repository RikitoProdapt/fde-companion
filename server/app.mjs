import express from "express";
import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { randomBytes, randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { Store, lectureDate } from "./store.mjs";
import { Codex } from "./codex.mjs";
import { Speech } from "./speech.mjs";
import { SUMMARY_INSTRUCTION, TRANSLATION_INSTRUCTIONS, SLIDE_TRANSLATION_INSTRUCTION } from "./prompts.mjs";
import { screenChanged, selectScreens, recordScreens } from "./screen-context.mjs";
import { SLIDE_TRANSLATION_SCHEMA, parseSlideTranslation } from "./slide-translation.mjs";
import { exportEnglishStock } from "./english-stock.mjs";

const HELP =
  "Teamsで文字起こしを表示し、上の「開始」を押してください。講義の文脈を自動で整理します。質問は日本語・英語のどちらでもどうぞ。";
const ANALYSIS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary"],
  properties: {
    summary: {
      type: "string",
      description: "現在の項目の冒頭から現時点までを整理したMarkdown。独立した新項目へ移ったらその項目の説明に切り替える。",
    },
  },
};
const translationSchema = caption => ({
  type: "object", additionalProperties: false, required: ["translations"],
  properties: { translations: {
      type: "array",
      minItems: 1,
      maxItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "translation"],
        properties: {
          id: { type: "integer", enum: [caption.id] },
          translation: { type: "string", maxLength: Math.max(256, caption.text.length * 3) },
        },
      },
    },
  },
});
export async function createApp({
  root,
  dataDir = join(root, "data"),
  ai,
  translator,
  speech,
  port = 4318,
  dev = false,
  resume = {},
  summaryEnabled = false,
} = {}) {
  mkdirSync(dataDir, { recursive: true });
  const tokenFile = join(dataDir, "local-token");
  const token = existsSync(tokenFile)
    ? readFileSync(tokenFile, "utf8").trim()
    : randomBytes(32).toString("hex");
  if (!existsSync(tokenFile)) writeFileSync(tokenFile, token, { mode: 0o600 });
  const store = new Store(join(dataDir, "lecture.sqlite"));
  const instanceId = randomUUID();
  const indexPath = join(root, "dist/index.html");
  const buildId = existsSync(indexPath) ? readFileSync(indexPath, "utf8").match(/<script[^>]+src="([^"]+)"/)?.[1] || "development" : "development";
  speech ??= new Speech(root);
  let inputSource = resume.inputSource === "microphone" ? "microphone" : "teams", microphoneSession = null;
  let switchingLecture = false;
  ai ??= new Codex({ cwd: join(dataDir, "ai-workspace"), reuseThread: true, autoCompactTokenLimit: 400000 });
  translator ??= new Codex({ cwd: join(dataDir, "translation-workspace"), model: "gpt-6-luna", effort: "low", instructions: TRANSLATION_INSTRUCTIONS, reuseThread: true, autoCompactTokenLimit: 96000 });
  const app = express();
  const http = createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 7000000 });
  const clients = new Set();
  const extensions = new Set();
  let closing = false,
    capture = resume.capture === true,
    screen = false,
    screenHealth = null,
    busy = null,
    automaticSummary = false,
    queue = Promise.resolve(),
    generation = 0,
    chatGeneration = 0,
    currentAbort = null,
    pendingQuestions = 0;
  let lastAuto = 0,
    autoErrorUntil = 0,
    autoError = null,
    lastCaptionAt = null,
    teams = [],
    selectedTab = Number.isInteger(resume.selectedTab)
      ? resume.selectedTab
      : null;
  let captionSource = null,
    readerHealth = null;
  const readerFrames = new Map();
  const translationPending = new Map();
  const translating = new Map();
  const screenWaiters = new Map();
  let translationJob = null, translationError = null;
  const existingCaption = store.captions(1)[0];
  if (existingCaption) {
    lastCaptionAt = existingCaption.at;
    captionSource = "dom";
  }
  const sameOrigin = (req) =>
    !req.headers.origin ||
    ["http://127.0.0.1:" + port, "http://localhost:" + port].includes(
      req.headers.origin,
    );
  const authorized = (value) =>
    typeof value === "string" &&
    value.length === token.length &&
    timingSafeEqual(Buffer.from(value), Buffer.from(token));
  const notify = (type, value) => {
    for (const res of clients)
      res.write(`data: ${JSON.stringify({ type, ...value })}\n\n`);
  };
  function latestSharedFrame() {
    const id = store.meta("shared-frame:" + store.id);
    return id ? store.db.prepare("SELECT * FROM frames WHERE id=? AND session=?").get(id, store.id) : null;
  }
  function markScene(value) {
    if (!value || typeof value.id !== "string" || value.id.length > 128 || !Number.isFinite(value.shownMs) || value.shownMs < 10000) return;
    const reason = value.shownMs >= 30000 ? "long-display" : value.changes >= 3 ? "accumulated-changes" : null;
    if (!reason) return;
    const frame = store.db.prepare("SELECT id FROM frames WHERE session=? AND scene=? AND image IS NOT NULL ORDER BY at DESC,rowid DESC LIMIT 1").get(store.id, value.id);
    if (frame) {
      store.db.prepare("UPDATE frames SET importance=? WHERE id=?").run(JSON.stringify({ reason, shownMs: Math.round(value.shownMs), changes: Math.max(0, Math.min(100000, Number(value.changes) || 0)) }), frame.id);
    }
  }
  function saveSharedFrame(image, scene = null, completedScene = null, keyframe = null, force = false) {
    if (typeof image !== "string" || image.length > 6500000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(image)) return;
    const hash = createHash("sha256").update(image).digest("hex");
    markScene(completedScene);
    const previous = latestSharedFrame();
    const duplicate = previous?.hash === hash || (!force && previous?.image && !screenChanged(previous.image, image));
    const frame = duplicate ? previous : store.frame({ hash, image, scene: typeof scene === "string" && scene.length <= 128 ? scene : null });
    if (keyframe?.reason === "stable-content" && Number.isFinite(keyframe.stableMs) && keyframe.stableMs >= 5000) {
      store.db.prepare("UPDATE frames SET importance=? WHERE id=? AND importance IS NULL").run(JSON.stringify({ reason: "stable-content", stableMs: Math.round(keyframe.stableMs) }), frame.id);
    }
    store.meta("shared-frame:" + store.id, frame.id);
    screen = true;
    store.db.prepare("UPDATE frames SET image=NULL WHERE session=? AND image IS NOT NULL AND importance IS NULL AND id NOT IN (SELECT frame_id FROM frame_deliveries WHERE kind='sent') AND id NOT IN (SELECT value FROM meta WHERE key LIKE 'frame:%') AND id NOT IN (SELECT json_extract(context,'$.screen.frameId') FROM messages WHERE session=? AND json_valid(context) AND json_extract(context,'$.screen.frameId') IS NOT NULL) AND id NOT IN (SELECT id FROM frames WHERE session=? ORDER BY at DESC LIMIT 12)").run(store.id, store.id, store.id);
    update();
    return frame;
  }
  const state = () => ({
    capture,
    inputSource,
    screen,
    screenHealth,
    busy,
    ai: ai.status,
    translator: translator.status,
    translationError,
    extension: extensions.size > 0,
    teams,
    selectedTab,
    lastCaptionAt,
    captionSource,
    readerHealth,
    readerFrames: [...readerFrames.values()],
    captionCount: store.db
      .prepare("SELECT COUNT(*) AS n FROM captions WHERE session=?")
      .get(store.id).n,
    summary: store.session().summary,
    captions: store.translatedCaptions(),
    chatId: store.chatId,
    pendingWords: store.pendingSummary().words,
    summaryAt: lastAuto || store.session().summary_cursor || null,
    autoError,
    frame: (() => {
      const f = latestSharedFrame();
      return f ? { id: f.id, at: f.at } : null;
    })(),
    sessionId: store.id,
    lectureTitle: store.session().title,
  });
  const update = () => {
    if (!closing) notify("state", { state: state() });
  };
  const broadcast = () => {
    for (const ws of extensions)
      if (ws.readyState === WebSocket.OPEN)
        ws.send(
          JSON.stringify({ type: "config", enabled: capture && inputSource === "teams", screenEnabled: capture, selectedTab }),
        );
  };
  function captureCurrentScreen(signal) {
    if (!capture || selectedTab == null || !extensions.size) return Promise.reject(new Error("開始して、画面を取得するTeamsタブを選択してください。"));
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const finish = (error, frame) => {
        clearTimeout(timer); signal?.removeEventListener("abort", abort); screenWaiters.delete(requestId);
        if (error) reject(error); else resolve(frame);
      };
      const abort = () => finish(new Error("回答を停止しました。"));
      const timer = setTimeout(() => finish(new Error("共有画面の取得がタイムアウトしました。拡張機能の更新・接続を確認してください。")), 8000);
      screenWaiters.set(requestId, { tabId: selectedTab, finish });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      for (const ws of extensions) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "capture-frame", tabId: selectedTab, requestId }));
    });
  }
  function enqueue(task) {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }
  function queueTranslation(row) {
    if (translationPending.get(row.id)?.text === row.text || translating.get(row.id) === row.text ||
        store.db.prepare("SELECT 1 FROM caption_translations WHERE caption_id=? AND source=?").get(row.id, row.text)) return;
    translationPending.set(row.id, { ...row, queuedAt: performance.now() });
  }
  function restoreTranslations() {
    const drafts = new Set(store.db.prepare("SELECT max(id) AS id FROM captions WHERE session=? AND source_key GLOB '[0-9]*:*' GROUP BY substr(source_key,1,instr(source_key,':')-1)").all(store.id).map(row => row.id));
    const rows = store.db.prepare("SELECT c.id,c.text,c.updated FROM captions c LEFT JOIN caption_translations t ON t.caption_id=c.id WHERE c.session=? AND (t.source IS NULL OR t.source<>c.text) ORDER BY c.id").all(store.id);
    for (const row of rows) if (!drafts.has(row.id) || Date.now() - row.updated >= 4000) queueTranslation(row);
    translatePending();
  }
  function translatePending() {
    if (translationJob || closing || !translationPending.size) return;
    translationJob = (async () => {
      while (!closing && translationPending.size) {
        const started = performance.now();
        const pending = [...translationPending.values()].sort((a, b) => b.id - a.id).slice(0, 1);
        for (const row of pending) translating.set(row.id, row.text);
        const captions = pending.map(({ id, text }) => ({ id, text }));
        const queueWaitMs = Math.round(started - Math.min(...pending.map(row => row.queuedAt)));
        let timing = null, receivedAt = null, published = false;
        const epoch = generation;
        const lectureId = store.id;
        const threadKey = "translation-thread:" + lectureId;
        const deliveryKey = "translation:" + lectureId;
        if (translationError) { translationError = null; update(); }
        const threadId = store.meta(threadKey);
        const draftIds = new Set(store.db.prepare("SELECT max(id) AS id FROM captions WHERE session=? AND source_key GLOB '[0-9]*:*' GROUP BY substr(source_key,1,instr(source_key,':')-1)").all(lectureId).map(row => row.id));
        const delta = store.lectureDelta(deliveryKey).filter(c => !draftIds.has(c.id));
        const targets = new Set(captions.map(c => c.id));
        // A new translation thread receives the lecture so far; resumed threads get corrections and additions.
        const context = (threadId ? delta : store.captions(100000)).filter(c => !targets.has(c.id) && !draftIds.has(c.id))
          .map(({ id, text }) => ({ id, text }));
        for (const row of pending) translationPending.delete(row.id);
        try {
          const result = await translator.ask(
            `講義原文の更新です。contextは文脈の更新、captionsは今回の翻訳対象です。captionsの全idだけをtranslationsに含めてください。\n${JSON.stringify({ context, captions })}`,
            { outputSchema: translationSchema(captions[0]), threadId, onThread: id => store.meta(threadKey, id), onTiming: record => { timing = record; } },
          );
          receivedAt = performance.now();
          if (closing) return;
          const data = JSON.parse(result);
          if (!Array.isArray(data.translations) || data.translations.length !== captions.length ||
            new Set(data.translations.map((t) => t.id)).size !== captions.length ||
            !captions.every((c) => data.translations.some((t) => t.id === c.id && typeof t.translation === "string" && t.translation.trim())))
            throw new Error("翻訳の応答形式を確認できませんでした。");
          store.saveTranslations(captions, data.translations);
          store.delivered(delta, deliveryKey);
          if (epoch === generation) { translationError = null; published = true; }
        } catch (error) {
          if (closing) return;
          if (epoch === generation) {
            translationError = error.code === "TURN_TIMEOUT" ? "翻訳が3分以内に完了しなかったため中断しました。" : `翻訳: ${error.message}`;
            for (const row of pending) if (!translationPending.has(row.id)) translationPending.set(row.id, row);
          }
          break;
        } finally {
          for (const row of pending) if (translating.get(row.id) === row.text) translating.delete(row.id);
          update();
          const finished = performance.now();
          const record = { ...(timing || { at: new Date().toISOString() }), captionCount: captions.length, contextCount: context.length, queueWaitMs, serverTotalMs: Math.round(finished - started), parseSavePublishMs: receivedAt === null ? null : Math.round(finished - receivedAt), published };
          try { await appendFile(join(dataDir, "translation-timing.jsonl"), JSON.stringify(record) + "\n", "utf8"); }
          catch { console.warn("翻訳の時間計測ログを書き込めませんでした。"); }
        }
      }
    })().finally(() => { translationJob = null; });
  }
  async function lectureTurn(
    request,
    { chatId = store.chatId, signal, onDelta, outputSchema, userId, currentFrame, questionTiming } = {},
  ) {
    const started = performance.now();
    const nativeThread = store.nativeThread(chatId);
    const captions = nativeThread ? store.lectureDelta(chatId) : store.captions(100000);
    const frame = currentFrame || (screen ? latestSharedFrame() : null);
    const plan = await selectScreens(store, chatId, frame, !!currentFrame);
    const screenSelectionMs = Math.round(performance.now() - started);
    if (signal?.aborted) throw new Error("回答を停止しました。");
    const history = nativeThread ? [] : store.messages(1000).filter(m => m.id !== userId && m.role !== "system" && m.text);
    const lecture = {};
    if (captions.length) lecture.captions = captions.map(({ id, text, at }) => ({ id, text, at }));
    if (plan.selected.length) lecture.images = plan.selected.map(({ role, at }) => ({ role, at }));
    const payload = { request };
    if (Object.keys(lecture).length) payload.lecture = lecture;
    if (history.length) payload.previousConversation = history.map(({ role, text }) => ({ role, text }));
    const markDelivered = () => {
      store.delivered(captions, chatId);
      recordScreens(store, chatId, plan);
      if (frame) store.meta("frame:" + chatId, frame.id);
    };
    const result = await ai.ask(JSON.stringify(payload), {
      threadId: nativeThread,
      onThread: id => store.nativeThread(chatId, id),
      onInput: () => { if (nativeThread) markDelivered(); },
      image: plan.selected[0]?.image,
      images: plan.selected.slice(1).map(f => f.image),
      signal,
      onDelta,
      outputSchema,
      onTiming: record => {
        const timing = { ...record, screenSelectionMs, imageCount: plan.selected.length, captionCount: captions.length, selection: plan.metrics };
        if (questionTiming) questionTiming.model = timing;
        else appendFile(join(dataDir, "question-timing.jsonl"), JSON.stringify(timing) + "\n", "utf8").catch(() => console.warn("質問の時間計測ログを書き込めませんでした。"));
      },
    });
    if (signal?.aborted) throw new Error("回答を停止しました。");
    markDelivered();
    return result;
  }
  async function understand({ force = false } = {}) {
    if (!summaryEnabled) return;
    if (
      (!capture && !force) ||
      busy ||
      pendingQuestions ||
      (!force && Date.now() < autoErrorUntil)
    )
      return;
    const watermark = Date.now();
    const unprocessed = store.pendingSummary();
    if (!force && unprocessed.words < 300) return;
    const pending = unprocessed.captions;
    const epoch = generation;
    busy = "summary";
    automaticSummary = !force;
    const abort = new AbortController();
    currentAbort = abort;
    update();
    try {
      const result = await lectureTurn(
        {
          type: "summary",
          question: "現在の項目を、その説明の最初から現時点まで整理して教えて。",
          instruction: SUMMARY_INSTRUCTION,
          previousSummary: store.session().summary || null,
        },
        { signal: abort.signal, outputSchema: ANALYSIS_SCHEMA },
      );
      if (epoch !== generation || abort.signal.aborted) return;
      const data = JSON.parse(result);
      if (
        typeof data.summary !== "string" || !data.summary.trim()
      )
        throw new Error("要約の応答形式を確認できませんでした。");
      store.setSummary(data.summary, watermark - 1, pending);
      lastAuto = Date.now();
      autoError = null;
    } catch (e) {
      if (!abort.signal.aborted && epoch === generation) {
        autoError = e.message;
        autoErrorUntil = Date.now() + 120000;
      }
    } finally {
      if (currentAbort === abort) {
        automaticSummary = false;
        busy = null;
        currentAbort = null;
        update();
      }
    }
  }
  const timer = summaryEnabled ? setInterval(() => enqueue(understand), 5000) : null;
  let tailAttempt = null;
  const tailTimer = setInterval(() => {
    if (closing || inputSource !== "teams" || selectedTab == null) return;
    const tail = store.db.prepare("SELECT id,text,updated FROM captions WHERE session=? AND source_key LIKE ? ORDER BY id DESC LIMIT 1").get(store.id, `${selectedTab}:%`);
    if (!tail || Date.now() - tail.updated < 4000 || (tailAttempt?.id === tail.id && tailAttempt.text === tail.text)) return;
    tailAttempt = { id: tail.id, text: tail.text };
    queueTranslation(tail);
    translatePending();
  }, 1000);
  tailTimer.unref();
  const heartbeat = setInterval(() => {
    for (const res of clients) res.write(": heartbeat\n\n");
    for (const ws of extensions)
      if (ws.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}');
  }, 20000);
  timer?.unref();
  heartbeat.unref();
  ai.on?.("status", update);
  translator.on?.("status", update);

  app.disable("x-powered-by");
  app.use((req, res, next) => {
    const host = req.headers.host;
    if (!["127.0.0.1:" + port, "localhost:" + port].includes(host))
      return res.status(403).json({ error: "Local requests only." });
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    if (req.path.startsWith("/api/")) {
      res.setHeader("Cache-Control", "no-store");
      if (!sameOrigin(req) || req.headers["sec-fetch-site"] === "cross-site")
        return res.status(403).json({ error: "Origin rejected." });
      if (
        req.path !== "/api/bootstrap" &&
        !authorized(req.headers["x-local-token"] || req.query.token)
      )
        return res
          .status(401)
          .json({ error: "Local authentication required." });
    }
    next();
  });
  app.use(express.json({ limit: "7mb" }));
  app.use("/api", (req, res, next) => {
    if (switchingLecture && req.method === "POST") return res.status(409).json({ error: "講義を切り替えています。" });
    next();
  });
  app.get("/api/lectures", (_req, res) => res.json({ lectures: store.sessions() }));
  app.post("/api/english-stock", (req, res) => {
    const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
    if (!text || text.length > 4000) return res.status(400).json({ error: "保存する文章は1〜4000文字で選択してください。" });
    if (req.body.lectureId !== store.id) return res.status(409).json({ error: "講義が切り替わりました。文章を選択し直してください。" });
    const result = store.saveEnglishStock(text);
    res.status(result.created ? 201 : 200).json(result);
  });
  app.get("/api/english-stock", (req, res) => {
    const scope = req.query.scope || "lecture";
    if (!["lecture", "all"].includes(scope)) return res.status(400).json({ error: "表示範囲を確認してください。" });
    const id = scope === "lecture" ? req.query.lectureId || store.id : null;
    if (id !== null && typeof id !== "string") return res.status(400).json({ error: "講義を確認してください。" });
    res.json({ items: store.englishStock(id).reverse() });
  });
  app.delete("/api/english-stock/:id", (req, res) => {
    if (typeof req.body.lectureId !== "string") return res.status(400).json({ error: "講義を確認してください。" });
    const deleted = store.db.prepare("DELETE FROM english_stock WHERE id=? AND session=?").run(req.params.id, req.body.lectureId);
    if (!deleted.changes) return res.status(404).json({ error: "このストックは既に削除されています。" });
    res.json({ ok: true });
  });
  app.get("/api/english-stock/export", (req, res) => {
    const scope = req.query.scope || "lecture";
    if (!["lecture", "all"].includes(scope)) return res.status(400).json({ error: "書き出し範囲を確認してください。" });
    const id = scope === "lecture" ? req.query.lectureId || store.id : null;
    const lecture = id ? store.db.prepare("SELECT title FROM sessions WHERE id=?").get(typeof id === "string" ? id : "") : null;
    if (id && !lecture) return res.status(404).json({ error: "講義が見つかりません。" });
    const name = (lecture?.title || "all").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
    res.json({ filename: `english-stock-${name}.md`, markdown: exportEnglishStock(store.englishStock(id)) });
  });
  app.get("/api/lectures/:id/slides", (req, res) => {
    const slides = store.db.prepare("SELECT f.id,f.at FROM frames f WHERE f.session=? AND f.image IS NOT NULL AND EXISTS(SELECT 1 FROM frame_deliveries d WHERE d.frame_id=f.id AND d.kind='sent') ORDER BY f.at DESC,f.rowid DESC").all(req.params.id);
    res.json({ slides });
  });
  app.get("/api/lectures/:id/slides/:frameId", (req, res) => {
    const frame = store.db.prepare("SELECT f.image,f.at FROM frames f WHERE f.session=? AND f.id=? AND f.image IS NOT NULL AND EXISTS(SELECT 1 FROM frame_deliveries d WHERE d.frame_id=f.id AND d.kind='sent')").get(req.params.id, req.params.frameId);
    if (!frame) return res.status(404).json({ error: "送信済みの画像がありません。" });
    res.json(frame);
  });
  app.get("/api/messages/:id/screen", (req, res) => {
    const message = store.db.prepare("SELECT session,context FROM messages WHERE id=?").get(req.params.id);
    let frameId;
    try { frameId = JSON.parse(message?.context || "null")?.screen?.frameId; } catch { /* Legacy messages may have no attachment metadata. */ }
    const frame = typeof frameId === "string" ? store.db.prepare("SELECT image,at FROM frames WHERE id=? AND session=? AND image IS NOT NULL").get(frameId, message.session) : null;
    if (!frame) return res.status(404).json({ error: "この質問の画像はありません。" });
    res.json(frame);
  });
  app.post("/api/lectures/rename", (req, res) => {
    const { id, title } = req.body;
    const name = typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
    if (typeof id !== "string" || !name || name.length > 120) return res.status(400).json({ error: "講義名は1〜120文字で入力してください。" });
    const result = store.db.prepare("UPDATE sessions SET title=? WHERE id=?").run(name, id);
    if (!result.changes) return res.status(404).json({ error: "講義が見つかりません。" });
    update();
    res.json({ state: state(), lectures: store.sessions() });
  });
  async function switchLecture(req, res, create, daily = false) {
    const id = daily ? store.sessionForDay()?.id : req.body.id;
    if (!create && !store.sessions().some(row => row.id === id)) return res.status(404).json({ error: "講義が見つかりません。" });
    switchingLecture = true;
    capture = false;
    microphoneSession = null;
    screen = false;
    screenHealth = null;
    stopCurrentAnswer();
    currentAbort?.abort();
    generation++;
    chatGeneration++;
    translationPending.clear();
    broadcast();
    update();
    try {
      await enqueue(() => {
        if (create) store.newSession();
        store.activate(create ? store.id : id);
        lastAuto = 0;
        autoError = null;
        autoErrorUntil = 0;
        translationError = null;
        readerHealth = null;
        readerFrames.clear();
        const last = store.captions(1)[0];
        lastCaptionAt = last?.at || null;
        captionSource = last ? (last.source_key.startsWith("mic:") ? "microphone" : "dom") : null;
        notify("reset", { messages: store.messages() });
        update();
      });
      res.json({ state: state(), messages: store.messages() });
    } finally { switchingLecture = false; }
  }
  app.post("/api/lectures/new", (req, res) => switchLecture(req, res, true));
  app.post("/api/lectures/select", (req, res) => switchLecture(req, res, false));
  app.post("/api/lectures/today", (req, res) => {
    if (lectureDate(store.session().created) !== lectureDate())
      return switchLecture(req, res, !store.sessionForDay(), true);
    res.json({ state: state(), messages: store.messages() });
  });
  app.get("/api/bootstrap", (_req, res) =>
    res.json({
      token,
      instanceId,
      buildId,
      state: state(),
      messages: store.messages(),
      help: HELP,
      extensionPath: join(root, "extension"),
    }),
  );
  app.get("/api/events", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "state", state: state() })}\n\n`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
  });
  app.post("/api/capture", (req, res) => {
    if (typeof req.body.enabled !== "boolean")
      return res.status(400).json({ error: "enabled must be boolean" });
    capture = req.body.enabled;
    if (!capture) microphoneSession = null;
    if (!capture) { screen = false; screenHealth = null; }
    if (!capture && busy === "summary") currentAbort?.abort();
    broadcast();
    update();
    res.json({ state: state() });
  });
  app.post("/api/input", (req, res) => {
    if (!["teams", "microphone"].includes(req.body.source)) return res.status(400).json({ error: "入力元が不正です。" });
    if (capture) return res.status(409).json({ error: "停止してから入力元を変更してください。" });
    inputSource = req.body.source;
    microphoneSession = null;
    update();
    res.json({ state: state() });
  });
  app.post("/api/microphone/start", async (req, res) => {
    const previous = microphoneSession;
    if (inputSource !== "microphone" || (capture && previous && req.body.previousSession !== previous)) return res.status(409).json({ error: "PCマイクは別のセッションで使用中です。" });
    const lectureId = store.id;
    try {
      await speech.start();
      if (inputSource !== "microphone" || microphoneSession !== previous || store.id !== lectureId || switchingLecture) return res.status(409).json({ error: "入力元または講義が変更されました。" });
      microphoneSession = randomBytes(16).toString("hex");
      res.json({ session: microphoneSession });
    } catch (error) { res.status(503).json({ error: error.message }); }
  });
  let audioBusy = false;
  const audioSequences = new Map();
  app.post("/api/microphone/chunk", async (req, res) => {
    const started = performance.now();
    const { session, sequence, pcm, overlap, at } = req.body;
    if (!capture || inputSource !== "microphone" || !microphoneSession || session !== microphoneSession)
      return res.status(409).json({ error: "マイク入力は停止中です。" });
    if (!Number.isInteger(sequence) || sequence < 0 || typeof pcm !== "string" || pcm.length > 700000 ||
        !/^[A-Za-z0-9+/]+=*$/.test(pcm) || ![0, 1].includes(overlap) || !Number.isFinite(at))
      return res.status(400).json({ error: "音声データが不正です。" });
    const bytes = Buffer.from(pcm, "base64");
    if (!bytes.length || bytes.length % 4 || bytes.length > 512000) return res.status(400).json({ error: "音声データが不正です。" });
    if (sequence <= (audioSequences.get(session) ?? -1)) return res.json({ ok: true });
    if (audioBusy) return res.status(409).json({ error: "音声認識が処理中です。" });
    audioBusy = true;
    const lectureId = store.id;
    let timing, status = "failed";
    try {
      const text = await speech.transcribe(pcm, overlap, record => { timing = record; });
      if (capture && inputSource === "microphone" && microphoneSession === session && store.id === lectureId) {
        audioSequences.clear();
        audioSequences.set(session, sequence);
        if (text?.trim()) {
          const key = `mic:${session}:${sequence}`;
          store.caption({ key, text, at });
          const row = store.db.prepare("SELECT id,text FROM captions WHERE session=? AND source_key=?").get(store.id, key);
          queueTranslation(row);
          translatePending();
          enqueue(understand);
          lastCaptionAt = Date.now();
          captionSource = "microphone";
          update();
        }
      }
      status = "completed";
      res.json({ ok: true });
    } catch (error) { res.status(503).json({ error: error.message }); }
    finally {
      audioBusy = false;
      const record = { ...timing, at: new Date().toISOString(), lectureId, sequence, status, audioMs: bytes.length / 64, clientQueueMs: Number.isFinite(req.body.clientQueueMs) && req.body.clientQueueMs >= 0 ? req.body.clientQueueMs : undefined, pendingChunks: Number.isInteger(req.body.pendingChunks) && req.body.pendingChunks >= 0 ? req.body.pendingChunks : undefined, serverTotalMs: Math.round(performance.now() - started) };
      await appendFile(join(dataDir, "speech-timing.jsonl"), JSON.stringify(record) + "\n", "utf8").catch(() => console.warn("音声認識の時間計測ログを書き込めませんでした。"));
    }
  });
  app.post("/api/teams", (req, res) => {
    if (req.body.tabId !== null && !teams.some((t) => t.id === req.body.tabId))
      return res.status(400).json({ error: "Teamsのタブが見つかりません。" });
    if (selectedTab !== req.body.tabId) store.meta("shared-frame:" + store.id, "");
    selectedTab = req.body.tabId;
    screen = false;
    screenHealth = null;
    readerHealth = null;
    readerFrames.clear();
    broadcast();
    update();
    res.json({ ok: true });
  });
  app.post("/api/reconnect", async (_req, res) => {
    try {
      await Promise.all([ai.start(), translator.start()]);
      restoreTranslations();
      res.json({ ok: true });
    } catch (e) {
      res.status(503).json({ error: e.message });
    }
  });
  app.post("/api/summary", (_req, res) => {
    if (!summaryEnabled) return res.status(409).json({ error: "要約のAI生成は停止中です。" });
    if (busy || pendingQuestions)
      return res
        .status(409)
        .json({ error: "AI処理が終わってから更新してください。" });
    if (!store.captions(1).length)
      return res.status(409).json({ error: "要約する字幕がありません。" });
    enqueue(() => understand({ force: true }));
    res.status(202).json({ ok: true });
  });
  const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  app.post("/api/question-timing", async (req, res) => {
    const { requestId, phase, visible } = req.body;
    if (typeof requestId !== "string" || !requestIdPattern.test(requestId) || !["first-render", "complete-render"].includes(phase) || typeof visible !== "boolean") return res.status(400).json({ error: "計測値が不正です。" });
    const record = { at: new Date().toISOString(), requestId, phase, visible };
    if (typeof req.body.responseVisible === "boolean") record.responseVisible = req.body.responseVisible;
    for (const key of ["postAckMs", "firstResponseMs", "firstRenderMs", "completeMs", "completeRenderMs"]) {
      const value = req.body[key];
      if (value === undefined) continue;
      if (!Number.isFinite(value) || value < 0) return res.status(400).json({ error: "計測値が不正です。" });
      record[key] = value;
    }
    if (record.firstRenderMs === undefined || (phase === "complete-render" && record.completeRenderMs === undefined)) return res.status(400).json({ error: "計測値が不足しています。" });
    await appendFile(join(dataDir, "question-client-timing.jsonl"), JSON.stringify(record) + "\n", "utf8");
    res.json({ ok: true });
  });
  app.post("/api/chat", (req, res) => {
    const requestStarted = performance.now();
    const requestId = req.body.requestId ?? randomUUID();
    if (typeof requestId !== "string" || !requestIdPattern.test(requestId)) return res.status(400).json({ error: "質問IDが不正です。" });
    const questionTiming = { requestId, receivedAt: new Date().toISOString(), captureMs: 0 };
    if (req.body.operation !== undefined && req.body.operation !== "slide-translation") return res.status(400).json({ error: "操作が不正です。" });
    const translateSlide = req.body.operation === "slide-translation";
    const captureScreen = translateSlide || req.body.captureScreen === true;
    if (captureScreen && (!capture || selectedTab == null || !extensions.size)) return res.status(409).json({ error: "開始して、画面を取得するTeamsタブを選択してください。" });
    const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
    if (!text || text.length > 6000)
      return res
        .status(400)
        .json({ error: "質問は1〜6000文字で入力してください。" });
    if (pendingQuestions >= 3)
      return res.status(429).json({
        error: "回答待ちの質問があります。少し待ってから送信してください。",
      });
    const epoch = generation;
    const chatEpoch = chatGeneration,
      chatId = store.chatId;
    const frame = latestSharedFrame();
    const evidence = {
      captionCount: store.captions(100000).length,
      frameAt: frame?.at || null,
    };
    const user = store.message("user", text, captureScreen ? { screen: { status: "waiting" } } : null);
    let capturedFrame = null;
    const screenStatus = status => {
      if (!captureScreen) return;
      user.context = store.updateMessageContext(user.id, { screen: { status, ...(capturedFrame ? { frameId: capturedFrame.id, at: capturedFrame.at } : {}) } });
      notify("message-context", { id: user.id, context: user.context });
    };
    notify("message", { message: user });
    const abort = new AbortController();
    // Capture the screen at submission time, independently of the AI turn queue.
    // Settle errors here too: the queued turn may not consume the result yet.
    screenStatus("capturing");
    const captureStarted = performance.now();
    const screenResult = captureScreen ? captureCurrentScreen(abort.signal).then(
      frame => {
        questionTiming.captureMs = Math.round(performance.now() - captureStarted);
        if (epoch !== generation || chatEpoch !== chatGeneration) {
          screenStatus("cancelled");
          return { error: new Error("回答を停止しました。") };
        }
        capturedFrame = frame;
        screenStatus("captured");
        return { frame };
      },
      error => {
        questionTiming.captureMs = Math.round(performance.now() - captureStarted);
        screenStatus(abort.signal.aborted ? "cancelled" : "failed");
        return { error };
      },
    ) : Promise.resolve({});
    pendingQuestions++;
    if (busy === "summary" && automaticSummary) currentAbort?.abort();
    // Interrupt automatic summaries, then keep question turns in thread order.
    enqueue(async () => {
      if (epoch !== generation || chatEpoch !== chatGeneration) {
        abort.abort();
        screenStatus("cancelled");
        pendingQuestions--;
        return;
      }
      busy = "answer";
      questionTiming.queueWaitMs = Math.round(performance.now() - requestStarted);
      currentAbort = abort;
      const assistant = store.message("assistant", "", evidence);
      notify("message", { message: assistant });
      update();
      let answer = "";
      try {
        const screenWaitStarted = performance.now();
        const { frame: currentFrame, error: captureError } = await screenResult;
        questionTiming.captureWaitMs = Math.round(performance.now() - screenWaitStarted);
        if (captureError) throw captureError;
        if (currentFrame) {
          evidence.frameAt = currentFrame.at;
          store.updateMessageContext(assistant.id, evidence);
        }
        const result = await lectureTurn(
          translateSlide ? { type: "slide-translation", text, instruction: SLIDE_TRANSLATION_INSTRUCTION } : { type: "question", text },
          {
            chatId,
            userId: user.id,
            signal: abort.signal,
            currentFrame,
            questionTiming,
            ...(translateSlide ? { outputSchema: SLIDE_TRANSLATION_SCHEMA } : {}),
            onDelta: (delta) => {
              if (
                epoch !== generation ||
                chatEpoch !== chatGeneration ||
                abort.signal.aborted
              )
                return;
              if (translateSlide) return;
              answer += delta;
              if (delta && questionTiming.firstPublishedMs === undefined) questionTiming.firstPublishedMs = Math.round(performance.now() - requestStarted);
              store.updateMessage(assistant.id, answer);
              notify("delta", { id: assistant.id, delta, requestId });
            },
          },
        );
        if (epoch === generation && chatEpoch === chatGeneration) {
          let response = result;
          if (translateSlide) {
            const translation = parseSlideTranslation(result);
            assistant.context = store.updateMessageContext(assistant.id, { ...evidence, screen: { status: "translated", frameId: capturedFrame.id }, translatedSlide: translation });
            notify("message-context", { id: assistant.id, context: assistant.context });
            response = "日本語版スライド";
          }
          screenStatus("sent");
          store.updateMessage(assistant.id, response);
          notify("complete", { id: assistant.id, text: response, requestId });
          questionTiming.status = "completed";
        }
      } catch (e) {
        if (!capturedFrame) screenStatus(abort.signal.aborted ? "cancelled" : "failed");
        if (epoch === generation && chatEpoch === chatGeneration) {
          const text = (answer ? answer + "\n\n" : "") + "⚠ " + e.message;
          store.updateMessage(assistant.id, text);
          notify("complete", { id: assistant.id, text, requestId });
        }
        questionTiming.status = abort.signal.aborted ? "cancelled" : "failed";
      } finally {
        const record = { ...questionTiming.model, requestId, receivedAt: questionTiming.receivedAt, status: questionTiming.status || "cancelled", queueWaitMs: questionTiming.queueWaitMs, captureMs: questionTiming.captureMs, captureWaitMs: questionTiming.captureWaitMs, firstPublishedMs: questionTiming.firstPublishedMs, serverTotalMs: Math.round(performance.now() - requestStarted) };
        await appendFile(join(dataDir, "question-timing.jsonl"), JSON.stringify(record) + "\n", "utf8").catch(() => console.warn("質問の時間計測ログを書き込めませんでした。"));
        pendingQuestions--;
        if (currentAbort === abort) {
          busy = null;
          currentAbort = null;
          update();
        }
      }
    });
    res.status(202).json({ message: user });
  });
  function stopCurrentAnswer() {
    if (busy !== "answer") return;
    const message = store.messages().findLast((m) => m.role === "assistant");
    if (message)
      store.updateMessage(
        message.id,
        (message.text ? message.text + "\n\n" : "") + "（停止）",
      );
    currentAbort?.abort();
  }
  app.get("/api/chats", (_req, res) => res.json({ chats: store.chats() }));
  app.post("/api/chats/select", (req, res) => {
    const id = req.body.id;
    if (typeof id !== "string" || !store.chats().some((row) => row.id === id))
      return res.status(404).json({ error: "スレッドが見つかりません。" });
    if (id !== store.chatId) {
      chatGeneration++;
      stopCurrentAnswer();
      store.activateChat(id);
      notify("reset", { messages: store.messages() });
      update();
    }
    res.json({ messages: store.messages() });
  });
  app.post("/api/chat/new", (_req, res) => {
    chatGeneration++;
    stopCurrentAnswer();
    store.newChat();
    notify("reset", { messages: [] });
    update();
    res.json({ ok: true });
  });
  app.post("/api/cancel", (_req, res) => {
    currentAbort?.abort();
    res.json({ ok: true });
  });
  app.post("/api/frame/capture", (_req, res) => {
    if (!capture) return res.status(409).json({ error: "開始してから画面を取得してください。" });
    if (selectedTab == null) return res.status(409).json({ error: "Teamsタブを選択してください。" });
    if (!extensions.size) return res.status(409).json({ error: "拡張機能を接続してください。" });
    for (const ws of extensions) if (ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ type: "capture-frame", tabId: selectedTab }));
    res.status(202).json({ ok: true });
  });
  app.use("/api", (_req, res) =>
    res
      .status(404)
      .json({ error: "APIが見つかりません。アプリを再読み込みしてください。" }),
  );
  http.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (
      url.pathname !== "/extension" ||
      !authorized(url.searchParams.get("token")) ||
      !/^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin || "") ||
      !["127.0.0.1:" + port, "localhost:" + port].includes(req.headers.host)
    ) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });
  wss.on("connection", (ws) => {
    extensions.add(ws);
    broadcast();
    update();
    ws.on("close", () => {
      extensions.delete(ws);
      if (!extensions.size) screen = false;
      update();
    });
    ws.on("error", () => ws.close());
    ws.on("message", (raw) => {
      try {
        const message = JSON.parse(raw.toString());
        if (capture && message.tabId === selectedTab) {
          if (message.type === "shared-frame") {
            const waiter = screenWaiters.get(message.requestId);
            const frame = saveSharedFrame(message.image, message.scene, message.completedScene, message.keyframe, waiter?.tabId === message.tabId || message.change?.reason === "manual");
            if (frame && waiter?.tabId === message.tabId) waiter.finish(null, frame);
          }
          if (message.type === "screen-status" && ["ready", "not-found", "unreadable", "ambiguous"].includes(message.status)) {
            markScene(message.completedScene);
            const waiter = screenWaiters.get(message.requestId);
            if (message.status !== "ready" && waiter?.tabId === message.tabId) waiter.finish(new Error("共有画面を取得できません。Teamsの共有画面を表示してください。"));
            screen = message.status === "ready";
            screenHealth = { status: message.status, message: String(message.message || "").slice(0, 240), at: Date.now(), width: Number(message.width) || 0, height: Number(message.height) || 0 };
            update();
          }
        }
        if (
          message.type === "reader-health" &&
          message.tabId === selectedTab &&
          capture
        ) {
          const methods = [
            "exact",
            "caption-attributes",
            "caption-panel",
            "not-found",
          ];
          if (methods.includes(message.method)) {
            readerHealth = {
              method: message.method,
              nodes: Math.max(0, Number(message.nodes) || 0),
              at: Date.now(),
              version: String(message.version || "").slice(0, 20),
              frameId: Number(message.frameId) || 0,
              candidates: Array.isArray(message.candidates)
                ? message.candidates.slice(0, 80)
                : [],
            };
            readerFrames.set(readerHealth.frameId, readerHealth);
            // An empty ancillary iframe must not overwrite the working caption reader.
            readerHealth = [...readerFrames.values()].sort(
              (a, b) =>
                Number(b.nodes > 0) - Number(a.nodes > 0) || b.at - a.at,
            )[0];
            update();
          }
        }
        if (message.type === "tabs" && Array.isArray(message.tabs)) {
          teams = message.tabs
            .slice(0, 20)
            .filter((t) => Number.isInteger(t.id))
            .map((t) => ({ id: t.id, title: String(t.title).slice(0, 150) }));
          if (!teams.some((t) => t.id === selectedTab)) {
            selectedTab = teams.length === 1 ? teams[0].id : null;
            broadcast();
          }
          update();
        }
        if (
          message.type === "captions" &&
          inputSource === "teams" &&
          capture &&
          selectedTab != null &&
          message.tabId === selectedTab &&
          Array.isArray(message.items)
        ) {
          let changed = false;
          const changedKeys = new Set();
          const latestCaption = () => store.db.prepare("SELECT id,text FROM captions WHERE session=? AND source_key LIKE ? ORDER BY id DESC LIMIT 1").get(store.id, `${message.tabId}:%`);
          const previousHead = latestCaption();
          store.adoptNativeCaptions(message.tabId, message.items.slice(0, 100));
          for (const item of message.items.slice(0, 100))
            if (typeof item.key === "string" && typeof item.text === "string") {
              const key = `${message.tabId}:${item.key}`;
              // Reconnecting must not replay a previous lecture's visible caption rows.
              if (store.db.prepare("SELECT 1 FROM captions WHERE source_key=? AND session<>? AND NOT EXISTS (SELECT 1 FROM captions WHERE source_key=? AND session=?) LIMIT 1").get(key, store.id, key, store.id)) continue;
              const itemChanged = store.caption({
                  key,
                  text: item.text,
                  speaker: typeof item.speaker === "string" ? item.speaker : "",
                });
              if (itemChanged) changedKeys.add(`${message.tabId}:${item.key}`);
              changed = itemChanged || changed;
            }
          if (changed) {
            const head = latestCaption();
            // Teams exposes utterance identity, but no verified final flag. Keep the
            // latest utterance out of translation until a subsequent ID arrives.
            if (previousHead && previousHead.id !== head?.id) {
              const completed = store.db.prepare("SELECT id,text FROM captions WHERE id=? AND session=?").get(previousHead.id, store.id);
              if (completed) queueTranslation(completed);
            }
            for (const key of changedKeys) {
              const row = store.db.prepare("SELECT id,text FROM captions WHERE session=? AND source_key=?").get(store.id, key);
              if (row.id !== head?.id) queueTranslation(row);
            }
            translatePending();
            enqueue(understand);
            lastCaptionAt = Date.now();
            captionSource = "dom";
            update();
          }
        }
      } catch {
        /* Ignore malformed extension messages. */
      }
    });
  });
  let vite;
  if (dev) {
    const { createServer } = await import("vite");
    vite = await createServer({
      root,
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(join(root, "dist")));
    app.get("/", (_req, res) => res.sendFile(join(root, "dist/index.html")));
  }
  app.use((error, _req, res, _next) => {
    if (!res.headersSent)
      res.status(error.status || 500).json({
        error:
          error.status === 413
            ? "データが大きすぎます。"
            : "リクエストを処理できませんでした。",
      });
  });
  return {
    http,
    store,
    state,
    ai,
    token,
    startAi: () =>
      Promise.all([ai.start(), translator.start()]).then(() => { restoreTranslations(); }).catch((e) => {
        update();
        return { error: e.message };
      }),
    understand: () => enqueue(understand),
    async close() {
      closing = true;
      generation++;
      clearInterval(timer);
      clearInterval(tailTimer);
      clearInterval(heartbeat);
      currentAbort?.abort();
      for (const waiter of screenWaiters.values()) waiter.finish(new Error("アプリを終了しました。"));
      ai.close();
      translator.close();
      speech.close();
      for (const ws of extensions) ws.terminate();
      for (const res of clients) res.end();
      wss.close();
      await vite?.close();
      await new Promise((resolve) => http.close(resolve));
      await queue;
      await translationJob;
      store.close();
    },
  };
}
