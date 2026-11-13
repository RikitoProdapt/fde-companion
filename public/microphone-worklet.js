class MicrophoneBuffer extends AudioWorkletProcessor {
  constructor() { super(); this.samples = new Float32Array(128000); this.offset = 0; this.overlap = 0; this.at = 0;
    this.port.onmessage = e => { if (e.data === "flush" && this.offset > this.overlap * 16000) this.emit(false); };
  }
  emit(keep) {
    const samples = this.samples.slice(0, this.offset);
    this.port.postMessage({ samples, overlap: this.overlap, at: this.at }, [samples.buffer]);
    if (keep) { this.samples.copyWithin(0, this.offset - 16000, this.offset); this.offset = 16000; this.overlap = 1; }
    else { this.offset = 0; this.overlap = 0; }
    this.at = currentTime - this.overlap;
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    if (!this.offset) this.at = currentTime;
    for (const sample of input) {
      this.samples[this.offset++] = sample;
      if (this.offset === this.samples.length) this.emit(true);
    }
    return true;
  }
}
registerProcessor("microphone-buffer", MicrophoneBuffer);
