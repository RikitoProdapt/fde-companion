import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { createApp } from "./app.mjs";
const root = fileURLToPath(new URL("../", import.meta.url));
const envFile = new URL("../.env", import.meta.url);
if (existsSync(envFile)) loadEnvFile(fileURLToPath(envFile));
const application = await createApp({
  root,
  dev: process.argv.includes("--dev"),
  resume: process.env.FDE_RESUME_STATE
    ? JSON.parse(process.env.FDE_RESUME_STATE)
    : {},
});
application.http.once("error", (error) => {
  console.error(
    error.code === "EADDRINUSE"
      ? "ポート4318は使用中です。http://127.0.0.1:4318 を開いてください。"
      : error.message,
  );
  process.exit(1);
});
application.http.listen(4318, "127.0.0.1", () => {
  console.log("FDE Traning Companion → http://127.0.0.1:4318");
  application.startAi();
});
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, async () => {
    await application.close();
    process.exit(0);
  });
