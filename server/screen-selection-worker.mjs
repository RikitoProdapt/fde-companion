import { parentPort } from "node:worker_threads";
import { coverage } from "./screen-coverage.mjs";

parentPort.on("message", ({ id, frames, sent }) => {
  try {
    const existing = frames.filter(
      (frame) =>
        frame === frames.at(-1) &&
        frame.role !== "requested-current" &&
        sent.length &&
        coverage(
          frame.image,
          sent.slice(0, 1).map((item) => item.image),
        ).covered,
    );
    const covered = existing.map((frame) => frame.id);
    frames = frames.filter((frame) => !covered.includes(frame.id));
    const anchors = new Set([frames.at(-1)?.id]);
    if (frames[0]?.scene !== frames.at(-1)?.scene) anchors.add(frames[0]?.id);
    const selected = frames.filter(
      (frame) => anchors.has(frame.id) || frame.role === "requested-current",
    );
    const references = (frame) =>
      [...selected, ...sent]
        .filter((item) => item.id !== frame.id)
        .slice(0, 8)
        .map((item) => item.image);
    for (let i = frames.length - 1; i >= 0; i--) {
      const frame = frames[i];
      if (anchors.has(frame.id) || frame.role === "requested-current") continue;
      if (coverage(frame.image, references(frame)).covered)
        covered.push(frame.id);
      else selected.push(frame);
    }
    for (const frame of [...selected]) {
      if (
        !anchors.has(frame.id) &&
        frame.role !== "requested-current" &&
        coverage(frame.image, references(frame)).covered
      ) {
        selected.splice(selected.indexOf(frame), 1);
        covered.push(frame.id);
      }
    }
    const keep = new Set(selected.map((frame) => frame.id));
    parentPort.postMessage({
      id,
      selected: frames
        .filter((frame) => keep.has(frame.id))
        .map((frame) => frame.id),
      covered,
    });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
