import { createWorker, PSM } from "tesseract.js";
import { join } from "node:path";
export class Ocr {
  constructor(root) {
    this.root = root;
    this.worker = null;
    this.queue = Promise.resolve();
  }
  recognize(dataUrl) {
    const task = this.queue.then(async () => {
      this.worker ??= createWorker("eng", 1, {
        langPath: join(
          this.root,
          "node_modules/@tesseract.js-data/eng/4.0.0_best_int",
        ),
        cachePath: join(this.root, "data"),
        gzip: true,
      });
      const worker = await this.worker;
      const buffer = Buffer.from(dataUrl.split(",")[1], "base64");
      // AUTO separates slides and sidebars instead of forcing them into one text block.
      await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
      const { data } = await worker.recognize(buffer);
      return data.text.trim();
    });
    this.queue = task.catch(() => {
      this.worker = null;
    });
    return task;
  }
  async close() {
    await this.queue;
    if (this.worker) await (await this.worker).terminate();
  }
}
