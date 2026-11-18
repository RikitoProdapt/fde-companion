import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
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

test("LaTeXの式を描画し、コード・通常の配列・未完の式は壊さない", () => {
  const source = String.raw`使う式は、 \[ \cos\theta=\frac{A\cdot B}{\|A\|\|B\|} \]
今は分子の**内積**です。\(A\cdot B\)
\[
A\cdot B=(0.8\times0.7)+(0.6\times0.7)=0.98
\]
標準記法も $x^2$ と

$$
\sqrt{2}
$$`;
  const html = renderToStaticMarkup(React.createElement(Markdown, {
    remarkPlugins: [remarkGfm, remarkMath], rehypePlugins: [rehypeKatex],
  }, normalizeMarkdown(source)));
  assert.equal((html.match(/class="katex-display"/g) || []).length, 3);
  assert.equal((html.match(/class="katex"/g) || []).length, 5);
  assert.doesNotMatch(html, /katex-error/);
  assert.match(html, /<strong>内積<\/strong>/);
  for (const code of [String.raw`\[x\]`, String.raw`\(x\)`, '$x$']) {
    for (const wrapped of ['`' + code + '`', '```text\n' + code + '\n```', '~~~\n' + code + '\n~~~', '```text\n' + code])
      assert.equal(normalizeMarkdown(wrapped), wrapped);
  }
  assert.equal(normalizeMarkdown('[0.8, 0.6]'), '[0.8, 0.6]');
  assert.equal(normalizeMarkdown(String.raw`\[\frac{A`), String.raw`\[\frac{A`);
});
