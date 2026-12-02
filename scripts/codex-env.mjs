import { existsSync, readdirSync } from "node:fs";
import { join, delimiter } from "node:path";
import { homedir } from "node:os";

export function configureCodex({ home = homedir(), searchPath = process.env.PATH || "" } = {}) {
  if (process.env.CODEX_BIN || process.platform !== "win32") return;
  const target = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const platformPackage = "codex-win32-" + process.arch;
  for (const directory of searchPath.split(delimiter).filter(Boolean)) {
    const packages = join(directory.replace(/^"|"$/g, ""), "node_modules", "@openai");
    const vendors = [
      join(packages, "codex", "node_modules", "@openai", platformPackage, "vendor"),
      join(packages, platformPackage, "vendor"),
      join(packages, "codex", "vendor"),
    ];
    for (const vendor of vendors) {
      const binary = join(vendor, target, "bin", "codex.exe");
      if (existsSync(binary)) { process.env.CODEX_BIN = binary; return; }
    }
  }
  const folder = join(home, ".vscode/extensions");
  if (!existsSync(folder)) return;
  const versions = readdirSync(folder).filter(name => name.startsWith("openai.chatgpt-"))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const version of versions) {
    const binary = join(folder, version, "bin/windows-x86_64/codex.exe");
    if (existsSync(binary)) { process.env.CODEX_BIN = binary; return; }
  }
}
