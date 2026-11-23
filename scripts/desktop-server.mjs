import { existsSync } from "node:fs";
import { configureCodex } from "./codex-env.mjs";

configureCodex();
if (existsSync(new URL("../dist/index.html", import.meta.url))) {
  await import("../server/index.mjs");
} else {
  await import("./start.mjs");
}
