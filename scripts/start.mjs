import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
// Codex bundled with VS Code may not be present on the normal Windows PATH.
if (!process.env.CODEX_BIN && process.platform === "win32") {
  const folder = join(homedir(), ".vscode/extensions");
  if (existsSync(folder)) {
    const versions = readdirSync(folder)
      .filter((n) => n.startsWith("openai.chatgpt-"))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of versions) {
      const binary = join(folder, version, "bin/windows-x86_64/codex.exe");
      if (existsSync(binary)) {
        process.env.CODEX_BIN = binary;
        break;
      }
    }
  }
}
const build = spawn(
  process.execPath,
  ["node_modules/vite/bin/vite.js", "build"],
  { cwd: root, windowsHide: true, stdio: "inherit" },
);
build.on("exit", async (code) => {
  if (code !== 0) process.exit(code || 1);
  await import("../server/index.mjs");
});
