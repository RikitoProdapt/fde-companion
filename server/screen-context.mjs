import jpeg from "jpeg-js";
import { selectRepresentatives } from "./screen-selector.mjs";
const decoded = new Map();
function decode(image) {
  if (decoded.has(image)) return decoded.get(image);
  const pixels = jpeg.decode(Buffer.from(image.split(",")[1], "base64"), { useTArray: true, maxResolutionInMP: 4, maxMemoryUsageInMB: 128 });
  if (decoded.size >= 4) decoded.delete(decoded.keys().next().value);
  decoded.set(image, pixels);
  return pixels;
}

// Compare locally only when preparing an AI request, never on every capture.
// Keep colored annotations and uncertain changes; suppress only small neutral
// cursor-sized differences and small changes at the outer UI edges.
export function screenChanged(before, after) {
  if (before === after) return false;
  try {
    const a = decode(before), b = decode(after);
    if (a.width !== b.width || a.height !== b.height) return true;
    const { width: w, height: h } = a, mask = new Uint8Array(w * h);
    let count = 0, colored = 0;
    const edgeTop = Math.round(h * 0.04), edgeBottom = Math.round(h * 0.96);
    for (let p = 0; p < mask.length; p++) {
      const i = p * 4;
      if (Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2])) < 32) continue;
      mask[p] = 1;
      const y = Math.floor(p / w);
      if (y >= edgeTop && y < edgeBottom) {
        if (++count > 600) return true;
        const color = Math.max(b.data[i], b.data[i + 1], b.data[i + 2]) - Math.min(b.data[i], b.data[i + 1], b.data[i + 2]);
        const oldColor = Math.max(a.data[i], a.data[i + 1], a.data[i + 2]) - Math.min(a.data[i], a.data[i + 1], a.data[i + 2]);
        if (Math.max(color, oldColor) > 48) colored++;
      }
    }
    const queue = new Int32Array(mask.length);
    if (colored >= 8 && colored > count * 0.35) return true;
    const cursors = [];
    for (let p = 0; p < mask.length; p++) {
      if (!mask[p]) continue;
      let read = 0, write = 1, left = w, right = 0, top = h, bottom = 0, ink = 0;
      queue[0] = p; mask[p] = 0;
      while (read < write) {
        const pos = queue[read++], x = pos % w, y = Math.floor(pos / w);
        const i = pos * 4;
        if (Math.max(b.data[i], b.data[i + 1], b.data[i + 2]) - Math.min(b.data[i], b.data[i + 1], b.data[i + 2]) > 48) ink++;
        left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
        for (const next of [x > 0 ? pos - 1 : -1, x + 1 < w ? pos + 1 : -1, pos - w, pos + w]) {
          if (next >= 0 && next < mask.length && mask[next]) { mask[next] = 0; queue[write++] = next; }
        }
      }
      const width = right - left + 1, height = bottom - top + 1;
      if ((bottom < edgeTop || top >= edgeBottom) && width <= 100 && height <= 28 && write <= 500) continue;
      if (width <= 3 && height <= 3 && write <= 8 && !ink) continue;
      if (width > 28 || height > 40 || write > 260 || cursors.length >= 4) return true;
      cursors.push({ width, height, pixels: write });
    }
    if (!cursors.length) return false;
    if (cursors.length === 1 && cursors[0].width <= 4 && cursors[0].height <= 32 && cursors[0].pixels <= 100) return false;
    if (cursors.length === 2 && Math.abs(cursors[0].width - cursors[1].width) <= 3 && Math.abs(cursors[0].height - cursors[1].height) <= 3) return false;
    return true;
  } catch {
    return true; // An unreadable comparison must not silently discard a screen.
  }
}

export async function selectScreens(store, chatId, current, forceCurrent = false) {
  const reference = frame => store.db.prepare("SELECT f.* FROM frames f JOIN frame_deliveries d ON d.frame_id=f.id WHERE d.chat=? AND d.kind='sent' AND f.session=? AND f.image IS NOT NULL AND f.scene IS ? ORDER BY f.at DESC,f.rowid DESC LIMIT 1").get(chatId, store.id, frame.scene)
    || store.db.prepare("SELECT * FROM frames WHERE id=? AND session=? AND image IS NOT NULL").get(store.meta("frame:" + chatId) || "", store.id);
  const candidates = store.db.prepare("SELECT f.* FROM frames f WHERE f.session=? AND f.image IS NOT NULL AND f.importance IS NOT NULL AND f.id<>? AND NOT EXISTS(SELECT 1 FROM frame_deliveries d WHERE d.chat=? AND d.frame_id=f.id) ORDER BY f.at,f.rowid").all(store.id, current?.id || "", chatId);
  const selected = [], covered = [];
  for (const [frame, role] of [...candidates.map(frame => [frame, "previous-important"]), [current, forceCurrent ? "requested-current" : "current"]]) {
    if (!frame?.image) continue;
    const previous = selected.findLast(item => item.scene === frame.scene) || reference(frame);
    if (role !== "requested-current" && previous?.image === frame.image) covered.push(frame);
    else selected.push({ ...frame, role });
  }
  const sent = store.db.prepare("SELECT f.id,f.image,f.scene FROM frames f JOIN frame_deliveries d ON d.frame_id=f.id WHERE d.chat=? AND d.kind='sent' AND f.session=? AND f.image IS NOT NULL ORDER BY f.at DESC,f.rowid DESC LIMIT 4").all(chatId, store.id);
  try {
    const result = await selectRepresentatives(selected, sent);
    const keep = new Set(result.selected), replaced = new Set(result.covered);
    return { selected: selected.filter(frame => keep.has(frame.id)), covered: [...covered, ...selected.filter(frame => replaced.has(frame.id))], metrics: result.metrics };
  } catch (error) {
    console.warn("画像選別に失敗したため候補を保持します:", error.message);
    return { selected, covered };
  }
}

export function recordScreens(store, chatId, plan) {
  const save = store.db.prepare("INSERT OR REPLACE INTO frame_deliveries VALUES(?,?,?)");
  const covered = store.db.prepare("INSERT OR IGNORE INTO frame_deliveries VALUES(?,?,'covered')");
  for (const frame of plan.covered) covered.run(chatId, frame.id);
  for (const frame of plan.selected) save.run(chatId, frame.id, "sent");
}
