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
  const sent = store.db.prepare("SELECT f.* FROM frames f JOIN frame_deliveries d ON d.frame_id=f.id WHERE d.chat=? AND d.kind='sent' AND f.session=? AND f.image IS NOT NULL ORDER BY f.at DESC,f.rowid DESC LIMIT 1").get(chatId, store.id)
    || store.db.prepare("SELECT * FROM frames WHERE id=? AND session=? AND image IS NOT NULL").get(store.meta("frame:" + chatId) || "", store.id);
  const candidates = store.db.prepare("SELECT f.* FROM frames f WHERE f.session=? AND f.image IS NOT NULL AND f.importance IS NOT NULL AND f.id<>? AND NOT EXISTS(SELECT 1 FROM frame_deliveries d WHERE d.chat=? AND d.frame_id=f.id) ORDER BY f.at,f.rowid").all(store.id, current?.id || "", chatId);
  const selected = [], covered = [];
  const metrics = { candidates: candidates.length + Number(!!current), compared: 0 };
  for (const [frame, role] of [...candidates.map(frame => [frame, "previous-important"]), [current, forceCurrent ? "requested-current" : "current"]]) {
    if (!frame?.image) continue;
    const references = [selected.at(-1), sent].filter(Boolean);
    const duplicate = role !== "requested-current" && references.some(reference => {
      metrics.compared++;
      return !screenChanged(reference.image, frame.image);
    });
    if (duplicate) covered.push(frame);
    else selected.push({ ...frame, role });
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
