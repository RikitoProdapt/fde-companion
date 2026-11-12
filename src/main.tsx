import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ReactMarkdown from "react-markdown";
import "./style.css";

type Message = {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  at: number;
  context?: string | null;
};
type AppState = {
  capture: boolean;
  screen: boolean;
  busy: string | null;
  extension: boolean;
  teams: { id: number; title: string }[];
  selectedTab: number | null;
  lastCaptionAt: number | null;
  captionCount: number;
  captions: {
    id: number;
    text: string;
    speaker: string;
    at: number;
    translation: string | null;
  }[];
  pendingWords: number;
  chatId: string;
  captionSource: "dom" | null;
  readerHealth: {
    method: string;
    nodes: number;
    at: number;
    version: string;
  } | null;
  summary: string;
  summaryAt: number | null;
  autoError: string | null;
  ocrError: string | null;
  sessionId: string;
  ai: {
    ready: boolean;
    auth: string;
    model: string | null;
    error: string | null;
  };
  frame: { id: string; at: number; ocr: string; image: string } | null;
};
function App() {
  const [tab, setTab] = useState<"chat" | "subtitles">("chat");
  const [state, setState] = useState<AppState | null>(null),
    [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState(""),
    [error, setError] = useState("");
  const [sending, setSending] = useState(false),
    [starting, setStarting] = useState(false),
    [online, setOnline] = useState(true);
  const [extensionPath, setExtensionPath] = useState(""),
    [frameBusy, setFrameBusy] = useState(false),
    [now, setNow] = useState(Date.now());
  const token = useRef(""),
    stateRef = useRef<AppState | null>(null),
    video = useRef<HTMLVideoElement | null>(null),
    stream = useRef<MediaStream | null>(null);
  const previous = useRef<Uint8ClampedArray | null>(null),
    interval = useRef<ReturnType<typeof setInterval> | null>(null),
    inFlight = useRef(false),
    end = useRef<HTMLDivElement | null>(null),
    textarea = useRef<HTMLTextAreaElement | null>(null);
  const scrollBox = useRef<HTMLDivElement | null>(null),
    nearBottom = useRef(true);

  const api = useCallback(async (path: string, body?: unknown) => {
    const res = await fetch("/api/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Local-Token": token.current,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "接続に失敗しました。");
    return data;
  }, []);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);
  useEffect(() => {
    let source: EventSource | undefined,
      disposed = false,
      pair: ReturnType<typeof setInterval> | undefined;
    async function initialize() {
      try {
        const data = await api("bootstrap");
        if (disposed) return;
        token.current = data.token;
        setState(data.state);
        stateRef.current = data.state;
        setMessages(data.messages);
        setExtensionPath(data.extensionPath);
        if (data.state.screen)
          api("screen", { enabled: false }).catch(() => {});
        const handshake = () =>
          window.postMessage(
            { type: "fde:pair", token: token.current },
            location.origin,
          );
        handshake();
        pair = setInterval(handshake, 3000);
        source = new EventSource("/api/events?token=" + token.current);
        let opened = false;
        source.onopen = () => {
          setOnline(true);
          if (opened)
            api("bootstrap")
              .then((d) => {
                setMessages(d.messages);
                setState(d.state);
              })
              .catch((e) => setError(e.message));
          opened = true;
        };
        source.onerror = () => setOnline(false);
        source.onmessage = (event) => {
          const item = JSON.parse(event.data);
          if (item.type === "state") setState(item.state);
          if (item.type === "message")
            setMessages((old) =>
              old.some((m) => m.id === item.message.id)
                ? old
                : [...old, item.message],
            );
          if (item.type === "delta")
            setMessages((old) =>
              old.map((m) =>
                m.id === item.id ? { ...m, text: m.text + item.delta } : m,
              ),
            );
          if (item.type === "complete")
            setMessages((old) =>
              old.map((m) =>
                m.id === item.id ? { ...m, text: item.text } : m,
              ),
            );
          if (item.type === "reset") {
            setMessages(item.messages);
            previous.current = null;
          }
        };
      } catch (e) {
        if (!disposed) setError((e as Error).message);
      }
    }
    initialize();
    const clock = setInterval(() => setNow(Date.now()), 10000);
    return () => {
      disposed = true;
      source?.close();
      clearInterval(pair);
      clearInterval(clock);
    };
  }, [api]);
  useEffect(() => {
    if (nearBottom.current)
      end.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);
  useEffect(() => {
    const el = textarea.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = Math.min(el.scrollHeight, 140) + "px";
    }
  }, [input]);

  const captureFrame = useCallback(
    async (force = false) => {
      const v = video.current;
      if (
        !v ||
        v.readyState < 2 ||
        !stateRef.current?.capture ||
        inFlight.current
      )
        return;
      inFlight.current = true;
      setFrameBusy(true);
      try {
        const mini = document.createElement("canvas");
        mini.width = 48;
        mini.height = 27;
        const ctx = mini.getContext("2d")!;
        ctx.drawImage(v, 0, 0, 48, 27);
        const pixels = ctx.getImageData(0, 0, 48, 27).data;
        if (!force && previous.current) {
          let difference = 0;
          for (let i = 0; i < pixels.length; i += 4)
            difference +=
              Math.abs(pixels[i] - previous.current[i]) +
              Math.abs(pixels[i + 1] - previous.current[i + 1]) +
              Math.abs(pixels[i + 2] - previous.current[i + 2]);
          if (difference / (48 * 27 * 3) < 2.3) return;
        }
        const canvas = document.createElement("canvas");
        const scale = Math.min(1, 1600 / v.videoWidth, 1000 / v.videoHeight);
        canvas.width = Math.round(v.videoWidth * scale);
        canvas.height = Math.round(v.videoHeight * scale);
        canvas
          .getContext("2d")!
          .drawImage(v, 0, 0, canvas.width, canvas.height);
        await api("frame", { image: canvas.toDataURL("image/jpeg", 0.86) });
        previous.current = new Uint8ClampedArray(pixels);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        inFlight.current = false;
        setFrameBusy(false);
      }
    },
    [api],
  );
  const stopScreen = useCallback(() => {
    clearInterval(interval.current ?? undefined);
    interval.current = null;
    const current = stream.current;
    stream.current = null;
    current?.getTracks().forEach((t) => t.stop());
    if (video.current) {
      video.current.srcObject = null;
      video.current = null;
    }
    previous.current = null;
  }, []);
  useEffect(() => () => stopScreen(), [stopScreen]);
  useEffect(() => {
    if (state && !state.capture) stopScreen();
  }, [state?.capture, stopScreen]);

  async function chooseScreen() {
    const requested = navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: "browser" },
      audio: false,
      selfBrowserSurface: "exclude",
      monitorTypeSurfaces: "exclude",
    } as DisplayMediaStreamOptions);
    const selected = await requested;
    stopScreen();
    stream.current = selected;
    const v = document.createElement("video");
    v.muted = true;
    v.srcObject = selected;
    video.current = v;
    await v.play();
    selected.getVideoTracks()[0].onended = () => {
      stopScreen();
      api("screen", { enabled: false }).catch(() => {});
    };
    await api("screen", { enabled: true });
    interval.current = setInterval(() => captureFrame(), 15000);
    await captureFrame(true);
  }
  async function start() {
    setError("");
    setStarting(true);
    try {
      // Invoke the browser picker directly within the button gesture.
      const screenRequest = chooseScreen().then(
        () => null,
        (error) => error as Error,
      );
      const result = await api("capture", { enabled: true });
      stateRef.current = result.state;
      setState(result.state);
      const screenError = await screenRequest;
      if (screenError)
        setError(
          screenError.name === "NotAllowedError"
            ? "画面の選択をキャンセルしました。文字起こしの取り込みは継続します。「画面を接続」から追加できます。"
            : screenError.message,
        );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  }
  async function stop() {
    try {
      stopScreen();
      await api("screen", { enabled: false });
      const result = await api("capture", { enabled: false });
      stateRef.current = result.state;
      setState(result.state);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const text = input.trim();
    if (!text || sending) return;
    setSending(true);
    setError("");
    nearBottom.current = true;
    try {
      await api("chat", { text });
      setInput("");
      textarea.current?.focus();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  }
  const stale = state?.lastCaptionAt
    ? now - state.lastCaptionAt > 45000
    : false;
  const active = !!state?.capture;
  const status = !online
    ? "再接続中"
    : !active
      ? "待機中"
      : state?.extension && state?.lastCaptionAt && !stale
        ? "講義を取り込み中"
        : state?.screen
          ? "画面を取り込み中"
          : "文字起こし待ち";
  return (
    <div className="app">
      <header>
        <div>
          <h1>Lecture Companion</h1>
          <p>
            {status} · 字幕 {state?.captionCount ?? 0} 件 · AI{" "}
            {state?.ai.ready ? "接続済み" : "未接続"}
          </p>
        </div>
        <div className="controls">
          <button
            onClick={() =>
              api("chat/new", {})
                .then(() => setTab("chat"))
                .catch((e) => setError(e.message))
            }
          >
            新しいスレッド
          </button>
          <button
            onClick={active ? stop : start}
            disabled={!state || starting || !online}
          >
            {starting ? "接続中…" : active ? "停止" : "開始"}
          </button>
          <button
            onClick={() =>
              stream.current
                ? captureFrame(true)
                : chooseScreen().catch((e) =>
                    setError(
                      e.name === "NotAllowedError"
                        ? "画面の選択をキャンセルしました。"
                        : e.message,
                    ),
                  )
            }
            disabled={!active || frameBusy || starting}
          >
            {frameBusy
              ? "取得中…"
              : state?.screen
                ? "画面を取得"
                : "画面を接続"}
          </button>
        </div>
      </header>
      <nav className="tabs" aria-label="表示切り替え">
        <button aria-pressed={tab === "chat"} onClick={() => setTab("chat")}>
          質問
        </button>
        <button
          aria-pressed={tab === "subtitles"}
          onClick={() => setTab("subtitles")}
        >
          原文・翻訳
        </button>
      </nav>
      {state?.teams && state.teams.length > 1 && (
        <label className="source">
          取得するTeams{" "}
          <select
            value={state.selectedTab ?? ""}
            onChange={(e) =>
              api("teams", { tabId: Number(e.target.value) }).catch((e) =>
                setError(e.message),
              )
            }
          >
            <option value="" disabled>
              選択してください
            </option>
            {state.teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
          </select>
        </label>
      )}
      {state?.capture && !state.lastCaptionAt && (
        <p className="notice">
          {!state.extension
            ? "字幕用の拡張機能が未接続です。"
            : state.readerHealth?.method === "not-found"
              ? "字幕の文字要素を検出できていません。"
              : "字幕の文字データの取得を確認中です。"}
        </p>
      )}
      {stale && active && (
        <p className="notice">字幕が45秒以上更新されていません。</p>
      )}
      {!state?.extension && (
        <details className="setup">
          <summary>初回の拡張機能セットアップ</summary>
          <p>
            chrome://extensions または edge://extensions
            でデベロッパーモードを有効にし、次のフォルダを読み込んでください。Teamsの再読み込みは不要です。
          </p>
          <code>{extensionPath}</code>
        </details>
      )}
      {state?.summary && (
        <details className="lecture-note">
          <summary>講義の要点（自動更新）</summary>
          <ReactMarkdown>{state.summary}</ReactMarkdown>
        </details>
      )}
      <main
        ref={scrollBox}
        onScroll={() => {
          const el = scrollBox.current!;
          nearBottom.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 140;
        }}
      >
        {tab === "subtitles" ? (
          <div className="subtitles">
            <p>翻訳は新しい字幕300語ごとに更新します。</p>
            {state?.captions.map((c) => (
              <article className="subtitle-pair" key={c.id}>
                <p lang="en">{c.text}</p>
                <p lang="ja">{c.translation || "未翻訳"}</p>
              </article>
            ))}
          </div>
        ) : (
          <>
            {!messages.length && (
              <div className="welcome">
                <h2>講義について、そのまま質問。</h2>
                <p>開始すると字幕と画面を取り込み、文脈を自動で参照します。</p>
              </div>
            )}
            {messages.map((message) => (
              <article key={message.id} className={"message " + message.role}>
                <small>
                  {message.role === "user" ? "あなた" : "Companion"}
                </small>
                {message.text ? (
                  <ReactMarkdown>{message.text}</ReactMarkdown>
                ) : (
                  <p>回答を生成しています…</p>
                )}
              </article>
            ))}
            <div ref={end} />
          </>
        )}
      </main>
      {(error || state?.ai.error) && (
        <p className="error" role="alert">
          {error || state?.ai.error}
        </p>
      )}
      <form onSubmit={submit}>
        <textarea
          ref={textarea}
          rows={1}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              if (input.trim()) submit(e);
            }
          }}
          placeholder="講義について質問…"
          aria-label="講義について質問"
          maxLength={6000}
        />
        <button
          type="submit"
          disabled={!input.trim() || sending || !online || !state}
        >
          送信
        </button>
        {state?.busy === "answer" && (
          <button
            type="button"
            onClick={() => api("cancel", {}).catch((e) => setError(e.message))}
          >
            回答を停止
          </button>
        )}
      </form>
      <footer>
        字幕は文字データから取得 · 履歴はPC内に保存 ·
        AI処理時に必要な講義内容を送信
      </footer>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
