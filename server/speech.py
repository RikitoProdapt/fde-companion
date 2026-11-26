"""Local-only English ASR. JSON lines in/out; audio stays in memory."""
import base64
import json
import sys
import time
import numpy as np
from faster_whisper import WhisperModel

model = WhisperModel(sys.argv[1], device="cpu", compute_type="int8", cpu_threads=4)
print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    try:
        request = json.loads(line)
        audio = np.frombuffer(base64.b64decode(request["pcm"]), dtype="<f4")
        if not np.isfinite(audio).all():
            raise ValueError("Invalid audio samples")
        started = time.perf_counter()
        segments, _ = model.transcribe(
            audio, language="en", beam_size=3, temperature=0, vad_filter=True,
            condition_on_previous_text=False, word_timestamps=True,
            vad_parameters={"min_silence_duration_ms": 400},
        )
        overlap = request.get("overlap", 0)
        text = "".join(w.word for s in segments for w in (s.words or [])
                       if w.end > overlap + 0.04).strip()
        timing = {"recognitionMs": round((time.perf_counter() - started) * 1000), "audioMs": round(len(audio) / 16)}
        print(json.dumps({"text": text, "timing": timing}), flush=True)
    except Exception as error:
        print(json.dumps({"error": str(error)}), flush=True)
