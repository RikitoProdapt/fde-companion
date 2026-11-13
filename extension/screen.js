(() => {
  // Read existing shared-video pixels only. Never play, pause, capture audio, or modify Teams.
  const retained = globalThis.__fdeSharedScreen?.state;
  const state = retained || { video: null, dimensions: "", pixels: null, mini: document.createElement("canvas") };
  state.mini.width = 96;
  state.mini.height = 54;

  function isSharedVideo(video) {
    for (let node = video, depth = 0; node && depth < 8; node = node.parentElement, depth++) {
      if (node === document.body || node === document.documentElement) break;
      const marker = ["id", "data-tid", "data-testid", "aria-label", "class"].map((key) => node.getAttribute(key) || "").join(" ");
      if (/(?:screen[-_ ]?shar|screenshar|shar(?:ed|ing)[-_ ]?(?:screen|content|video)|共有画面|画面共有|共有コンテンツ)/i.test(marker) &&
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
    if (!candidates.length) return { status: "not-found", message: "共有画面待ち" };
    const unique = candidates.filter((video, i) => !candidates.slice(0, i).some((previous) => video.srcObject && previous.srcObject === video.srcObject));
    if (unique.length !== 1) return { status: "ambiguous", message: "共有映像を一意に特定できません。共有画面を表示してください。" };
    const video = unique[0];
    try {
      const ctx = state.mini.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, 96, 54);
      const pixels = ctx.getImageData(0, 0, 96, 54).data;
      const dimensions = video.videoWidth + ":" + video.videoHeight;
      let difference = 255;
      if (state.video === video && state.dimensions === dimensions && state.pixels) {
        let total = 0;
        for (let i = 0; i < pixels.length; i += 4)
          total += Math.abs(pixels[i] - state.pixels[i]) + Math.abs(pixels[i + 1] - state.pixels[i + 1]) + Math.abs(pixels[i + 2] - state.pixels[i + 2]);
        difference = total / (96 * 54 * 3);
      }
      const result = { status: "ready", width: video.videoWidth, height: video.videoHeight };
      if (force || difference >= 2.3) {
        const canvas = document.createElement("canvas");
        const scale = Math.min(1, 1600 / video.videoWidth, 1000 / video.videoHeight);
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        result.image = canvas.toDataURL("image/jpeg", 0.86);
        state.video = video;
        state.dimensions = dimensions;
        state.pixels = new Uint8ClampedArray(pixels);
      }
      result.elapsedMs = Math.round((performance.now() - started) * 10) / 10;
      return result;
    } catch {
      return { status: "unreadable", message: "共有映像の画像読み取りに失敗しました。共有画面を表示して再取得してください。" };
    }
  }
  globalThis.__fdeSharedScreen = { state, capture };
})();
