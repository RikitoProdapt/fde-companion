import cvModule from "@techstark/opencv-js";
import { readFileSync } from "node:fs";
import jpeg from "jpeg-js";
const cv = cvModule instanceof Promise ? await cvModule : cvModule;
if (!cv.Mat)
  await new Promise((resolve) => {
    cv.onRuntimeInitialized = resolve;
  });
const cache = new Map();
const chromeTemplates = JSON.parse(
  readFileSync(new URL("./screen-chrome.json", import.meta.url), "utf8"),
).map((item) => ({
  ...item,
  mat: cv.matFromArray(
    item.height,
    item.width,
    cv.CV_8UC1,
    Buffer.from(item.gray, "base64"),
  ),
}));
function removeChrome(gray, edge) {
  const scores = new cv.Mat();
  try {
    for (const template of chromeTemplates) {
      if (template.height > gray.rows || template.width > gray.cols) continue;
      cv.matchTemplate(gray, template.mat, scores, cv.TM_CCOEFF_NORMED);
      const best = cv.minMaxLoc(scores);
      if (!Number.isFinite(best.maxVal) || best.maxVal < 0.94) continue;
      cv.rectangle(
        edge,
        best.maxLoc,
        new cv.Point(
          best.maxLoc.x + template.width - 1,
          best.maxLoc.y + template.height - 1,
        ),
        new cv.Scalar(0),
        cv.FILLED,
      );
      if (template.kind === "drawing-toolbar") {
        cv.rectangle(
          edge,
          new cv.Point(0, 0),
          new cv.Point(edge.cols - 1, 24),
          new cv.Scalar(0),
          cv.FILLED,
        );
        cv.rectangle(
          edge,
          new cv.Point(0, 0),
          new cv.Point(48, edge.rows - 1),
          new cv.Scalar(0),
          cv.FILLED,
        );
        cv.rectangle(
          edge,
          new cv.Point(0, edge.rows - 20),
          new cv.Point(edge.cols - 1, edge.rows - 1),
          new cv.Scalar(0),
          cv.FILLED,
        );
      }
    }
  } finally {
    scores.delete();
  }
}
const cursorTemplates = JSON.parse(
  readFileSync(new URL("./screen-cursors.json", import.meta.url), "utf8"),
).map((item) =>
  cv.matFromArray(item.height, item.width, cv.CV_8UC1, item.gray),
);
function removeCursors(gray, edge) {
  const scores = new cv.Mat();
  try {
    for (const template of cursorTemplates) {
      if (template.rows > gray.rows || template.cols > gray.cols) continue;
      cv.matchTemplate(gray, template, scores, cv.TM_CCOEFF_NORMED);
      const best = cv.minMaxLoc(scores);
      if (!Number.isFinite(best.maxVal) || best.maxVal < 0.98) continue;
      cv.rectangle(
        edge,
        best.maxLoc,
        new cv.Point(
          best.maxLoc.x + template.cols - 1,
          best.maxLoc.y + template.rows - 1,
        ),
        new cv.Scalar(0),
        cv.FILLED,
      );
    }
  } finally {
    scores.delete();
  }
}
const orb = new cv.ORB();
orb.setMaxFeatures(900);
function image(value) {
  if (cache.has(value)) {
    const item = cache.get(value);
    cache.delete(value);
    cache.set(value, item);
    return item;
  }
  const decoded = jpeg.decode(Buffer.from(value.split(",")[1], "base64"), {
    useTArray: true,
  });
  const raw = cv.matFromImageData(decoded),
    rgb = new cv.Mat(),
    gray = new cv.Mat(),
    edge = new cv.Mat(),
    points = new cv.KeyPointVector(),
    descriptors = new cv.Mat(),
    mask = new cv.Mat();
  const width = Math.min(decoded.width, 800),
    height = Math.round((decoded.height * width) / decoded.width);
  cv.resize(raw, rgb, new cv.Size(width, height), 0, 0, cv.INTER_AREA);
  raw.delete();
  cv.cvtColor(rgb, gray, cv.COLOR_RGBA2GRAY);
  cv.Canny(gray, edge, 35, 100);
  removeCursors(gray, edge);
  removeChrome(gray, edge);
  orb.detectAndCompute(gray, mask, points, descriptors);
  mask.delete();
  const result = { rgb, gray, edge, points, descriptors, width, height };
  if (cache.size >= 12) {
    const key = cache.keys().next().value;
    for (const item of Object.values(cache.get(key)))
      if (item?.delete) item.delete();
    cache.delete(key);
  }
  cache.set(value, result);
  return result;
}
function aligned(a, b, owned, deadline) {
  const result = [{ ...b }];
  if (a.descriptors.empty() || b.descriptors.empty()) return result;
  const matcher = new cv.BFMatcher(cv.NORM_HAMMING, false),
    matches = new cv.DMatchVectorVector();
  owned.push(matcher, matches);
  matcher.knnMatch(a.descriptors, b.descriptors, matches, 2);
  let pairs = [];
  for (let i = 0; i < matches.size(); i++) {
    const list = matches.get(i);
    if (list.size() >= 2) {
      const m = list.get(0),
        n = list.get(1);
      if (m.distance < 0.75 * n.distance) pairs.push(m);
    }
    list.delete();
  }
  for (
    let iteration = 0;
    iteration < 1 && pairs.length >= 12 && performance.now() < deadline;
    iteration++
  ) {
    const src = cv.matFromArray(
      pairs.length,
      1,
      cv.CV_32FC2,
      pairs.flatMap((p) => {
        const q = a.points.get(p.queryIdx).pt;
        return [q.x, q.y];
      }),
    );
    const dst = cv.matFromArray(
      pairs.length,
      1,
      cv.CV_32FC2,
      pairs.flatMap((p) => {
        const q = b.points.get(p.trainIdx).pt;
        return [q.x, q.y];
      }),
    );
    const inliers = new cv.Mat(),
      h = cv.findHomography(src, dst, cv.RANSAC, 2, inliers, 2000, 0.995);
    owned.push(src, dst, inliers, h);
    if (h.empty()) break;
    const count = cv.countNonZero(inliers),
      v = h.data64F;
    if (count < 12) break;
    if (
      v[0] > 0.7 &&
      v[0] < 1.4 &&
      v[4] > 0.7 &&
      v[4] < 1.4 &&
      Math.abs(v[1]) < 0.08 &&
      Math.abs(v[3]) < 0.08 &&
      Math.abs(v[6]) < 0.0001 &&
      Math.abs(v[7]) < 0.0001
    ) {
      const rgb = new cv.Mat(),
        gray = new cv.Mat(),
        edge = new cv.Mat();
      owned.push(rgb, gray, edge);
      cv.warpPerspective(
        b.rgb,
        rgb,
        h,
        new cv.Size(a.width, a.height),
        cv.INTER_LINEAR | cv.WARP_INVERSE_MAP,
        cv.BORDER_CONSTANT,
        new cv.Scalar(0, 0, 0, 0),
      );
      cv.cvtColor(rgb, gray, cv.COLOR_RGBA2GRAY);
      cv.warpPerspective(
        b.edge,
        edge,
        h,
        new cv.Size(a.width, a.height),
        cv.INTER_NEAREST | cv.WARP_INVERSE_MAP,
        cv.BORDER_CONSTANT,
        new cv.Scalar(0),
      );
      result.push({ rgb, gray, edge });
    }
    pairs = pairs.filter((_, i) => !inliers.data[i]);
  }
  return result;
}
function smallMovingPatch(a, b, rect, owned) {
  if (rect.width > 30 || rect.height > 35 || rect.width < 4 || rect.height < 4)
    return false;
  const x = Math.max(0, rect.x - 1),
    y = Math.max(0, rect.y - 1),
    w = Math.min(a.width - x, rect.width + 2),
    h = Math.min(a.height - y, rect.height + 2);
  const patch = a.gray.roi(new cv.Rect(x, y, w, h)),
    scores = new cv.Mat();
  owned.push(patch, scores);
  cv.matchTemplate(b.gray, patch, scores, cv.TM_CCOEFF_NORMED);
  const best = cv.minMaxLoc(scores);
  if (
    best.maxVal < 0.94 ||
    Math.hypot(best.maxLoc.x - x, best.maxLoc.y - y) < 12
  )
    return false;
  const old = a.gray.roi(new cv.Rect(best.maxLoc.x, best.maxLoc.y, w, h)),
    now = b.gray.roi(new cv.Rect(best.maxLoc.x, best.maxLoc.y, w, h));
  owned.push(old, now);
  const delta = new cv.Mat();
  owned.push(delta);
  cv.absdiff(old, now, delta);
  return cv.mean(delta)[0] > 8;
}
export function coverage(before, after, { deadline = Infinity } = {}) {
  if (after.includes(before)) return { covered: true };
  if (!after.length) return { covered: false };
  const owned = [];
  try {
    const a = image(before),
      mask = new cv.Mat(),
      kernel = cv.Mat.ones(3, 3, cv.CV_8U);
    a.edge.copyTo(mask);
    const tolerance = new cv.Mat(
      a.height,
      a.width,
      a.rgb.type(),
      new cv.Scalar(32, 32, 32, 0),
    );
    owned.push(mask, kernel, tolerance);
    const partners = [],
      allAligned = [];
    const accumulate = (target) => {
      const expanded = new cv.Mat(),
        inverse = new cv.Mat(),
        low = new cv.Mat(),
        high = new cv.Mat(),
        colors = new cv.Mat();
      try {
        cv.dilate(target.edge, expanded, kernel);
        cv.erode(target.rgb, low, kernel);
        cv.dilate(target.rgb, high, kernel);
        cv.subtract(low, tolerance, low);
        cv.add(high, tolerance, high);
        cv.inRange(a.rgb, low, high, colors);
        cv.bitwise_and(expanded, colors, expanded);
        cv.bitwise_not(expanded, inverse);
        cv.bitwise_and(mask, inverse, mask);
      } finally {
        for (const item of [expanded, inverse, low, high, colors])
          item.delete();
      }
      allAligned.push(target);
    };
    for (const value of after) {
      if (performance.now() >= deadline)
        return { covered: false, limited: true };
      const b = image(value);
      if (a.width !== b.width || a.height !== b.height) continue;
      partners.push(b);
      if (cv.countNonZero(mask)) accumulate(b);
      else allAligned.push(b);
    }
    if (cv.countNonZero(mask) > 100)
      for (const b of partners) {
        if (performance.now() >= deadline)
          return { covered: false, limited: true };
        for (const target of aligned(a, b, owned, deadline).slice(1))
          accumulate(target);
        if (cv.countNonZero(mask) <= 100) break;
      }
    const labels = new cv.Mat(),
      stats = new cv.Mat(),
      centers = new cv.Mat();
    owned.push(labels, stats, centers);
    const count = cv.connectedComponentsWithStats(
        mask,
        labels,
        stats,
        centers,
        8,
        cv.CV_32S,
      ),
      missing = [];
    for (let i = 1; i < count; i++) {
      if (performance.now() >= deadline)
        return { covered: false, limited: true };
      const base = i * 5,
        [x, y, width, height, area] = stats.data32S.slice(base, base + 5);
      if (area < 4) continue;
      const rect = { x, y, width, height, area };
      if (partners.some((b) => smallMovingPatch(a, b, rect, owned))) continue;
      missing.push(rect);
    }
    if (!missing.length) {
      const glyphLabels = new cv.Mat(),
        glyphStats = new cv.Mat(),
        glyphCenters = new cv.Mat();
      owned.push(glyphLabels, glyphStats, glyphCenters);
      const n = cv.connectedComponentsWithStats(
        a.edge,
        glyphLabels,
        glyphStats,
        glyphCenters,
        8,
        cv.CV_32S,
      );
      for (let i = 1; i < n; i++) {
        if (performance.now() >= deadline)
          return { covered: false, limited: true };
        const [x, y, w, h, area] = glyphStats.data32S.slice(i * 5, i * 5 + 5);
        if (h < 5 || h > 25 || w > 90 || area < 8) continue;
        const left = Math.max(0, x - 3),
          top = Math.max(0, y - 3),
          width = Math.min(a.width - left, w + 6),
          height = Math.min(a.height - top, h + 6);
        const patch = a.rgb.roi(new cv.Rect(left, top, width, height));
        owned.push(patch);
        const consistent = allAligned.some((target) => {
          const targetPatch = target.rgb.roi(
              new cv.Rect(left, top, width, height),
            ),
            score = new cv.Mat();
          try {
            cv.matchTemplate(targetPatch, patch, score, cv.TM_CCOEFF_NORMED);
            return score.data32F[0] >= 0.97;
          } finally {
            targetPatch.delete();
            score.delete();
          }
        });
        if (!consistent) {
          missing.push({
            x,
            y,
            width: w,
            height: h,
            area,
            reason: "changed-mark",
          });
          break;
        }
      }
    }
    return { covered: missing.length === 0, missing };
  } catch (e) {
    return { covered: false, error: String(e) };
  } finally {
    for (const item of owned) if (!item.isDeleted()) item.delete();
  }
}
