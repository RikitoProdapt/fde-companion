// Repair only table-shaped lines whose row boundaries were flattened. Never
// rewrite fenced code or ordinary text containing pipes.
export function normalizeMarkdown(text: string): string {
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
