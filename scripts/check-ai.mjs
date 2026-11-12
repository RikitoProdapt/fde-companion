import { Codex } from "../server/codex.mjs";
import { fileURLToPath } from "node:url";
const ai = new Codex({
  cwd: fileURLToPath(new URL("../data/ai-workspace", import.meta.url)),
});
try {
  await ai.start();
  console.log("Authentication:", ai.status.auth, "Model:", ai.status.model);
  const result = await ai.ask(
    "これは接続テストです。日本語で「接続できました」とだけ答えてください。",
  );
  console.log(result);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  ai.close();
}
