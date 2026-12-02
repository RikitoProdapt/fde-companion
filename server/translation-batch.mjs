export const CAPTION_SEPARATOR = "<<<CAPTION>>>";

export function translationSource(row) {
  if (!row.source_key?.startsWith("mic:")) return row.text;
  const words = [...row.text.matchAll(/\S+/g)], removals = [];
  for (let start = 0; start < words.length; start++) {
    for (let size = 3; size <= 20 && start + size * 3 <= words.length; size++) {
      let end = start + size;
      while (end < words.length && words[end][0].toLowerCase() === words[start + (end - start) % size][0].toLowerCase()) end++;
      const repeats = Math.floor((end - start) / size);
      if (repeats < 3) continue;
      const last = start + size * repeats - 1;
      removals.push([words[start + size].index, words[last].index + words[last][0].length]);
      start = last;
      break;
    }
  }
  let text = row.text;
  for (const [start, end] of removals.reverse()) text = text.slice(0, start) + text.slice(end);
  return removals.length ? text.replace(/\s+/g, " ").trim() : text;
}

export function selectTranslationBatch(rows, single = false) {
  const ordered = [...rows].sort((a, b) => b.id - a.id);
  if (single || !ordered[0]?.source_key?.startsWith("mic:")) return ordered.slice(0, 1);
  const latest = ordered.filter(row => row.source_key?.startsWith("mic:")).slice(0, 3);
  if (latest.some(row => row.text.includes(CAPTION_SEPARATOR))) return latest.slice(0, 1);
  return latest.sort((a, b) => a.id - b.id);
}

export function translationText(captions) {
  return captions.map(translationSource).join("\n" + CAPTION_SEPARATOR + "\n");
}

export function parseTranslations(captions, result) {
  const text = typeof result === "string" ? result.trim() : "";
  const parts = captions.length === 1 ? [text] : text.split(CAPTION_SEPARATOR).map(part => part.trim());
  if (parts.length !== captions.length || parts.some((part, index) => !part || part.length > Math.max(256, captions[index].text.length * 3))) {
    throw Object.assign(new Error("翻訳の件数または長さが原文と一致しません。"), { code: captions.length > 1 ? "TRANSLATION_BATCH_INVALID" : "TRANSLATION_INVALID" });
  }
  return captions.map((row, index) => ({ id: row.id, translation: parts[index] }));
}
