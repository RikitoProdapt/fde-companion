import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export function configureCodex() {
  if (process.env.CODEX_BIN || process.platform !== "win32") return;
  const folder = join(homedir(), ".vscode/extensions");
  if (!existsSync(folder)) return;
  const versions = readdirSync(folder).filter(name => name.startsWith("openai.chatgpt-"))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const version of versions) {
    const binary = join(folder, version, "bin/windows-x86_64/codex.exe");
    if (existsSync(binary)) { process.env.CODEX_BIN = binary; return; }
  }
}
