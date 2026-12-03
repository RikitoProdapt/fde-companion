import { EventEmitter } from "node:events";
import { TurnTiming } from "./turn-timing.mjs";
import { createHash } from "node:crypto";

export class OpenAI extends EventEmitter {
  constructor({ model, effort, instructions, key = process.env.OPENAI_API_KEY, fetcher = fetch, store = true, imageDetail = "auto", maxOutputTokens, webSearch = false } = {}) {
    super();
    this.model = model;
    this.effort = effort;
    this.instructions = instructions;
    this.key = key;
    this.fetcher = fetcher;
    this.store = store;
    this.imageDetail = imageDetail;
    this.maxOutputTokens = maxOutputTokens;
    this.webSearch = webSearch;
    this.contextKey = "openai";
    this.instructionVersion = createHash("sha256").update(instructions || "").digest("hex").slice(0, 12);
    this.status = { ready: false, auth: "api", model, effort, error: null };
  }
  async start() {
    if (this.status.ready) return;
    if (!this.key?.trim()) {
      this.status = { ...this.status, ready: false, error: "API接続には.envのOPENAI_API_KEYが必要です。" };
      this.emit("status", this.status);
      throw new Error(this.status.error);
    }
    this.status = { ...this.status, ready: true, error: null };
    this.emit("status", this.status);
  }
  async ask(prompt, { threadId, image, images = [], onDelta, onInput, onThread, onTiming, outputSchema, signal } = {}) {
    await this.start();
    if (this.active) throw new Error("AIは別の処理を実行中です。");
    const controller = new AbortController();
    this.active = controller;
    const timeout = AbortSignal.timeout(180000);
    const aborted = AbortSignal.any([controller.signal, timeout, ...(signal ? [signal] : [])]);
    const timing = new TurnTiming(this.model, this.effort);
    timing.record.transport = "openai-api";
    timing.record.threadAction = threadId ? "continue" : "start";
    let status = "failed";
    try {
      aborted.throwIfAborted();
      const content = [{ type: "input_text", text: prompt }, ...[image, ...images].filter(Boolean).map(url => ({ type: "input_image", image_url: url, detail: this.imageDetail }))];
      const checkpoint = threadId?.match(/^api:([0-9a-f]{12}):(.+)$/);
      const previousId = checkpoint ? checkpoint[2] : threadId;
      const input = [...(checkpoint?.[1] === this.instructionVersion ? [] : [{ role: "developer", content: this.instructions }]), { role: "user", content }];
      const body = {
        model: this.model, input, stream: true, store: this.store,
        ...(this.webSearch && !outputSchema ? { tools: [{ type: "web_search" }] } : {}),
        ...(this.maxOutputTokens ? { max_output_tokens: this.maxOutputTokens } : {}),
        ...(previousId ? { previous_response_id: previousId } : {}),
        ...(this.effort ? { reasoning: { effort: this.effort } } : {}),
        ...(outputSchema ? { text: { format: { type: "json_schema", name: "result", strict: true, schema: outputSchema } } } : {}),
      };
      timing.mark("turnRequested");
      let response;
      for (let attempt = 0; attempt < 2; attempt++) {
        response = await this.fetcher("https://api.openai.com/v1/responses", {
          method: "POST", headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
          body: JSON.stringify(body), signal: aborted,
        });
        if (response.ok || attempt || (response.status !== 429 && response.status < 500)) break;
        await response.body?.cancel();
        timing.record.reportedRetries.push({ atMs: timing.elapsed(), httpStatus: response.status });
        const { setTimeout } = await import("node:timers/promises");
        await setTimeout(1000, undefined, { signal: aborted });
      }
      timing.mark("responseHeaders");
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`OpenAI API: HTTP ${response.status}。APIキー・モデル名・利用枠を確認してください。`);
      }
      if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new Error("OpenAI APIのストリーミング応答ではありません。");
      const decoder = new TextDecoder();
      let buffer = "", text = "", completed = null;
      for await (const chunk of response.body) {
        buffer = (buffer + decoder.decode(chunk, { stream: true })).replace(/\r\n/g, "\n");
        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          if (!data || data === "[DONE]") continue;
          const event = JSON.parse(data);
          if (event.type === "response.output_item.done" && event.item?.type === "web_search_call") timing.record.webSearchCount = (timing.record.webSearchCount || 0) + 1;
          if (event.type === "response.output_text.delta") {
            text += event.delta;
            timing.notification("item/agentMessage/delta", { delta: event.delta });
            onDelta?.(event.delta);
          }
          if (["error", "response.failed", "response.incomplete"].includes(event.type)) throw new Error("OpenAI APIの回答が完了しませんでした。");
          if (event.type === "response.completed") completed = event.response;
        }
      }
      aborted.throwIfAborted();
      if (completed?.status !== "completed" || !completed.id) throw new Error("OpenAI APIの接続が回答完了前に終了しました。");
      const parts = completed.output?.flatMap(item => item.content || []).filter(part => part.type === "output_text") || [];
      let result = parts.map(part => part.text).join("") || text;
      const sources = new Map(parts.flatMap(part => part.annotations || []).filter(a => a.type === "url_citation" && /^https?:\/\//.test(a.url)).map(a => [a.url, a.title || a.url]));
      const links = [...sources].filter(([url]) => !result.includes(url)).map(([url, title]) => `[${title.replace(/[\[\]\\]/g, "")}](${url.replace(/\(/g, "%28").replace(/\)/g, "%29")})`);
      if (links.length) result += "\n\n" + links.join(" · ");
      if (!result.trim()) throw new Error("OpenAI APIから空の回答が返りました。");
      timing.record.turnId = completed.id;
      timing.mark("turnComplete");
      const usage = completed.usage;
      if (usage) timing.record.tokens = {
        inputTokens: usage.input_tokens, cachedInputTokens: usage.input_tokens_details?.cached_tokens || 0,
        outputTokens: usage.output_tokens, reasoningOutputTokens: usage.output_tokens_details?.reasoning_tokens || 0,
      };
      onThread?.(`api:${this.instructionVersion}:${completed.id}`);
      onInput?.();
      status = "completed";
      return result;
    } catch (error) {
      if (timeout.aborted) throw Object.assign(new Error("AIの応答が3分以内に完了しなかったため中断しました。"), { code: "TURN_TIMEOUT" });
      if (aborted.aborted) throw new Error("回答を停止しました。");
      throw error;
    } finally {
      controller.abort();
      if (this.active === controller) this.active = null;
      try { onTiming?.(timing.finish(status)); }
      catch { console.warn("APIの時間計測を記録できませんでした。"); }
    }
  }
  close() {
    this.active?.abort();
    this.status = { ...this.status, ready: false };
    this.emit("status", this.status);
  }
}
