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
  const layout = useRef<HTMLDivElement | null>(null),
    dragging = useRef(false);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number(localStorage.getItem("fde:summary-width"));
    return Number.isFinite(saved) && saved >= 220 ? saved : 330;
  });
  const [resizing, setResizing] = useState(false);
  const [tab, setTab] = useState<"chat" | "subtitles">("chat");
  useEffect(() => {
    localStorage.setItem("fde:summary-width", String(sidebarWidth));
  }, [sidebarWidth]);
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
  }, [
    messages,
    tab,
    state?.captions.at(-1)?.text,
    state?.captions.at(-1)?.translation,
  ]);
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
      setTab("chat");
      textarea.current?.focus();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  }
  const active = !!state?.capture;
  const stale = !!state?.lastCaptionAt && now - state.lastCaptionAt > 45000;
  const captionStatus = !online
    ? "再接続中"
    : !active
      ? "待機中"
      : !state?.extension
        ? "拡張機能が未接続"
        : !state.lastCaptionAt
          ? "字幕の取得を確認中"
          : stale
            ? "字幕の更新待ち"
            : "講義を取り込み中";
  const resizeTo = (width: number) =>
    setSidebarWidth(
      Math.max(
        220,
        Math.min(width, (layout.current?.clientWidth || 1000) - 360),
      ),
    );
  const newThread = () =>
    api("chat/new", {})
      .then(() => {
        setTab("chat");
        setError("");
      })
      .catch((e) => setError(e.message));
  const screenAction = () =>
    stream.current
      ? captureFrame(true)
      : chooseScreen().catch((e) =>
          setError(
            e.name === "NotAllowedError"
              ? "画面の選択をキャンセルしました。"
              : e.message,
          ),
        );
  const time = (at: number) =>
    new Date(at).toLocaleTimeString("ja-JP", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Asia/Kolkata",
    });
  return (
    <div
      className={"app" + (resizing ? " resizing" : "")}
      ref={layout}
      style={{ "--summary-width": sidebarWidth + "px" } as React.CSSProperties}
    >
      <section className="chat-pane glass">
        <header className="pane-toolbar">
          <div className="workspace-brand" title="Lecture Companion">
            <Icon name="wave" />
            <span>Companion</span>
          </div>
          <nav className="tabs" aria-label="表示切り替え">
            <button
              aria-pressed={tab === "chat"}
              onClick={() => setTab("chat")}
            >
              <Icon name="chat" size={15} />
              質問
            </button>
            <button
              aria-pressed={tab === "subtitles"}
              onClick={() => setTab("subtitles")}
            >
              <Icon name="captions" size={15} />
              原文・翻訳
            </button>
          </nav>
          <div className="toolbar-actions">
            <span
              className={
                "live-dot" +
                (active && state?.extension && !stale ? " live" : "")
              }
              title={captionStatus}
              aria-label={captionStatus}
            />
            <button
              className={"capture-toggle" + (active ? " running" : "")}
              onClick={active ? stop : start}
              disabled={!state || starting || !online}
            >
              <Icon name={active ? "pause" : "play"} size={14} />
              <span>{starting ? "接続中" : active ? "停止" : "開始"}</span>
            </button>
            <button
              className="icon-button"
              onClick={screenAction}
              disabled={!active || frameBusy || starting}
              title={state?.screen ? "画面を取得" : "画面を接続"}
              aria-label={state?.screen ? "画面を取得" : "画面を接続"}
            >
              <Icon name="screen" size={17} />
            </button>
            <button
              className="icon-button"
              onClick={newThread}
              disabled={!state || !online}
              title="新しいスレッド"
              aria-label="新しいスレッド"
            >
              <Icon name="plus" size={18} />
            </button>
          </div>
        </header>
        {state?.teams && state.teams.length > 1 && (
          <label className="source">
            Teams
            <select
              value={state.selectedTab ?? ""}
              onChange={(e) =>
                api("teams", { tabId: Number(e.target.value) }).catch((e) =>
                  setError(e.message),
                )
              }
            >
              <option value="" disabled>
                取得するタブを選択
              </option>
              {state.teams.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>
          </label>
        )}
        {active && (!state?.extension || !state?.lastCaptionAt || stale) && (
          <div className="connection-note">
            <span className="live-dot" />
            {captionStatus}
            {state?.readerHealth?.method === "not-found"
              ? " · 字幕の文字要素が未検出"
              : ""}
          </div>
        )}
        {!state?.extension && (
          <details className="setup">
            <summary>初回の拡張機能セットアップ</summary>
            <p>
              chrome://extensions または edge://extensions
              でデベロッパーモードを有効にし、以下のフォルダを読み込んでください。Teamsの再読み込みは不要です。
            </p>
            <code>{extensionPath}</code>
          </details>
        )}
        <main
          className="conversation"
          ref={scrollBox}
          onScroll={() => {
            const el = scrollBox.current!;
            nearBottom.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 140;
          }}
        >
          {tab === "subtitles" ? (
            <div className="subtitles">
              <div className="transcript-heading">
                <span>講義の言葉を、そのまま。</span>
                <small>300語ごとに翻訳</small>
              </div>
              {!state?.captions.length && (
                <div className="empty-transcript">
                  <Icon name="captions" size={30} />
                  <p>字幕を取得すると、原文と翻訳が並びます。</p>
                </div>
              )}
              {!!state?.captions.length && (
                <div className="subtitle-labels">
                  <span>ORIGINAL</span>
                  <span>日本語訳</span>
                </div>
              )}
              {state?.captions.map((c) => (
                <article className="subtitle-pair" key={c.id}>
                  <div lang="en">
                    <small>
                      {time(c.at)}
                      {c.speaker ? " · " + c.speaker : ""}
                    </small>
                    <p>{c.text}</p>
                  </div>
                  <div lang="ja">
                    <p className={c.translation ? "" : "translation-pending"}>
                      {c.translation || "未翻訳"}
                    </p>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <>
              {!messages.length && (
                <div className="welcome">
                  <div className="welcome-symbol">
                    <Icon name="wave" size={32} />
                  </div>
                  <span className="eyebrow">STAY WITH THE LECTURE</span>
                  <h1>気になった、その瞬間に。</h1>
                  <p>
                    講義を聴きながら、自然に会話を。
                    <br />
                    原文を読んでいるアシスタントが、一緒に考えます。
                  </p>
                  <div className="welcome-examples">
                    <span>「今の説明をかみ砕いて」</span>
                    <span>「idempotent って何？」</span>
                  </div>
                </div>
              )}
              <div className="message-list">
                {messages.map((message) => (
                  <article
                    key={message.id}
                    className={"message " + message.role}
                  >
                    {message.role !== "user" && (
                      <div className="assistant-mark">
                        <Icon name="sparkle" size={15} />
                      </div>
                    )}
                    <div className="message-content">
                      <small>
                        {message.role === "user" ? "あなた" : "Companion"}
                        <time>{time(message.at)}</time>
                      </small>
                      <div className="markdown">
                        {message.text ? (
                          <ReactMarkdown>{message.text}</ReactMarkdown>
                        ) : (
                          <p className="thinking">
                            <span />
                            <span />
                            <span />
                            講義の文脈を確認しています
                          </p>
                        )}
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            </>
          )}
          <div ref={end} />
        </main>
        {(error || state?.ai.error) && (
          <div className="error" role="alert">
            {error || state?.ai.error}
            <button
              className="icon-button"
              onClick={() => setError("")}
              aria-label="通知を閉じる"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        )}
        <div className="composer-wrap">
          <form className="composer" onSubmit={submit}>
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
              placeholder="講義について、そのまま聞いてみる…"
              aria-label="講義について質問"
              maxLength={6000}
            />
            <div className="composer-bottom">
              <span>
                <span className={"live-dot" + (active ? " live" : "")} />
                講義の原文を参照
              </span>
              <div>
                {state?.busy === "answer" && (
                  <button
                    type="button"
                    className="cancel-answer"
                    onClick={() =>
                      api("cancel", {}).catch((e) => setError(e.message))
                    }
                    title="回答を停止"
                    aria-label="回答を停止"
                  >
                    <Icon name="stop" size={13} />
                  </button>
                )}
                <button
                  type="submit"
                  className="send-button"
                  disabled={!input.trim() || sending || !state || !online}
                  aria-label="質問を送信"
                >
                  <Icon name="arrow" size={19} />
                </button>
              </div>
            </div>
          </form>
          <div className="composer-hint">
            <span>Enter で送信 · Shift + Enter で改行</span>
            <span>同じスレッドで会話を継続</span>
          </div>
        </div>
      </section>
      <div
        role="separator"
        aria-label="質問と要約の幅を変更"
        aria-orientation="vertical"
        aria-valuemin={220}
        aria-valuemax={Math.max(
          220,
          (layout.current?.clientWidth || 1000) - 360,
        )}
        aria-valuenow={sidebarWidth}
        tabIndex={0}
        className="splitter"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          dragging.current = true;
          setResizing(true);
        }}
        onPointerMove={(e) => {
          if (dragging.current && layout.current)
            resizeTo(layout.current.getBoundingClientRect().right - e.clientX);
        }}
        onPointerUp={(e) => {
          dragging.current = false;
          setResizing(false);
          e.currentTarget.releasePointerCapture(e.pointerId);
        }}
        onPointerCancel={() => {
          dragging.current = false;
          setResizing(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            resizeTo(sidebarWidth + (e.key === "ArrowLeft" ? 24 : -24));
          }
        }}
      >
        <span />
      </div>
      <aside className="summary-pane glass">
        <header className="summary-toolbar">
          <div>
            <Icon name="sparkle" size={17} />
            <h2>現在の要約</h2>
          </div>
          <span className={state?.busy === "summary" ? "summary-working" : ""}>
            {state?.busy === "summary" ? "更新中" : "自動更新"}
          </span>
        </header>
        <div className="summary-scroll">
          {state?.summary ? (
            <div className="markdown summary-markdown">
              <ReactMarkdown>{state.summary}</ReactMarkdown>
            </div>
          ) : (
            <div className="summary-empty">
              <div>
                <Icon name="sparkle" size={24} />
              </div>
              <h3>講義の流れを、ここに。</h3>
              <p>
                新しい字幕が300語たまると、
                <br />
                要点と翻訳を自動で更新します。
              </p>
            </div>
          )}
          {state?.autoError && (
            <p className="summary-error">{state.autoError}</p>
          )}
        </div>
        <div className="summary-footer">
          <div>
            <span>次の自動更新まで</span>
            <span>
              {Math.min(state?.pendingWords || 0, 300)} <small>/ 300 語</small>
            </span>
          </div>
          <div className="word-progress">
            <span
              style={{
                width: Math.min(100, (state?.pendingWords || 0) / 3) + "%",
              }}
            />
          </div>
          <div className="lecture-status">
            <span className={"live-dot" + (active ? " live" : "")} />
            {captionStatus}
            <span>{state?.captionCount || 0} 件</span>
          </div>
          <p>PC内に保存 · AI処理時のみ必要な内容を送信</p>
        </div>
      </aside>
    </div>
  );
}
function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, string> = {
    wave: "M4 9v6m4-10v14m4-17v20m4-17v14m4-10v6",
    chat: "M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3V6a2 2 0 0 1 1-2Z",
    captions: "M4 5h16v14H4zM7 10h4m2 0h4M7 14h3m2 0h5",
    plus: "M12 5v14M5 12h14",
    screen: "M3 4h18v13H3zM8 21h8m-4-4v4",
    play: "m9 5 10 7-10 7Z",
    pause: "M9 5v14m6-14v14",
    arrow: "M12 19V5m-6 6 6-6 6 6",
    stop: "M6 6h12v12H6z",
    close: "m6 6 12 12M6 18 18 6",
    sparkle: "m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5Z",
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name] || paths.sparkle} />
    </svg>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
