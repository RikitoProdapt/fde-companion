import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { configureCodex } from "../scripts/codex-env.mjs";

test("npm版Codexの実行ファイルを検出し、未導入と明示設定も扱う", { skip: process.platform !== "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "fde npm codex "));
  const previous = process.env.CODEX_BIN;
  const target = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const binary = join(root, "node_modules/@openai/codex/node_modules/@openai", "codex-win32-" + process.arch, "vendor", target, "bin/codex.exe");
  try {
    delete process.env.CODEX_BIN;
    configureCodex({ home: root, searchPath: root });
    assert.equal(process.env.CODEX_BIN, undefined);
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, "test fixture");
    configureCodex({ home: root, searchPath: root });
    assert.equal(process.env.CODEX_BIN, binary);
    process.env.CODEX_BIN = "explicit-codex.exe";
    configureCodex({ home: root, searchPath: root });
    assert.equal(process.env.CODEX_BIN, "explicit-codex.exe");
  } finally {
    if (previous === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
