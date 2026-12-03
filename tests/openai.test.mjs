import test from "node:test";
import assert from "node:assert/strict";
import { OpenAI } from "../server/openai.mjs";
import { Codex } from "../server/codex.mjs";
import { createAI } from "../server/ai-config.mjs";

function stream(events) {
  const bytes = new TextEncoder().encode(events.map(event => "data: " + JSON.stringify(event) + "\r\n\r\n").join(""));
  return new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
    controller.close();
  } }), { headers: { "Content-Type": "text/event-stream" } });
}
const completed = (id = "resp_test") => ({ type: "response.completed", response: {
  id, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "日本語" }] }],
  usage: { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 5 } },
} });

test("APIキーがあっても既定はサブスクで、方式・モデル・推論量は明示設定する", () => {
  const subscription = createAI("question", ".", { OPENAI_API_KEY: "test-key" });
  assert.ok(subscription instanceof Codex);
  assert.equal(subscription.model, "gpt-6.1-sol");
  assert.equal(subscription.webSearch, true);
  const api = createAI("translation", ".", { FDE_AI_PROVIDER: "openai", FDE_TRANSLATION_MODEL: "chosen-model", FDE_TRANSLATION_EFFORT: "", OPENAI_API_KEY: "test-key" });
  assert.ok(api instanceof OpenAI);
  assert.equal(api.model, "chosen-model");
  assert.equal(api.effort, "");
  assert.equal(api.webSearch, false);
  assert.equal(JSON.stringify(api.status).includes("test-key"), false);
  assert.throws(() => createAI("question", ".", { FDE_AI_PROVIDER: "typo" }), /FDE_AI_PROVIDER/);
});

test("画像判定も共通方式と質問モデルを継承し、明示した場合だけ別の方式・モデルを使う", () => {
  const env = { FDE_AI_PROVIDER: "codex", FDE_QUESTION_MODEL: "gpt-6-luna", OPENAI_API_KEY: "test-key" };
  const subscription = createAI("screen", ".", env);
  assert.ok(subscription instanceof Codex);
  assert.equal(subscription.model, "gpt-6-luna");
  assert.equal(subscription.reuseThread, false);
  assert.equal(subscription.webSearch, false);
  const api = createAI("screen", ".", { ...env, FDE_SCREEN_DEDUP_PROVIDER: "openai", FDE_SCREEN_DEDUP_MODEL: "chosen-screen-model", FDE_SCREEN_DEDUP_EFFORT: "" });
  assert.ok(api instanceof OpenAI);
  assert.equal(api.model, "chosen-screen-model");
  assert.equal(api.effort, "");
  assert.equal(api.store, false);
  assert.equal(api.imageDetail, "low");
  assert.equal(api.webSearch, false);
});

test("APIの検索は質問だけに提供し、出典をリンクにして検索回数も残す", async () => {
  const requests = [];
  const api = new OpenAI({ model: "test-model", instructions: "current rules", key: "test-key", webSearch: true, fetcher: async (_url, options) => {
    requests.push(JSON.parse(options.body));
    const event = completed();
    event.response.output[0].content[0].annotations = [{ type: "url_citation", url: "https://www.jsonrpc.org/specification", title: "JSON-RPC specification" }];
    return stream([{ type: "response.output_item.done", item: { type: "web_search_call" } }, event]);
  } });
  let timing;
  const result = await api.ask("search", { onTiming: r => { timing = r; } });
  assert.deepEqual(requests[0].tools, [{ type: "web_search" }]);
  assert.match(result, /\[JSON-RPC specification\]\(https:\/\/www.jsonrpc.org\/specification\)/);
  assert.equal(timing.webSearchCount, 1);
  assert.notEqual(api.instructionVersion, new OpenAI({ instructions: "old rules", webSearch: true }).instructionVersion);
  await api.ask("slide", { outputSchema: { type: "object", properties: {}, additionalProperties: false } });
  assert.equal("tools" in requests[1], false);
});

test("APIは画像と構造化出力を送信し、UTF-8分割を処理して差分表示・文脈・usageを引き継ぐ", async () => {
  const requests = [], deltas = [], timing = [], saved = [];
  let acknowledged = 0;
  const api = new OpenAI({ model: "chosen-model", effort: "low", instructions: "standing rules", key: "test-key", fetcher: async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return stream([{ type: "response.output_text.delta", delta: "日本" }, { type: "response.output_text.delta", delta: "語" }, completed("resp_" + requests.length)]);
  } });
  const schema = { type: "object", properties: {}, additionalProperties: false };
  assert.equal(await api.ask("first", { image: "data:image/png;base64,one", images: ["data:image/png;base64,two"], outputSchema: schema,
    onDelta: delta => deltas.push(delta), onInput: () => acknowledged++, onThread: id => saved.push(id), onTiming: record => timing.push(record),
  }), "日本語");
  assert.deepEqual(deltas, ["日本", "語"]);
  assert.deepEqual(saved, [`api:${api.instructionVersion}:resp_1`]);
  assert.equal(acknowledged, 1);
  assert.equal(requests[0].body.input[0].role, "developer");
  assert.equal(requests[0].body.input[1].content.filter(c => c.type === "input_image").length, 2);
  assert.deepEqual(requests[0].body.text.format.schema, schema);
  assert.equal(timing[0].tokens.cachedInputTokens, 5);
  assert.equal(timing[0].status, "completed");
  assert.equal(JSON.stringify(timing).includes("standing rules"), false);
  await api.ask("second", { threadId: saved[0] });
  assert.equal(requests[1].body.previous_response_id, "resp_1");
  assert.equal(requests[1].body.input.length, 1);
  assert.equal(requests[1].body.input[0].role, "user");
  const updated = new OpenAI({ model: "chosen-model", instructions: "updated rules", key: "test-key", fetcher: api.fetcher });
  await updated.ask("third", { threadId: saved[0] });
  assert.equal(requests[2].body.previous_response_id, "resp_1");
  assert.equal(requests[2].body.input[0].content, "updated rules");
});

test("APIキー不足・認証失敗・途中切断は文脈を確定せず、サブスクに逃がさない", async () => {
  await assert.rejects(new OpenAI({ key: "" }).start(), /OPENAI_API_KEY/);
  let saved = false;
  const api = new OpenAI({ key: "test-key", effort: "", fetcher: async () => new Response("private server error", { status: 401 }) });
  await assert.rejects(api.ask("test", { onThread: () => { saved = true; } }), /HTTP 401/);
  assert.equal(saved, false);
  api.fetcher = async (_url, options) => {
    assert.equal("reasoning" in JSON.parse(options.body), false);
    return stream([{ type: "response.output_text.delta", delta: "partial" }]);
  };
  await assert.rejects(api.ask("test", { onThread: () => { saved = true; } }), /回答完了前/);
  assert.equal(saved, false);
});

test("APIの一時的なHTTP失敗は一度だけ再試行し、ユーザー停止では送信を中断する", async () => {
  let calls = 0;
  const api = new OpenAI({ key: "test-key", fetcher: async () => ++calls === 1 ? new Response("busy", { status: 429 }) : stream([completed()]) });
  await api.ask("test");
  assert.equal(calls, 2);
  const abort = new AbortController();
  let saved = false;
  api.fetcher = async (_url, { signal }) => {
    abort.abort();
    signal.throwIfAborted();
  };
  await assert.rejects(api.ask("test", { signal: abort.signal, onThread: () => { saved = true; } }), /回答を停止/);
  assert.equal(saved, false);
});
