import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";

export class Speech {
  constructor(root) { this.root = root; }
  async start() {
    if (this.ready) return;
    if (this.starting) return this.starting;
    const python = join(this.root, ".cache/speech-venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    const model = join(this.root, "data/speech-small.en");
    if (!existsSync(python) || !existsSync(join(model, "model.bin")))
      throw new Error("音声認識の初期設定が必要です。npm run setup:speech を実行してください。");
    this.starting = new Promise((resolve, reject) => {
      this.child = spawn(python, ["-u", join(this.root, "server/speech.py"), model], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      const startupTimer = setTimeout(() => this.child.kill(), 60000);
      const fail = () => {
        clearTimeout(startupTimer);
        this.ready = false;
        this.starting = null;
        const error = new Error("ローカル音声認識が停止しました。開始し直してください。");
        reject(error);
        this.pending?.reject(error);
        this.pending = null;
      };
      this.child.once("error", fail);
      this.child.once("exit", fail);
      this.child.stdin.on("error", fail);
      this.child.stderr.on("data", () => {});
      createInterface({ input: this.child.stdout }).on("line", line => {
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message.ready) { clearTimeout(startupTimer); this.ready = true; resolve(); return; }
        const pending = this.pending;
        this.pending = null;
        if (message.error) pending?.reject(new Error("音声認識に失敗しました。開始し直してください。"));
        else pending?.resolve(message.text, message.timing);
      });
    });
    return this.starting;
  }
  async transcribe(pcm, overlap, onTiming) {
    const started = performance.now();
    await this.start();
    const readyAt = performance.now();
    if (this.pending) throw new Error("音声認識が処理中です。");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.child.kill(), 60000);
      this.pending = { resolve: (text, timing) => {
        clearTimeout(timer);
        onTiming?.({ ...timing, modelReadyWaitMs: Math.round(readyAt - started), speechRoundTripMs: Math.round(performance.now() - started) });
        resolve(text);
      }, reject: error => { clearTimeout(timer); reject(error); } };
      this.child.stdin.write(JSON.stringify({ pcm, overlap }) + "\n");
    });
  }
  close() { this.child?.kill(); }
}
