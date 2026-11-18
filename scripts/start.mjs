import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { configureCodex } from "./codex-env.mjs";
const root = fileURLToPath(new URL("../", import.meta.url));
configureCodex();
const build = spawn(
  process.execPath,
  ["node_modules/vite/bin/vite.js", "build"],
  { cwd: root, windowsHide: true, stdio: "inherit" },
);
build.on("exit", async (code) => {
  if (code !== 0) process.exit(code || 1);
  await import("../server/index.mjs");
});
