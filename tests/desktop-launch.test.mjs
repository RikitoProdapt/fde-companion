import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

test("デスクトップ起動は同時クリックと起動済みでサーバーを増やさず、別アプリを開かない", { skip: process.platform !== "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "fde launcher "));
  const scripts = join(root, "scripts");
  mkdirSync(scripts);
  const launcher = join(scripts, "desktop-launch.ps1");
  writeFileSync(launcher, readFileSync(new URL("../scripts/desktop-launch.ps1", import.meta.url), "utf8")
    .replaceAll("4318", "44320").replace("Local\\FDETraningCompanion.Launch", "Local\\FDELauncherTest." + process.pid));
  writeFileSync(join(scripts, "desktop-server.mjs"), `
    import http from 'node:http';
    import fs from 'node:fs';
    import path from 'node:path';
    const root = process.cwd();
    fs.appendFileSync('launches.txt', 'started\\n');
    const server = http.createServer((req,res) => {
      res.setHeader('Content-Type','application/json');
      const wrong = fs.existsSync('wrong-app');
      res.end(JSON.stringify({extensionPath: path.join(root, wrong ? 'different' : 'extension')}));
    });
    server.listen(44320,'127.0.0.1', () => fs.writeFileSync('server-pid', String(process.pid)));
  `);
  const launch = () => new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcher, "-NodePath", process.execPath, "-NoBrowser"], { windowsHide: true, stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", resolve);
  });
  try {
    assert.deepEqual(await Promise.all([launch(), launch()]), [0, 0]);
    assert.equal(await launch(), 0);
    assert.equal(readFileSync(join(root, "launches.txt"), "utf8"), "started\n");
    writeFileSync(join(root, "wrong-app"), "");
    assert.equal(await launch(), 1);
    assert.equal(readFileSync(join(root, "launches.txt"), "utf8"), "started\n");
  } finally {
    try { process.kill(Number(readFileSync(join(root, "server-pid"), "utf8"))); } catch (error) { if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error; }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
