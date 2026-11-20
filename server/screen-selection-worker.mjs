import { parentPort } from "node:worker_threads";
import { coverage } from "./screen-coverage.mjs";

const comparisons = new Map();
parentPort.on("message", ({ id, frames, sent, budgetMs = 1200 }) => {
  try {
    const started = performance.now(),
      deadline = started + budgetMs;
    const metrics = {
      candidates: frames.length,
      compared: 0,
      cached: 0,
      deferred: 0,
    };
    const covered = [],
      selected = [];
    const represents = (frame, target) => {
      if (frame.id === target.id || frame.image === target.image) return true;
      if (!frame.scene || frame.scene !== target.scene) return false;
      const key = frame.id + ":" + target.id;
      if (comparisons.has(key)) {
        metrics.cached++;
        return comparisons.get(key);
      }
      if (performance.now() >= deadline) {
        metrics.deferred++;
        return false;
      }
      metrics.compared++;
      const result = coverage(frame.image, [target.image], { deadline });
      if (!result.error && !result.limited) {
        if (comparisons.size >= 2048)
          comparisons.delete(comparisons.keys().next().value);
        comparisons.set(key, result.covered);
      }
      return result.covered;
    };
    const last = frames.at(-1);
    for (let i = frames.length - 1; i >= 0; i--) {
      const frame = frames[i];
      if (
        frame.role === "requested-current" ||
        (i === 0 && frame.scene !== last.scene)
      ) {
        selected.push(frame);
        continue;
      }
      const references = [...selected]
        .reverse()
        .filter((target) => target.scene === frame.scene)
        .slice(0, 2);
      if (!references.length)
        references.push(
          ...sent.filter((target) => target.scene === frame.scene).slice(0, 1),
        );
      if (references.some((target) => represents(frame, target)))
        covered.push(frame.id);
      else selected.push(frame);
    }
    const keep = new Set(selected.map((frame) => frame.id));
    metrics.elapsedMs = Math.round(performance.now() - started);
    parentPort.postMessage({
      id,
      selected: frames
        .filter((frame) => keep.has(frame.id))
        .map((frame) => frame.id),
      covered,
      metrics,
    });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
