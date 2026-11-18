export function exportEnglishStock(items) {
  const lines = ["# 英語ストック", ""];
  let lecture = null;
  for (const item of items) {
    if (lecture !== item.session) {
      lecture = item.session;
      lines.push(`## ${item.lectureTitle.replace(/[\r\n]+/g, " ")}`, "");
    }
    const at = new Date(item.created).toLocaleString("ja-JP", { timeZone: "Asia/Kolkata", hour12: false });
    lines.push(`### ${at}`, "", ...item.text.split(/\r?\n/).map(line => "> " + line), "");
  }
  if (!items.length) lines.push("保存された項目はありません。", "");
  return lines.join("\n");
}
