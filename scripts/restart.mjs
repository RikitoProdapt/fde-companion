import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, openSync, closeSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configureCodex } from "./codex-env.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const base = "http://127.0.0.1:4318";
if (process.platform !== "win32") throw new Error("この再起動スクリプトはWindows用です。");
const snapshot = await (await fetch(base + "/api/bootstrap")).json();
if (resolve(snapshot.extensionPath).toLowerCase() !== resolve(root, "extension").toLowerCase()) throw new Error("別のアプリが稼働中です。再起動しません。");
const query = "$listener=Get-NetTCPConnection -LocalPort 4318 -State Listen; $app=Get-CimInstance Win32_Process -Filter ('ProcessId='+$listener.OwningProcess); @{pid=$app.ProcessId;name=$app.Name;command=$app.CommandLine}|ConvertTo-Json -Compress";
const owner = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-Command", query], { windowsHide: true, encoding: "utf8" }));
if (!Number.isInteger(owner.pid) || owner.name !== "node.exe" || !/(server[\\/]index\.mjs|scripts[\\/]start\.mjs|screen-audit-runner\.mjs)/.test(owner.command)) throw new Error("サーバープロセスを確認できませんでした。");
configureCodex();
const resume = { capture: snapshot.state.capture === true, inputSource: snapshot.state.inputSource, selectedTab: snapshot.state.selectedTab };
try { execFileSync("taskkill", ["/PID", String(owner.pid), "/T", "/F"], { windowsHide: true, stdio: "pipe" }); }
catch (error) {
  let running = true;
  try { process.kill(owner.pid, 0); } catch (check) { if (check.code === "ESRCH") running = false; else throw check; }
  if (running) throw error;
}
mkdirSync(join(root, ".cache"), { recursive: true });
const log = openSync(join(root, ".cache/server.log"), "a");
const child = spawn(process.execPath, [join(root, "server/index.mjs")], {
  cwd: root, windowsHide: true, detached: true, stdio: ["ignore", log, log],
  env: { ...process.env, FDE_RESUME_STATE: JSON.stringify(resume) },
});
child.unref(); closeSync(log);
const deadline = Date.now() + 20000;
while (Date.now() < deadline) {
  try {
    const current = await (await fetch(base + "/api/bootstrap")).json();
    if (current.instanceId && current.instanceId !== snapshot.instanceId) {
      console.log("Updated: " + base + " (capture state preserved)");
      process.exit(0);
    }
  } catch { /* Wait for the new listener. */ }
  await new Promise(resolve => setTimeout(resolve, 300));
}
throw new Error("再起動を確認できませんでした。.cache/server.logを確認してください。");
