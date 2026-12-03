import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { TurnTiming } from "./turn-timing.mjs";

import { LECTURE_INSTRUCTIONS as INSTRUCTIONS } from "./prompts.mjs";
export { INSTRUCTIONS };

export class Codex extends EventEmitter {
  constructor({ cwd, binary = process.env.CODEX_BIN || "codex", model = "gpt-6.1-sol", effort = "medium", instructions = INSTRUCTIONS, reuseThread = false, autoCompactTokenLimit, webSearch = false } = {}) {
    super();
    this.cwd = cwd;
    this.binary = binary;
    this.model = model;
    this.effort = effort;
    this.instructions = instructions;
    this.reuseThread = reuseThread;
    this.webSearch = webSearch;
    this.threadConfig = { web_search: webSearch ? "live" : "disabled", ...(autoCompactTokenLimit === undefined ? {} : { model_auto_compact_token_limit: autoCompactTokenLimit }) };
    this.loadedThreadId = null;
    this.nextId = 1;
    this.pending = new Map();
    this.child = null;
    this.starting = null;
    this.active = null;
    this.status = { ready: false, auth: "unknown", model: null, error: null };
  }
  async start() {
    if (this.status.ready) return;
    if (this.starting) return this.starting;
    this.starting = this.initialize().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }
  async initialize() {
    mkdirSync(this.cwd, { recursive: true });
    // Reuse Codex's own credential store. Never read/copy auth.json or use API-key billing.
    const env = { ...process.env };
    for (const name of [
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
      "OPENAI_ORG_ID",
      "OPENAI_PROJECT_ID",
    ])
      delete env[name];
    const args = [
      "app-server",
      "--stdio",
      "-c",
      'forced_login_method="chatgpt"',
      "-c",
      'model_provider="openai"',
      "-c",
      "features.shell_tool=false",
      "-c",
      "features.unified_exec=false",
      "-c",
      "features.apply_patch_freeform=false",
      "-c",
      "features.multi_agent=false",
      "-c",
      "features.apps=false",
      "-c",
      `web_search="${this.threadConfig.web_search}"`,
      "-c",
      'approval_policy="never"',
      "-c",
      'sandbox_mode="read-only"',
      "-c",
      "analytics.enabled=false",
    ];
    const child = spawn(this.binary, args, {
      cwd: this.cwd,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdin.on("error", () => {});
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      try {
        this.receive(JSON.parse(line));
      } catch {
        /* Non-protocol diagnostic, never expose credentials. */
      }
    });
    child.stderr.on("data", () => {});
    child.on("error", (error) =>
      this.fail(
        new Error(
          error.code === "ENOENT"
            ? "Codexが見つかりません。CODEX_BINにcodex.exeのパスを設定してください。"
            : error.message,
        ),
      ),
    );
    child.on("exit", () => {
      if (this.child === child) {
        this.child = null;
        this.fail(new Error("Codexとの接続が終了しました。再接続できます。"));
      }
    });
    try {
      await this.rpc("initialize", {
        clientInfo: {
          name: "fde_companion",
          title: "FDE Traning Companion",
          version: "1.1.0",
        },
        capabilities: { experimentalApi: true },
      });
      this.send({ method: "initialized" });
      const account = await this.rpc("account/read", { refreshToken: false });
      const type = account.account?.type;
      if (!type || !type.toLowerCase().includes("chatgpt"))
        throw new Error(
          "ChatGPTのログインが必要です。端末で codex login を実行してください。APIキーでは起動しません。",
        );
      const catalog = await this.rpc("model/list", { limit: 100 });
      const model = this.model;
      if (!catalog.data?.some((m) => m.id === model || m.model === model))
        throw new Error(`指定モデルを利用できません: ${model}`);
      this.status = { ready: true, auth: "chatgpt", model, effort: this.effort, error: null };
      this.emit("status", this.status);
    } catch (error) {
      this.close();
      this.status.error = error.message;
      this.emit("status", this.status);
      throw error;
    }
  }
  send(message, onWritten) {
    if (!this.child?.stdin.writable)
      throw new Error("Codexに接続していません。");
    this.child.stdin.write(JSON.stringify(message) + "\n", error => { if (!error) onWritten?.(); });
  }
  rpc(method, params, timeoutMs = 45000, onWritten) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: Codexの応答がタイムアウトしました。`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method, params }, onWritten);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }
  receive(message) {
    if (message.id != null && !message.method) {
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        message.error
          ? pending.reject(new Error(message.error.message))
          : pending.resolve(message.result);
      }
      return;
    }
    if (message.id != null && message.method) {
      // No approvals, elicitation or dynamic tools are ever fulfilled by this assistant.
      this.send({
        id: message.id,
        error: {
          code: -32601,
          message: "Tools and approvals are disabled in FDE Traning Companion.",
        },
      });
      return;
    }
    const p = message.params;
    if (this.cancelledTurnId && (p?.turnId || p?.turn?.id) === this.cancelledTurnId) return;
    if (!this.active || p?.threadId !== this.active.threadId) return;
    const turnId = p.turnId || p.turn?.id;
    if (this.active.turnId && turnId && turnId !== this.active.turnId) return;
    this.active.timing?.notification(message.method, p);
    if (message.method === "item/completed" && p.item?.type === "userMessage") {
      this.active.inputTurnId = p.turnId;
      if (p.turnId && this.active.turnId === p.turnId) this.active.confirmInput();
    }
    if (message.method === "item/agentMessage/delta") {
      this.active.text += p.delta;
      this.active.onDelta?.(p.delta);
    }
    if (message.method === "item/completed" && p.item?.type === "agentMessage")
      this.active.final = p.item.text;
    if (message.method === "turn/completed") {
      const job = this.active;
      this.active = null;
      clearTimeout(job.timer);
      if (p.turn.status === "completed") job.resolve(job.final || job.text);
      else
        job.reject(
          new Error(
            p.turn.error?.message ||
              (p.turn.status === "interrupted"
                ? "回答を停止しました。"
                : "AIの回答に失敗しました。"),
          ),
        );
    }
  }
  async ask(prompt, options = {}) {
    if (!options.onTiming) return this.runTurn(prompt, options);
    const timing = new TurnTiming(this.model, this.effort);
    let status = "failed";
    try {
      const result = await this.runTurn(prompt, { ...options, timing });
      status = "completed";
      return result;
    } finally {
      try { options.onTiming(timing.finish(status)); } catch { /* Diagnostics must not affect translation. */ }
    }
  }
  async runTurn(
    prompt,
    { image, images = [], onDelta, onInput, signal, threadId, onThread, outputSchema, timing } = {},
  ) {
    await this.interruption;
    await this.start();
    timing?.mark("transportReady");
    if (signal?.aborted) throw new Error("回答を停止しました。");
    if (this.active) throw new Error("AIは別の処理を実行中です。");
    if (this.reuseThread && this.loadedThreadId && this.loadedThreadId !== threadId) {
      await this.rpc("thread/unsubscribe", { threadId: this.loadedThreadId }, 5000).catch(() => {});
      this.loadedThreadId = null;
    }
    if (timing) timing.record.threadAction = this.reuseThread && threadId && this.loadedThreadId === threadId ? "reuse" : threadId ? "resume" : "start";
    const { thread } = this.reuseThread && threadId && this.loadedThreadId === threadId
      ? { thread: { id: threadId } }
      : threadId
      ? await this.rpc("thread/resume", { threadId, excludeTurns: true, baseInstructions: this.instructions, config: this.threadConfig })
      : await this.rpc("thread/start", {
          cwd: this.cwd,
          ephemeral: !onThread,
          approvalPolicy: "never",
          sandbox: "read-only",
          model: this.status.model,
          modelProvider: "openai",
          baseInstructions: this.instructions,
          config: {
            ...this.threadConfig,
            "features.shell_tool": false,
            "features.apps": false,
          },
        });
    if (this.reuseThread) this.loadedThreadId = thread.id;
    if (timing) { timing.record.threadId = thread.id; timing.mark("threadReady"); }
    if (signal?.aborted) throw new Error("回答を停止しました。");
    const input = [{ type: "text", text: prompt, text_elements: [] }];
    if (image) input.push({ type: "image", url: image });
    for (const url of images) input.push({ type: "image", url });
    let abort;
    try {
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.cancel(Object.assign(new Error("AIの応答が3分以内に完了しなかったため中断しました。"), { code: "TURN_TIMEOUT" }));
        }, 180000);
        const job = this.active = {
          threadId: thread.id,
          turnId: null,
          text: "",
          final: "",
          onDelta,
          inputTurnId: null,
          inputConfirmed: false,
          confirmInput() {
            if (this.inputConfirmed) return;
            this.inputConfirmed = true;
            onInput?.();
          },
          timing,
          resolve,
          reject,
          timer,
        };
        abort = () => this.cancel();
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) {
          this.cancel();
          return;
        }
        timing?.mark("turnRequested");
        this.rpc("turn/start", {
          threadId: thread.id,
          input,
          model: this.status.model,
          effort: this.effort,
          ...(outputSchema ? { outputSchema } : {}),
        }, 45000, () => timing?.mark("stdioWritten"))
          .then(({ turn }) => {
            if (timing) { timing.record.turnId = turn.id; timing.mark("turnAcknowledged"); }
            if (this.active === job) {
              job.turnId = turn.id;
              if (job.inputTurnId === turn.id) job.confirmInput();
            }
          })
          .catch((error) => {
            if (this.active === job) {
              clearTimeout(timer);
              this.active = null;
              reject(error);
            }
          });
      });
      if (signal?.aborted) throw new Error("回答を停止しました。");
      onThread?.(thread.id);
      return result;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (!this.reuseThread)
        this.rpc("thread/unsubscribe", { threadId: thread.id }, 5000).catch(
          () => {},
        );
    }
  }
  cancel(error = new Error("回答を停止しました。")) {
    const job = this.active;
    if (!job) return;
    this.cancelledTurnId = job.turnId;
    this.active = null;
    clearTimeout(job.timer);
    if (job.turnId)
      this.interruption=this.rpc(
        "turn/interrupt",
        { threadId: job.threadId, turnId: job.turnId },
        5000,
      ).catch(() => { this.close(); });
    // Restart transport if turn/start is still pending so a late turn cannot run untracked.
    else this.close();
    job.reject(error);
  }
  fail(error) {
    this.loadedThreadId = null;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active.reject(error);
      this.active = null;
    }
    this.status = { ...this.status, ready: false, error: error.message };
    this.emit("status", this.status);
  }
  close() {
    const child = this.child;
    this.child = null;
    child?.kill();
    this.fail(new Error("Codexの接続を閉じました。"));
  }
}
