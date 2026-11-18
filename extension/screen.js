(() => {
  // Read existing shared-video pixels only. Never play, pause, capture audio, or modify Teams.
  const retained = globalThis.__fdeSharedScreen?.state;
  const state = retained || { video: null, dimensions: "", pixels: null, mini: document.createElement("canvas") };
  // Spatial averages suppress codec noise/cursors without requiring a full-screen cut.
  function signature(pixels, width, height) {
    const result = new Float32Array(64 * 36 * 3);
    for (let y = 0; y < 36; y++) for (let x = 0; x < 64; x++) {
      const at = (y * 64 + x) * 3;
      for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
        const px = Math.min(width - 1, Math.floor((x + (sx + 0.5) / 4) * width / 64));
        const py = Math.min(height - 1, Math.floor((y + (sy + 0.5) / 4) * height / 36));
        const i = (py * width + px) * 4;
        for (let c = 0; c < 3; c++) result[at + c] += pixels[i + c] / 16;
      }
    }
    return result;
  }
  function contentChanged(before, after) {
    if (!before) return true;
    let cells = 0;
    for (let i = 0; i < after.length; i += 3)
      if (Math.max(Math.abs(before[i] - after[i]), Math.abs(before[i + 1] - after[i + 1]), Math.abs(before[i + 2] - after[i + 2])) >= 18 && ++cells >= 6) return true;
    return false;
  }
  function completedScene(at) {
    if (!state.scene) return null;
    const shownMs = Math.round(at - state.scene.started);
    const reason = shownMs >= 30000 ? "long-display" : shownMs >= 10000 && state.scene.changes >= 3 ? "accumulated-changes" : null;
    return reason ? { id: state.scene.id, shownMs, changes: state.scene.changes, reason } : null;
  }

  function isSharedVideo(video) {
    for (let node = video, depth = 0; node && depth < 8; node = node.parentElement, depth++) {
      if (node === document.body || node === document.documentElement) break;
      const shared = (node.getAttribute("data-tid") === "calling-stream" && node.getAttribute("data-type") === "screen-sharing") || node.getAttribute("data-stream-type") === "ScreenSharing";
      if (shared &&
        (node === video || node.querySelectorAll("video").length === 1)) return true;
    }
    return false;
  }
  function capture(force = false) {
    const started = performance.now();
    const candidates = [...document.querySelectorAll("video")].filter((video) => {
      const rect = video.getBoundingClientRect();
      return video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && rect.width > 0 && rect.height > 0 && isSharedVideo(video);
    });
    if (!candidates.length) {
      const completed = completedScene(performance.now());
      state.scene = null; state.video = null; state.transitionAt = null;
      state.stableSignature = null; state.keyframeSignature = null;
      return { status: "not-found", message: "共有画面待ち", completedScene: completed };
    }
    const unique = candidates.filter((video, i) => !candidates.slice(0, i).some((previous) => video.srcObject && previous.srcObject === video.srcObject));
    if (unique.length !== 1) return { status: "ambiguous", message: "共有映像を一意に特定できません。共有画面を表示してください。" };
    const video = unique[0];
    try {
      const width = video.videoWidth, height = video.videoHeight;
      if (state.mini.width !== width || state.mini.height !== height) {
        state.mini.width = width;
        state.mini.height = height;
      }
      const ctx = state.mini.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, width, height);
      const pixels = ctx.getImageData(0, 0, width, height).data;
      const dimensions = video.videoWidth + ":" + video.videoHeight;
      const initial = state.video !== video || state.dimensions !== dimensions || state.pixels?.length !== pixels.length;
      let changedPixels = 0;
      let persistentPixels = 0, sampleChanges = 0;
      const previous = state.previousPixels?.length === pixels.length ? state.previousPixels : null;
      if (!initial) {
        for (let i = 0; i < pixels.length; i += 4) {
          const changed = Math.max(Math.abs(pixels[i] - state.pixels[i]), Math.abs(pixels[i + 1] - state.pixels[i + 1]), Math.abs(pixels[i + 2] - state.pixels[i + 2])) >= 24;
          if (changed) changedPixels++;
          if (previous) {
            const moving = Math.max(Math.abs(pixels[i] - previous[i]), Math.abs(pixels[i + 1] - previous[i + 1]), Math.abs(pixels[i + 2] - previous[i + 2])) >= 24;
            if (moving) sampleChanges++;
            if (changed && !moving) persistentPixels++;
          }
        }
      } else if (previous) {
        for (let i = 0; i < pixels.length; i += 4)
          if (Math.max(Math.abs(pixels[i] - previous[i]), Math.abs(pixels[i + 1] - previous[i + 1]), Math.abs(pixels[i + 2] - previous[i + 2])) >= 24) sampleChanges++;
      }
      const now = performance.now();
      const content = signature(pixels, width, height);
      if (initial || contentChanged(state.stableSignature, content)) {
        state.stableSignature = content;
        state.stableSince = now;
      }
      const stableMs = Math.round(now - state.stableSince);
      const keyframe = stableMs >= 5000 && contentChanged(state.keyframeSignature, content);
      const major = initial || changedPixels / (width * height) > 0.2;
      if (major && state.transitionAt == null) state.transitionAt = now;
      if (!major) state.transitionAt = null;
      if (major && (!previous || sampleChanges / (width * height) > 0.01 || state.settlingSince == null)) state.settlingSince = now;
      if (!major) state.settlingSince = null;
      const settled = major && now - state.settlingSince >= 1500;
      state.previousPixels = new Uint8ClampedArray(pixels);
      const result = { status: "ready", width: video.videoWidth, height: video.videoHeight };
      if (force || settled || (!major && persistentPixels >= 24) || keyframe) {
        if (major || !state.scene) {
          result.completedScene = completedScene(state.transitionAt ?? now);
          state.scene = { id: crypto.randomUUID(), started: now, changes: 0 };
        } else state.scene.changes++;
        result.scene = state.scene.id;
        if (keyframe) {
          result.keyframe = { reason: "stable-content", stableMs };
          state.keyframeSignature = content;
        }
        const canvas = document.createElement("canvas");
        const scale = Math.min(1, 1600 / video.videoWidth, 1000 / video.videoHeight);
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        result.image = canvas.toDataURL("image/jpeg", 0.92);
        result.change = { reason: force ? "manual" : initial ? "initial-settled" : major ? "scene-settled" : "persistent-pixels", changedPixels, persistentPixels, sampleChanges, settleMs: major ? Math.round(now - state.settlingSince) : 0, pixelThreshold: 24, requiredPixels: 24, sourceWidth: width, sourceHeight: height };
        state.video = video;
        state.dimensions = dimensions;
        state.pixels = new Uint8ClampedArray(pixels);
        state.settlingSince = null;
        state.transitionAt = null;
      }
      result.elapsedMs = Math.round((performance.now() - started) * 10) / 10;
      return result;
    } catch {
      return { status: "unreadable", message: "共有映像の画像読み取りに失敗しました。共有画面を表示して再取得してください。" };
    }
  }
  globalThis.__fdeSharedScreen = { state, capture };
})();
