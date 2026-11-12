import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { normalizeMarkdown } from "../src/markdown.ts";

test("報告された一行の表を8行のHTMLテーブルとして表示し、コード内の記法は保持する", () => {
  const source =
    String.raw`\| 段階 | 内容 | |---|---| | Thought | 合計を出すには、まずプランの月額料金が必要 | | Action | 料金表を調べるツールを呼ぶ | | Observation | 月額料金は4,800円と分かる | | Thought | ローミング代を加算する必要がある | | Action | 計算ツールで ` +
    "`4,800＋2×500`" +
    ` を計算 | | Observation | 結果は5,800円 | | 最終回答 | 合計は5,800円です |`;
  const html = renderToStaticMarkup(
    React.createElement(
      Markdown,
      { remarkPlugins: [remarkGfm] },
      normalizeMarkdown(source),
    ),
  );
  assert.match(html, /<table>/);
  assert.equal((html.match(/<tr>/g) || []).length, 8);
  assert.match(html, /<th>段階<\/th>/);
  assert.match(html, /<code>4,800＋2×500<\/code>/);
  const code = "```text\n" + source + "\n```";
  assert.equal(normalizeMarkdown(code), code);
});
