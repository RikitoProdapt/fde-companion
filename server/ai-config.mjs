import { Codex } from "./codex.mjs";
import { OpenAI } from "./openai.mjs";
import { LECTURE_INSTRUCTIONS, TRANSLATION_INSTRUCTIONS } from "./prompts.mjs";

export function createAI(role, cwd, env = process.env) {
  const provider = env.FDE_AI_PROVIDER || "codex";
  if (!["codex", "openai"].includes(provider)) throw new Error("FDE_AI_PROVIDERはcodexまたはopenaiを指定してください。");
  const translation = role === "translation";
  const prefix = translation ? "FDE_TRANSLATION" : "FDE_QUESTION";
  const options = {
    cwd, model: env[prefix + "_MODEL"] || (translation ? "gpt-6-luna" : "gpt-6.1-sol"),
    effort: env[prefix + "_EFFORT"] ?? (translation ? "low" : "medium"),
    instructions: translation ? TRANSLATION_INSTRUCTIONS : LECTURE_INSTRUCTIONS,
    reuseThread: true, autoCompactTokenLimit: translation ? 96000 : 400000,
  };
  return provider === "openai" ? new OpenAI({ ...options, key: env.OPENAI_API_KEY }) : new Codex(options);
}
