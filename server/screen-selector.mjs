import { Worker } from "node:worker_threads";

let worker = null,
  nextId = 0;
const pending = new Map();

export function closeScreenSelector() {
  const previous = worker;
  worker = null;
  for (const job of pending.values()) {
    clearTimeout(job.timer);
    job.reject(new Error("画像選別を終了しました。"));
  }
  pending.clear();
  return previous?.terminate();
}

export function selectRepresentatives(frames, sent, { budgetMs = 1200 } = {}) {
  if (
    !frames.length ||
    (frames.length < 2 && !sent.length) ||
    frames.some(
      (frame) =>
        !Buffer.from(frame.image.split(",")[1] || "", "base64")
          .subarray(0, 2)
          .equals(Buffer.from([255, 216])),
    )
  )
    return Promise.resolve({
      selected: frames.map((frame) => frame.id),
      covered: [],
    });
  if (!worker) {
    const current = (worker = new Worker(
      new URL("./screen-selection-worker.mjs", import.meta.url),
      { execArgv: [] },
    ));
    current.on("message", (result) => {
      const job = pending.get(result.id);
      if (!job) return;
      pending.delete(result.id);
      clearTimeout(job.timer);
      if (result.error) job.reject(new Error(result.error));
      else job.resolve(result);
    });
    current.on("error", (error) => {
      if (worker !== current) return;
      for (const job of pending.values()) {
        clearTimeout(job.timer);
        job.reject(error);
      }
      pending.clear();
      worker = null;
    });
    current.on("exit", () => {
      if (worker === current) closeScreenSelector();
    });
    current.unref();
  }
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => closeScreenSelector(), 5000);
    pending.set(id, { resolve, reject, timer });
    try {
      worker.postMessage({
        id,
        budgetMs,
        frames: frames.map(({ id, image, role, scene }) => ({
          id,
          image,
          role,
          scene,
        })),
        sent: sent.map(({ id, image, scene }) => ({ id, image, scene })),
      });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error);
    }
  });
}
