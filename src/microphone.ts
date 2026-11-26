type Chunk = { samples: Float32Array; overlap: number; at: number };
export async function openMicrophone(send: (chunk: { pcm: string; overlap: number; at: number; sequence: number; clientQueueMs: number; pendingChunks: number }) => Promise<void>, onError: (error: Error) => void) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true }, video: false });
  let context: AudioContext | undefined;
  let stopped = false, sequence = 0, queued = 0, queue = Promise.resolve();
  const startedAt = Date.now();
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    stream.getTracks().forEach(track => track.stop());
    await context?.close();
  };
  try {
    context = new AudioContext({ sampleRate: 16000 });
    await context.audioWorklet.addModule("/microphone-worklet.js");
    const node = new AudioWorkletNode(context, "microphone-buffer");
    const silent = context.createGain();
    silent.gain.value = 0;
    context.createMediaStreamSource(stream).connect(node).connect(silent).connect(context.destination);
    stream.getAudioTracks()[0].onended = () => { if (!stopped) { void stop(); onError(new Error("マイクが切断されました。開始し直してください。")); } };
    node.port.onmessage = (event: MessageEvent<Chunk>) => {
      if (stopped) return;
      const { samples, overlap, at } = event.data;
      queued++;
      const queuedAt = performance.now(), chunkSequence = sequence++;
      queue = queue.then(async () => {
        if (stopped) return;
        const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
        let binary = "";
        for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        await send({ pcm: btoa(binary), overlap, at: startedAt + at * 1000, sequence: chunkSequence, clientQueueMs: Math.round(performance.now() - queuedAt), pendingChunks: queued });
      }).catch(error => { if (!stopped) { void stop(); onError(error); } }).finally(() => { queued--; });
    };
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        context.resume(),
        new Promise<never>((_, reject) => { resumeTimer = setTimeout(() => reject(new Error("ブラウザがマイクの自動開始を許可しませんでした。「開始」を押してください。")), 1500); }),
      ]);
    } finally { clearTimeout(resumeTimer); }
    return { stop: async () => {
      // Flush the final partial utterance before releasing the microphone.
      node.port.postMessage("flush");
      await new Promise(resolve => setTimeout(resolve, 30));
      stream.getTracks().forEach(track => { track.onended = null; track.stop(); });
      await context?.close();
      await queue;
      stopped = true;
    }, cancel: stop };
  } catch (error) { await stop(); throw error; }
}
