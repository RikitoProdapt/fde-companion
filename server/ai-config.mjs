import { Codex } from "./codex.mjs";
import { OpenAI } from "./openai.mjs";
import { LECTURE_INSTRUCTIONS, TRANSLATION_INSTRUCTIONS, SCREEN_DEDUP_INSTRUCTION } from "./prompts.mjs";

export function createAI(role, cwd, env = process.env) {
  const screen = role === "screen";
  const provider = (screen && env.FDE_SCREEN_DEDUP_PROVIDER) || env.FDE_AI_PROVIDER || "codex";
  if (!["codex", "openai"].includes(provider)) throw new Error("FDE_AI_PROVIDERはcodexまたはopenaiを指定してください。");
  const translation = role === "translation";
  const prefix = screen ? "FDE_SCREEN_DEDUP" : translation ? "FDE_TRANSLATION" : "FDE_QUESTION";
  const options = {
    cwd, model: env[prefix + "_MODEL"] || (screen && env.FDE_QUESTION_MODEL) || (translation ? "gpt-6-luna" : "gpt-6.1-sol"),
    effort: env[prefix + "_EFFORT"] ?? (translation || screen ? "low" : "medium"),
    instructions: screen ? SCREEN_DEDUP_INSTRUCTION : translation ? TRANSLATION_INSTRUCTIONS : LECTURE_INSTRUCTIONS,
    webSearch: !screen && !translation,
    reuseThread: !screen, autoCompactTokenLimit: screen ? undefined : translation ? 96000 : 400000,
  };
  return provider === "openai" ? new OpenAI({ ...options, key: env.OPENAI_API_KEY, store: !screen, imageDetail: screen ? "low" : "auto", maxOutputTokens: screen ? 4000 : undefined }) : new Codex(options);
}
