// Repair only table-shaped lines whose row boundaries were flattened. Never
// rewrite fenced code or ordinary text containing pipes.
export function normalizeMarkdown(text: string): string {
  // Convert LaTeX delimiters before Markdown consumes their backslashes.
  // Fenced and inline code are matched first and kept verbatim.
  text = text.replace(
    /^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)[\s\S]*?(?:^ {0,3}\1[ \t]*(?=\n|$)|$(?![\s\S]))|(`+)[\s\S]*?\2|\\\[([\s\S]*?)\\\]|\\\(([\s\S]*?)\\\)/gm,
    (source, fence, inline, display, math) => fence || inline ? source : display !== undefined ? `\n\n$$\n${display.trim()}\n$$\n\n` : `$${math}$`,
  );
  let fence: string | null = null;
  return text
    .split(/\r?\n/)
    .map((line) => {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (marker) {
        const kind = marker[1][0];
        fence = fence === kind ? null : fence || kind;
        return line;
      }
      if (
        fence ||
        !/^\s*\\?\|/.test(line) ||
        !/\|\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|/.test(line)
      )
        return line;
      return line
        .replace(/^(\s*)\\\|/, "$1|")
        .replace(/\|[ \t]+(?=\\?\|)/g, "|\n")
        .replace(/^\\\|/gm, "|");
    })
    .join("\n");
}
