import jpeg from "jpeg-js";
import pixelmatch from "pixelmatch";

const decoded = new Map();
export const SCREEN_CHANGE_FRACTION = 0.001;
function decode(image) {
  if (decoded.has(image)) return decoded.get(image);
  const pixels = jpeg.decode(Buffer.from(image.split(",")[1], "base64"), { useTArray: true, maxResolutionInMP: 4, maxMemoryUsageInMB: 128 });
  if (decoded.size >= 8) decoded.delete(decoded.keys().next().value);
  decoded.set(image, pixels);
  return pixels;
}
export function compareScreens(before, after) {
  if (before === after) return { changed: false, fraction: 0 };
  try {
    const a = decode(before), b = decode(after);
    if (a.width !== b.width || a.height !== b.height) return { changed: true, fraction: 1 };
    const pixels = pixelmatch(a.data, b.data, null, a.width, a.height);
    const fraction = pixels / (a.width * a.height);
    return { changed: fraction >= SCREEN_CHANGE_FRACTION, fraction, pixels };
  } catch {
    return { changed: true, unreadable: true };
  }
}
export function screenChanged(before, after) {
  return compareScreens(before, after).changed;
}
export async function selectScreens(store, chatId, current, forceCurrent = false) {
  const started = performance.now();
  const candidates = store.db.prepare("SELECT f.* FROM frames f WHERE f.session=? AND f.image IS NOT NULL AND f.importance IS NOT NULL AND f.id<>? AND NOT EXISTS(SELECT 1 FROM frame_deliveries d WHERE d.chat=? AND d.frame_id=f.id) ORDER BY f.at,f.rowid").all(store.id, current?.id || "", chatId);
  const selected = candidates.map(frame => ({ ...frame, role: "previous-important" })), covered = [];
  const metrics = { candidates: candidates.length + Number(!!current), compared: 0 };
  const delivered = current && store.db.prepare("SELECT 1 FROM frame_deliveries WHERE chat=? AND frame_id=?").get(chatId, current.id);
  if (current?.image && (forceCurrent || !delivered)) selected.push({ ...current, role: forceCurrent ? "requested-current" : "current" });
  const retained = new Set();
  const decision = store.db.prepare("SELECT reference_id FROM screen_decisions WHERE frame_id=? AND duplicate=1");
  const sent = store.db.prepare("SELECT 1 FROM frame_deliveries WHERE chat=? AND frame_id=? AND kind='sent'");
  for (let index = 0; index < selected.length;) {
    const frame = selected[index];
    const duplicate = frame.role !== "requested-current" && decision.get(frame.id);
    if (duplicate && (retained.has(duplicate.reference_id) || sent.get(chatId, duplicate.reference_id))) {
      covered.push(frame);
      selected.splice(index, 1);
    } else {
      retained.add(frame.id);
      index++;
    }
  }
  metrics.elapsedMs = Math.round(performance.now() - started);
  return { selected, covered, metrics };
}
export function recordScreens(store, chatId, plan) {
  const save = store.db.prepare("INSERT OR REPLACE INTO frame_deliveries VALUES(?,?,?)");
  const covered = store.db.prepare("INSERT OR IGNORE INTO frame_deliveries VALUES(?,?,'covered')");
  for (const frame of plan.covered) covered.run(chatId, frame.id);
  for (const frame of plan.selected) save.run(chatId, frame.id, "sent");
}
