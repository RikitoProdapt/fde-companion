import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
const root = fileURLToPath(new URL("../", import.meta.url));
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", windowsHide: true });
  if (result.error || result.status !== 0) throw result.error || new Error("音声認識のセットアップに失敗しました。");
}
run("python", ["-m", "pip", "install", "uv"]);
run("python", ["-m", "uv", "venv", "--python", "3.12", ".cache/speech-venv", "--allow-existing"]);
const python = join(root, ".cache/speech-venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
run("python", ["-m", "uv", "pip", "install", "--python", python, "faster-whisper==1.2.1", "av==16.0.1"]);
run(python, ["-c", "from huggingface_hub import snapshot_download; snapshot_download('Systran/faster-whisper-small.en', local_dir='data/speech-small.en')"]);
