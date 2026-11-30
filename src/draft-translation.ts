type Caption = { id: number; text: string; translation: string | null };
type Translator = { translate(text: string): Promise<string>; destroy(): void };
type TranslatorAPI = {
  create(options: { sourceLanguage: string; targetLanguage: string }): Promise<Translator>;
};
export type DraftStatus = "idle" | "loading" | "ready" | "activation" | "unavailable" | "error";

export class DraftTranslations {
  status: DraftStatus = "idle";
  private api: TranslatorAPI | undefined;
  private notify: () => void;
  private translator: Translator | null = null;
  private creating: Promise<void> | null = null;
  private scope = "";
  private current = new Map<number, Caption>();
  private pending = new Map<number, string>();
  private values = new Map<number, { source: string; text: string; final?: boolean }>();
  private running = false;
  private disposed = false;

  constructor(api: TranslatorAPI | undefined, notify: () => void) {
    this.api = api;
    this.notify = notify;
    if (!api) this.status = "unavailable";
  }

  get(id: number, source: string) {
    const value = this.values.get(id);
    return value?.source === source && !value.final ? value.text : null;
  }

  display(scope: string, id: number) {
    return scope === this.scope ? this.values.get(id)?.text || null : null;
  }

  update(scope: string, captions: Caption[]) {
    if (this.disposed) return;
    if (this.scope !== scope) {
      this.scope = scope;
      this.values.clear();
      this.pending.clear();
    }
    this.current = new Map(captions.map(caption => [caption.id, caption]));
    for (const id of this.values.keys()) if (!this.current.has(id)) this.values.delete(id);
    for (const id of this.pending.keys()) if (!this.current.has(id) || this.current.get(id)?.translation) this.pending.delete(id);
    for (const caption of captions) {
      if (caption.translation) this.values.set(caption.id, { source: caption.text, text: caption.translation, final: true });
      if (!caption.translation && !this.get(caption.id, caption.text)) this.pending.set(caption.id, caption.text);
    }
    if (this.pending.size && this.status === "idle") void this.prepare();
    else void this.run();
  }

  prepare(): Promise<void> {
    if (this.disposed || !this.api || this.translator) return Promise.resolve();
    if (this.creating) return this.creating;
    this.status = "loading";
    this.notify();
    this.creating = this.api.create({ sourceLanguage: "en", targetLanguage: "ja" }).then(translator => {
      if (this.disposed) { translator.destroy(); return; }
      this.translator = translator;
      this.status = "ready";
      this.notify();
      void this.run();
    }).catch(error => {
      if (this.disposed) return;
      this.status = error?.name === "NotAllowedError" ? "activation" : error?.name === "NotSupportedError" ? "unavailable" : "error";
      this.notify();
    }).finally(() => { this.creating = null; });
    return this.creating;
  }

  private async run() {
    if (this.running || !this.translator || this.disposed) return;
    this.running = true;
    try {
      while (!this.disposed && this.pending.size) {
        const id = Math.max(...this.pending.keys());
        const source = this.pending.get(id)!;
        const scope = this.scope;
        const text = await this.translator.translate(source);
        if (scope === this.scope && this.pending.get(id) === source) this.pending.delete(id);
        const current = this.current.get(id);
        if (!this.disposed && scope === this.scope && current?.text === source && !current.translation) {
          this.values.set(id, { source, text });
          this.notify();
        }
      }
    } catch {
      if (!this.disposed) {
        this.translator.destroy();
        this.translator = null;
        this.status = "error";
        this.notify();
      }
    } finally { this.running = false; }
  }

  dispose() {
    this.disposed = true;
    this.pending.clear();
    this.values.clear();
    this.translator?.destroy();
  }
}

export const chromeTranslatorAPI = () => (globalThis as typeof globalThis & { Translator?: TranslatorAPI }).Translator;
