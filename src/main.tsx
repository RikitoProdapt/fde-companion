import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ReactMarkdown, { type Components } from "react-markdown";
import { MermaidDiagram } from "./MermaidDiagram.tsx";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import remarkBreaks from "remark-breaks";
import { normalizeMarkdown } from "./markdown.ts";
import "./style.css";
import { openMicrophone } from "./microphone.ts";
import { TranslatedSlide, type SlideTranslation } from "./TranslatedSlide.tsx";
import { SlideGallery } from "./SlideGallery.tsx";
import { EnglishStock } from "./EnglishStock.tsx";
import { readUpdateResume, saveUpdateResume, clearUpdateResume, connectionError } from "./update-session.ts";
import { QuestionTimings } from "./question-timing.ts";
import { noticeKey, visibleNotice, retainDismissed } from "./notices.ts";
import { DraftTranslations, chromeTranslatorAPI } from "./draft-translation.ts";

const QUICK_QUESTIONS: { label: string; text: string; operation?: "slide-translation" }[] = [
  { label: "スライドを日本語化", text: "今のスライドを、デザインを保った日本語版画像にして。", operation: "slide-translation" },
  { label: "セクションを整理", text: "このセクションを最初から整理して教えて" },
  { label: "今の話題", text: "今何の話してる？" },
  { label: "今の話題を解説", text: "今扱っている話題を、講義での説明・具体例・図のつながりが分かるように解説して。講義にない例やたとえ話は追加しないで。" },
  { label: "今何やればいい？", text: "今何やればいい？" },
  { label: "直前の流れ", text: "少し前の説明までさかのぼって、どんな話から今の話題につながったのか、流れを整理して教えて" },
  { label: "英文を解説", text: "今の英文を解説して" },
  { label: "講義全体", text: "この講義の受信済み原文全体をもとに、冒頭から現時点までを時系列で振り返ってください。要約しすぎず、話題のつながり、説明の内容、具体例、重要なコードを残してください。演習や課題があれば、目的、何を作った・試したか、手順、確認できた結果が分かるようにしてください。要所に根拠の英文を引用し、日本語で説明してください。" },
];
const EXPLAIN_SELECTED_ENGLISH = "この英語の意味を教えて。単語・熟語なら意味と用法、文なら基本的な語も含む語句の意味→文全体の意味の順で。講義の文脈から補った意味は分けて。";

type Message = {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  at: number;
  context?: string | null;
};
type ScrollPosition = {
  top: number;
  follow: boolean;
};
type AppState = {
  inputSource: "teams" | "microphone";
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
    provisional?: boolean;
  }[];
  pendingWords: number;
  chatId: string;
  captionSource: "dom" | "microphone" | null;
  readerHealth: {
    method: string;
    nodes: number;
    at: number;
    version: string;
  } | null;
  summary: string;
  summaryAt: number | null;
  autoError: string | null;
  translationError: string | null;
  translator: { error: string | null };
  screenHealth: { status: string; message: string; at: number; width: number; height: number } | null;
  sessionId: string;
  lectureTitle: string;
  ai: {
    ready: boolean;
    auth: string;
    model: string | null;
    error: string | null;
  };
  frame: { id: string; at: number } | null;
};
function App() {
  const updateResume = useRef(readUpdateResume());
  const [slidesLecture, setSlidesLecture] = useState<{ id: string; title: string } | null>(null);
  const [lectures, setLectures] = useState<{ id: string; title: string; created: number }[]>([]);
  const [changingLecture, setChangingLecture] = useState(false);
  const [editingLecture, setEditingLecture] = useState<string | null>(null);
  const [lectureNameDraft, setLectureNameDraft] = useState("");
  const [renamingLecture, setRenamingLecture] = useState(false);
  const lectureMenu = useRef<HTMLDetailsElement | null>(null);
  const [chats, setChats] = useState<
    {
      id: string;
      title: string;
      created: number | null;
      updated: number | null;
    }[]
  >([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyMenu = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!historyOpen) return;
    const close = (event: PointerEvent) => {
      if (!historyMenu.current?.contains(event.target as Node))
        setHistoryOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setHistoryOpen(false);
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", escape);
    };
  }, [historyOpen]);
  const layout = useRef<HTMLDivElement | null>(null),
    dragging = useRef(false);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number(localStorage.getItem("fde:summary-width"));
    return Number.isFinite(saved) && saved >= 220 ? saved : 330;
  });
  const [resizing, setResizing] = useState(false);
  const [widthPreset, setWidthPreset] = useState<"questions" | "balanced" | "translation" | null>(null);
  const [rightTab, setRightTab] = useState<"summary" | "subtitles">("subtitles");
  useEffect(() => {
    localStorage.setItem("fde:summary-width", String(sidebarWidth));
  }, [sidebarWidth]);
  const [state, setState] = useState<AppState | null>(null),
    [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState(updateResume.current?.input || ""),
    [error, setError] = useState("");
  const [questionQuote, setQuestionQuote] = useState(updateResume.current?.quote || "");
  const [screenWithQuestion, setScreenWithQuestion] = useState(false);
  const [ctrlScreen, setCtrlScreen] = useState(false);
  const ctrlScreenHeld = useRef(false);
  const composer = useRef<HTMLFormElement>(null);
  function enableCtrlScreen() {
    ctrlScreenHeld.current = true;
    setCtrlScreen(true);
  }
  useEffect(() => {
    const release = () => {
      if (!ctrlScreenHeld.current) return;
      ctrlScreenHeld.current = false;
      setCtrlScreen(false);
      setScreenWithQuestion(false);
    };
    const down = (event: KeyboardEvent) => {
      if (event.key === "Control" && composer.current?.contains(document.activeElement)) enableCtrlScreen();
    };
    const up = (event: KeyboardEvent) => { if (event.key === "Control") release(); };
    const visibility = () => { if (document.hidden) release(); };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  const [selectionAction, setSelectionAction] = useState<{ text: string; x: number; y: number; lectureId: string } | null>(null);
  const [frozenCaptions, setFrozenCaptions] = useState<AppState["captions"] | null>(null);
  const [draftVersion, setDraftVersion] = useState(0);
  const draftTranslator = useRef<DraftTranslations | null>(null);
  useEffect(() => {
    const drafts = new DraftTranslations(chromeTranslatorAPI(), () => setDraftVersion(version => version + 1));
    draftTranslator.current = drafts;
    setDraftVersion(version => version + 1);
    return () => { drafts.dispose(); draftTranslator.current = null; };
  }, []);
  useEffect(() => {
    draftTranslator.current?.update(state?.sessionId || "", state?.captions || []);
  }, [state?.sessionId, state?.captions]);
  const captionsWithDrafts = useMemo(() => (state?.captions || []).map(caption => {
    const draft = !caption.translation && draftTranslator.current?.get(caption.id, caption.text);
    return draft ? { ...caption, translation: draft, provisional: true } : caption;
  }), [state?.captions, draftVersion]);
  const liveCaptions = useRef<AppState["captions"]>([]);
  liveCaptions.current = captionsWithDrafts;
  const lectureId = useRef("");
  lectureId.current = state?.sessionId || "";
  const displayedCaptions = frozenCaptions || liveCaptions.current;
  const selectingText = useRef(false);
  const [stockSaving, setStockSaving] = useState(false);
  const [savedSelection, setSavedSelection] = useState("");
  const [exportingStock, setExportingStock] = useState(false);
  const [stockOpen, setStockOpen] = useState(false);
  const selectionPopup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!selectionAction || !selectionPopup.current) return;
    const width = Math.ceil(selectionPopup.current.getBoundingClientRect().width);
    const x = Math.max(8, Math.min(selectionAction.x, window.innerWidth - width - 8));
    if (x !== selectionAction.x) setSelectionAction(current => current ? { ...current, x } : null);
  }, [selectionAction]);
  const [sending, setSending] = useState(false),
    [starting, setStarting] = useState(false),
    [online, setOnline] = useState(true);
  const [extensionPath, setExtensionPath] = useState(""),
    [frameBusy, setFrameBusy] = useState(false),
    [now, setNow] = useState(Date.now());
  const token = useRef("");
  const questionTimings = useRef(new QuestionTimings());
  const microphone = useRef<Awaited<ReturnType<typeof openMicrophone>> | null>(null);
  const microphoneSession = useRef<string | undefined>(undefined);
  const wantsCapture = useRef(false);
  const captureGeneration = useRef(0);
  const captureContext = useRef<{ lecture: string; source: string } | null>(null);
  const serverInstance = useRef<string | undefined>(undefined);
  const serverBuild = useRef<string | undefined>(undefined);
  const reconnecting = useRef(false);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reconnect = useRef<() => Promise<void>>(async () => {});
  const updateReloading = useRef(false);
  const autoStartAttempted = useRef(false);
  const pageActive = useRef(true);
  useEffect(() => () => { clearTimeout(reconnectTimer.current); void microphone.current?.cancel(); }, []);
  useEffect(() => {
    const release = () => {
      pageActive.current = false;
      if (updateReloading.current) return;
      if (!microphone.current && !(wantsCapture.current && captureContext.current?.source === "microphone")) return;
      wantsCapture.current = false;
      captureGeneration.current++;
      void microphone.current?.cancel();
      void fetch("/api/capture", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json", "X-Local-Token": token.current }, body: JSON.stringify({ enabled: false }) });
      microphone.current = null;
    };
    window.addEventListener("pagehide", release);
    const restore = () => { pageActive.current = true; };
    window.addEventListener("pageshow", restore);
    return () => { pageActive.current = false; window.removeEventListener("pagehide", release); window.removeEventListener("pageshow", restore); };
  }, []);
  const textarea = useRef<HTMLTextAreaElement | null>(null);
  const scrollBox = useRef<HTMLDivElement | null>(null);
  const subtitleScroll = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = scrollBox.current;
    if (!el) return;
    const sync = () => el.closest<HTMLElement>(".chat-pane")?.style.setProperty("--chat-scrollbar", Math.max(0, el.offsetWidth - el.clientWidth) + "px");
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    sync();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const update = () => {
      const selection = window.getSelection();
      const root = subtitleScroll.current;
      if (rightTab !== "subtitles" || !selection || selection.isCollapsed || !root?.contains(selection.anchorNode) || !root.contains(selection.focusNode)) {
        if (!selectingText.current) setFrozenCaptions(null);
        setSelectionAction(null); return;
      }
      const element = (node: Node | null) => node?.nodeType === Node.ELEMENT_NODE ? node as Element : node?.parentElement;
      if (!element(selection.anchorNode)?.closest(".subtitle-pair") || !element(selection.focusNode)?.closest(".subtitle-pair")) { setSelectionAction(null); return; }
      const text = selection.toString().trim();
      if (!text || text.length > 4000) { setSelectionAction(null); return; }
      const caret = document.createRange();
      caret.setStart(selection.focusNode!, selection.focusOffset);
      caret.collapse(true);
      const lineRects = [...selection.getRangeAt(0).getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
      const rect = [...caret.getClientRects()].find(rect => rect.height > 0) || lineRects.at(-1);
      if (!rect) { setSelectionAction(null); return; }
      setFrozenCaptions(current => current || liveCaptions.current);
      setSelectionAction({ text, lectureId: lectureId.current, x: Math.max(8, Math.min(rect.left, window.innerWidth - 80)), y: Math.max(8, rect.top - 38) });
    };
    const finish = () => { selectingText.current = false; update(); };
    document.addEventListener("selectionchange", update);
    document.addEventListener("pointerup", finish);
    document.addEventListener("pointercancel", finish);
    window.addEventListener("resize", update);
    update();
    return () => { document.removeEventListener("selectionchange", update); document.removeEventListener("pointerup", finish); document.removeEventListener("pointercancel", finish); window.removeEventListener("resize", update); };
  }, [rightTab]);
  const scrollState = useRef<Record<"chat" | "subtitles", ScrollPosition>>({
    chat: { top: 0, follow: true },
    subtitles: { top: 0, follow: true },
  });

  const api = useCallback(async (path: string, body?: unknown, method?: "DELETE") => {
    const res = await fetch("/api/" + path, {
      method: method || (body === undefined ? "GET" : "POST"),
      headers: {
        "Content-Type": "application/json",
        "X-Local-Token": token.current,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.headers.get("content-type")?.includes("application/json"))
      throw new Error(
        "APIの更新が反映されていません。アプリを再読み込みしてください。",
      );
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error || "接続に失敗しました。"), { status: res.status });
    return data;
  }, []);
  const loadMessageScreen = useCallback((id: string) => api(`messages/${encodeURIComponent(id)}/screen`), [api]);
  const loadSlides = useCallback(() => api(`lectures/${encodeURIComponent(slidesLecture!.id)}/slides`), [api, slidesLecture]);
  const loadSlide = useCallback((id: string) => api(`lectures/${encodeURIComponent(slidesLecture!.id)}/slides/${encodeURIComponent(id)}`), [api, slidesLecture]);
  useEffect(() => {
    let source: EventSource | undefined,
      disposed = false,
      pair: ReturnType<typeof setInterval> | undefined;
    async function initialize() {
      try {
        const data = await api("bootstrap");
        if (disposed) return;
        token.current = data.token;
        const today = updateResume.current?.lectureId === data.state.sessionId ? data : await api("lectures/today", {});
        if (disposed) return;
        setState(today.state);
        setMessages(today.messages);
        serverInstance.current = data.instanceId;
        serverBuild.current = data.buildId;
        wantsCapture.current = updateResume.current?.capture ?? today.state.capture;
        captureContext.current = { lecture: today.state.sessionId, source: today.state.inputSource };
        clearUpdateResume();
        setExtensionPath(data.extensionPath);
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
            void reconnect.current();
          opened = true;
        };
        source.onerror = () => {
          setOnline(false);
          captureGeneration.current++;
          void microphone.current?.cancel();
          microphone.current = null;
        };
        source.onmessage = (event) => {
          const item = JSON.parse(event.data);
          if (item.type === "state") setState(item.state);
          if (item.type === "message")
            setMessages((old) =>
              old.some((m) => m.id === item.message.id)
                ? old
                : [...old, item.message],
            );
          if (item.type === "delta") {
            if (item.delta) questionTimings.current.received(item.requestId, item.id, false, document.visibilityState === "visible");
            setMessages((old) =>
              old.map((m) =>
                m.id === item.id ? { ...m, text: m.text + item.delta } : m,
              ),
            );
          }
          if (item.type === "complete") {
            if (item.text) questionTimings.current.received(item.requestId, item.id, true, document.visibilityState === "visible");
            setMessages((old) =>
              old.map((m) =>
                m.id === item.id ? { ...m, text: item.text } : m,
              ),
            );
          }
          if (item.type === "message-context")
            setMessages(old => old.map(message => message.id === item.id ? { ...message, context: item.context } : message));
          if (item.type === "reset") {
            questionTimings.current.jobs.clear();
            setMessages(item.messages);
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
  const lastMessage = messages.at(-1);
  useLayoutEffect(() => {
    questionTimings.current.rendered(messages, done => requestAnimationFrame(() => requestAnimationFrame(done)), row => {
      void api("question-timing", row).catch(() => console.warn("質問の表示時間を保存できませんでした。"));
    }, () => document.visibilityState === "visible");
  }, [messages, api]);
  useEffect(() => () => questionTimings.current.jobs.clear(), []);
  const subtitleContent = useMemo(() => JSON.stringify(displayedCaptions.map(caption => [caption.id, caption.text, caption.translation, caption.provisional])), [displayedCaptions]);
  useEffect(() => {
    selectingText.current = false;
    setFrozenCaptions(null); setSelectionAction(null); setSavedSelection("");
    window.getSelection()?.removeAllRanges();
  }, [state?.sessionId]);
  useLayoutEffect(() => {
    const el = scrollBox.current;
    if (!el) return;
    const saved = scrollState.current.chat;
    if (saved.follow) { el.scrollTop = el.scrollHeight; saved.top = el.scrollTop; }
  }, [lastMessage?.id, lastMessage?.text]);
  useLayoutEffect(() => {
    const el = subtitleScroll.current;
    if (!el || rightTab !== "subtitles") return;
    const saved = scrollState.current.subtitles;
    // Preserve the current selection while captions or translations update.
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && el.contains(selection.anchorNode)) return;
    if (saved.follow) { el.scrollTop = el.scrollHeight; saved.top = el.scrollTop; }
  }, [rightTab, subtitleContent]);
  useEffect(() => {
    const el = textarea.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = Math.min(el.scrollHeight, 140) + "px";
    }
  }, [input]);

  useEffect(() => {
    if (!state || autoStartAttempted.current) return;
    autoStartAttempted.current = true;
    if (updateResume.current?.capture === false) return;
    if (!state.capture || (state.inputSource === "microphone" && !microphone.current)) void start();
  }, [state?.capture, state?.inputSource]);

  async function beginCapture(source: AppState["inputSource"]) {
    wantsCapture.current = true;
    const generation = ++captureGeneration.current;
    captureContext.current = { lecture: lectureId.current, source };
    try {
      if (source === "microphone") {
        const { session } = await api("microphone/start", { previousSession: microphoneSession.current });
        if (!pageActive.current || !wantsCapture.current || generation !== captureGeneration.current) return;
        microphoneSession.current = session;
        const recording = await openMicrophone(
          chunk => api("microphone/chunk", { ...chunk, session }),
          error => {
            if (generation !== captureGeneration.current || !wantsCapture.current) return;
            microphone.current = null;
            if (connectionError(error)) { void reconnect.current(); return; }
            wantsCapture.current = false;
            setError(error.message);
            void api("capture", { enabled: false }).catch(() => {});
          },
        );
        if (!pageActive.current || !wantsCapture.current || generation !== captureGeneration.current) { await recording.cancel(); return; }
        microphone.current = recording;
      }
      const result = await api("capture", { enabled: true });
      if (generation === captureGeneration.current) setState(result.state);
    } catch (e) {
      if (generation === captureGeneration.current) { await microphone.current?.cancel(); microphone.current = null; }
      throw e;
    }
  }
  async function endCapture() {
    wantsCapture.current = false;
    captureGeneration.current++;
    clearTimeout(reconnectTimer.current);
    await microphone.current?.stop();
    microphone.current = null;
    const result = await api("capture", { enabled: false });
    setState(result.state);
  }
  async function start() {
    setError("");
    setStarting(true);
    try { await beginCapture(state?.inputSource || "teams"); }
    catch (e) { wantsCapture.current = false; setError((e as Error).message); }
    finally { setStarting(false); }
  }
  async function stop() {
    setStarting(true);
    try { await endCapture(); }
    catch (e) { setError((e as Error).message); }
    finally { setStarting(false); }
  }
  async function changeInput(value: string) {
    const source = value === "microphone" ? "microphone" : "teams";
    if (!state || starting) return;
    const resume = state.capture && state.inputSource !== source;
    setError("");
    setStarting(true);
    try {
      if (resume) await endCapture();
      if (source === "teams") {
        const tabId = Number(value.slice(6));
        await api("teams", { tabId });
        setState(current => current ? { ...current, selectedTab: tabId } : current);
      }
      if (source !== state.inputSource) {
        const result = await api("input", { source });
        setState(result.state);
      }
      if (resume) await beginCapture(source);
    } catch (e) { setError((e as Error).message); }
    finally { setStarting(false); }
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    await sendQuestion(input, true);
  }
  async function sendQuestion(value: string, clearDraft = false, selectedQuote?: string, operation?: "slide-translation") {
    const question = value.trim();
    const quote = operation ? "" : selectedQuote ?? questionQuote;
    const text = quote ? quote.split("\n").map(line => "> " + line).join("\n") + "\n\n" + question : question;
    if (!question || sending || !state || !online) return;
    if (text.length > 6000) { setError("引用と質問を合わせて6000文字以内にしてください。"); return; }
    const requestId = crypto.randomUUID();
    questionTimings.current.start(requestId);
    setSending(true);
    setError("");
    scrollState.current.chat.follow = true;
    try {
      await api("chat", { text, requestId, operation, captureScreen: (operation === "slide-translation" || screenWithQuestion || ctrlScreenHeld.current) && state.capture });
      questionTimings.current.ack(requestId);
      if (!operation && selectedQuote === undefined) setQuestionQuote(current => current === quote ? "" : current);
      if (clearDraft) setInput((draft) => draft.trim() === question ? "" : draft);
      textarea.current?.focus();
    } catch (e) {
      questionTimings.current.drop(requestId);
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  }
  function explainSelection() {
    if (!selectionAction || sending || !online) return;
    void sendQuestion(EXPLAIN_SELECTED_ENGLISH, false, selectionAction.text);
    void stockSelection(selectionAction);
    setSelectionAction(null);
    window.getSelection()?.removeAllRanges();
  }
  async function stockSelection(selected = selectionAction) {
    if (!selected || !online) return;
    setStockSaving(true);
    setError("");
    try {
      await api("english-stock", { text: selected.text, lectureId: selected.lectureId });
      setSavedSelection(selected.lectureId + ":" + selected.text);
    } catch (e) { setError((e as Error).message); }
    finally { setStockSaving(false); }
  }
  async function exportStock(scope: "lecture" | "all") {
    if (!state || exportingStock) return;
    setExportingStock(true);
    setError("");
    try {
      const data = await api(`english-stock/export?scope=${scope}&lectureId=${encodeURIComponent(state.sessionId)}`);
      const url = URL.createObjectURL(new Blob([data.markdown], { type: "text/markdown;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url; link.download = data.filename; document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setError((e as Error).message); }
    finally { setExportingStock(false); }
  }
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.repeat || event.isComposing || !selectionAction) return;
      if (document.querySelector("dialog[open]")) return;
      if ((event.target as Element | null)?.closest?.("input,textarea,select,[contenteditable='true']")) return;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !subtitleScroll.current?.contains(selection.anchorNode) || !subtitleScroll.current.contains(selection.focusNode)) return;
      const key = event.key.toLowerCase();
      if (key === "e" && !sending && online) { event.preventDefault(); explainSelection(); }
      if (key === "s" && !stockSaving && online) { event.preventDefault(); void stockSelection(); }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [selectionAction, sending, stockSaving, online]);
  const active = !!state?.capture;
  const stale = !!state?.lastCaptionAt && now - state.lastCaptionAt > 45000;
  const captionStatus = !online
    ? "再接続中"
    : !active
      ? "待機中"
      : state?.inputSource === "microphone"
        ? "PCマイクで文字起こし中"
      : !state?.extension
        ? "拡張機能が未接続"
        : !state.lastCaptionAt
          ? "字幕の取得を確認中"
          : stale
            ? "字幕の更新待ち"
            : "講義を取り込み中";
  const resizeTo = (width: number) => {
    setWidthPreset(null);
    setSidebarWidth(
      Math.max(
        220,
        Math.min(width, (layout.current?.clientWidth || 1000) - 360),
      ),
    );
  };
  const newThread = () =>
    api("chat/new", {})
      .then(() => {
          setError("");
      })
      .catch((e) => setError(e.message));
  async function toggleHistory() {
    try {
      if (historyOpen) {
        setHistoryOpen(false);
        return;
      }
      setChats((await api("chats")).chats);
      setHistoryOpen(true);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function selectThread(id: string) {
    try {
      scrollState.current.chat.follow = true;
      const data = await api("chats/select", { id });
      setMessages(data.messages);
      setHistoryOpen(false);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function screenAction() {
    setFrameBusy(true);
    setError("");
    try { await api("frame/capture", {}); }
    catch (e) { setError((e as Error).message); }
    finally { setFrameBusy(false); }
  }
  async function renameLecture(event: React.FormEvent) {
    event.preventDefault();
    if (!editingLecture || !lectureNameDraft.trim() || renamingLecture) return;
    setRenamingLecture(true);
    try {
      const data = await api("lectures/rename", { id: editingLecture, title: lectureNameDraft.trim() });
      setState(data.state);
      setLectures(data.lectures);
      setEditingLecture(null);
    } catch (e) { setError((e as Error).message); }
    finally { setRenamingLecture(false); }
  }
  async function changeLecture(id?: string) {
    wantsCapture.current = false;
    captureGeneration.current++;
    clearTimeout(reconnectTimer.current);
    setChangingLecture(true);
    setError("");
    try {
      if (microphone.current) { await microphone.current.stop(); microphone.current = null; }
      const data = await api(id ? "lectures/select" : "lectures/new", id ? { id } : {});
      setState(data.state);
      setMessages(data.messages);
      setInput("");
      setQuestionQuote("");
      setHistoryOpen(false);
      scrollState.current = { chat: { top: 0, follow: true }, subtitles: { top: 0, follow: true } };
      if (lectureMenu.current) lectureMenu.current.open = false;
    } catch (e) { setError((e as Error).message); }
    finally { setChangingLecture(false); }
  }
  const screenError = active && ["unreadable", "ambiguous"].includes(state?.screenHealth?.status || "") ? state?.screenHealth?.message : null;
  const [dismissedNotices, setDismissedNotices] = useState<Set<string>>(new Set());
  const notices = [{ source: "local", text: error }, { source: "ai", text: state?.ai.error }, { source: "translation", text: state?.translationError }, { source: "translator", text: state?.translator.error }, { source: "screen", text: screenError }];
  const notice = visibleNotice(notices, dismissedNotices);
  useEffect(() => {
    setDismissedNotices(previous => retainDismissed(notices, previous));
  }, [error, state?.ai.error, state?.translationError, state?.translator.error, screenError]);
  reconnect.current = async () => {
    if (reconnecting.current || !pageActive.current) return;
    reconnecting.current = true;
    clearTimeout(reconnectTimer.current);
    try {
      const data = await api("bootstrap");
      if (!pageActive.current) return;
      if (serverBuild.current && data.buildId && serverBuild.current !== data.buildId) {
        saveUpdateResume({ input, quote: questionQuote, lectureId: data.state.sessionId, capture: wantsCapture.current });
        captureGeneration.current++;
        await microphone.current?.cancel(); microphone.current = null;
        await api("capture", { enabled: false }).catch(() => {});
        updateReloading.current = true;
        location.reload();
        return;
      }
      const restarted = serverInstance.current !== data.instanceId;
      serverInstance.current = data.instanceId;
      serverBuild.current = data.buildId;
      setMessages(data.messages); setState(data.state); setOnline(true);
      if (captureContext.current && (captureContext.current.lecture !== data.state.sessionId || captureContext.current.source !== data.state.inputSource)) wantsCapture.current = false;
      if (!wantsCapture.current) return;
      if (data.state.inputSource === "microphone" && (restarted || !microphone.current)) {
        await microphone.current?.cancel(); microphone.current = null;
        await beginCapture("microphone");
      } else if (!data.state.capture) await beginCapture(data.state.inputSource);
      setError("");
    } catch (e) {
      if (wantsCapture.current && pageActive.current && connectionError(e)) {
        setOnline(false);
        reconnectTimer.current = setTimeout(() => { void reconnect.current(); }, 3000);
      } else { wantsCapture.current = false; setError((e as Error).message); }
    } finally { reconnecting.current = false; }
  };
  return (
    <div
      className={"app" + (resizing ? " resizing" : "")}
      ref={layout}
      style={{ "--summary-width": sidebarWidth + "px" } as React.CSSProperties}
    >
      <header className="global-toolbar glass" aria-label="講義の接続と操作">
        <div className="workspace-brand" title="FDE Traning Companion">
          <Icon name="wave" />
          <span>FDE Traning Companion</span>
        </div>
        <details className="lecture-menu" ref={lectureMenu}
          onToggle={e => { if (e.currentTarget.open) api("lectures").then(data => setLectures(data.lectures)).catch(e => setError(e.message)); else setEditingLecture(null); }}>
          <summary title="講義を切り替え" aria-label="講義を切り替え"><span className="current-lecture-name">{state?.lectureTitle || "講義"}</span><span className="lecture-chevron"><Icon name="chevron-down" size={16} /></span></summary>
          <div className="lecture-list" role="menu" aria-label="講義履歴">
            <button role="menuitem" className="lecture-new" disabled={changingLecture || starting || !online} onClick={() => changeLecture()}><Icon name="plus" size={15} />新しい講義</button>
            {lectures.map(lecture => <div key={lecture.id} className={"lecture-row" + (lecture.id === state?.sessionId ? " current" : "")}>
              {editingLecture === lecture.id ? <form className="lecture-rename" onSubmit={renameLecture}>
                <input aria-label="講義名" autoFocus required maxLength={120} value={lectureNameDraft} onChange={e => setLectureNameDraft(e.target.value)}
                  onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); setEditingLecture(null); } }} />
                <button type="submit" className="icon-button" aria-label="講義名を保存" disabled={renamingLecture || !lectureNameDraft.trim() || !online}><Icon name="check" size={16} /></button>
                <button type="button" className="icon-button" aria-label="名前変更をキャンセル" onClick={() => setEditingLecture(null)}><Icon name="close" size={14} /></button>
              </form> : <>
                <button role="menuitem" className="lecture-select" aria-current={lecture.id === state?.sessionId ? "true" : undefined}
                  disabled={changingLecture || starting || !online} onClick={() => changeLecture(lecture.id)}>
                  <span className="lecture-name">{lecture.title}</span>
                  <time>{new Date(lecture.created).toLocaleDateString("ja-JP", { timeZone: "Asia/Kolkata" })} {time(lecture.created)}</time>
                </button>
                <button className="icon-button lecture-edit" aria-label={lecture.title + "の名前を変更"} title="講義名を変更"
                  disabled={changingLecture || !online} onClick={() => { setEditingLecture(lecture.id); setLectureNameDraft(lecture.title); }}><Icon name="edit" size={15} /></button>
              </>}
            </div>)}
          </div>
        </details>
        <button className="icon-button" title="AIに渡した画面" aria-label="AIに渡した画面を開く" disabled={!state || !online}
          onClick={() => state && setSlidesLecture({ id: state.sessionId, title: state.lectureTitle })}><Icon name="slides" size={17} /></button>
        <button className="icon-button" title="英語ストック" aria-label="英語ストックを開く" disabled={!state || !online} onClick={() => setStockOpen(true)}><Icon name="bookmark" size={17} /></button>
        <nav className="tabs width-presets" aria-label="表示幅のプリセット">
          <button title="質問を広く" aria-label="質問を広く" aria-pressed={widthPreset === "questions"} onClick={() => { resizeTo((layout.current?.clientWidth || window.innerWidth) * 0.3); setWidthPreset("questions"); }}><Icon name="layout-left" size={18} /></button>
          <button title="左右を半分ずつ" aria-label="左右を半分ずつ" aria-pressed={widthPreset === "balanced"} onClick={() => { resizeTo((layout.current?.clientWidth || window.innerWidth) * 0.5); setWidthPreset("balanced"); }}><Icon name="layout-equal" size={18} /></button>
          <button title="右ペインを広く" aria-label="右ペインを広く" aria-pressed={widthPreset === "translation"} onClick={() => { resizeTo((layout.current?.clientWidth || window.innerWidth) * 0.62); setWidthPreset("translation"); }}><Icon name="layout-right" size={18} /></button>
        </nav>
        <div className="global-connections">
            <label className="input-selector">
              <Icon name={state?.inputSource === "microphone" ? "microphone" : "teams"} size={15} />
              <select
                aria-label="字幕の入力元"
                title={state?.inputSource === "microphone" ? "マイク入力" : state?.teams.find(t => t.id === state.selectedTab)?.title}
                value={state?.inputSource === "microphone" ? "microphone" : state?.teams.some(t => t.id === state.selectedTab) ? `teams:${state.selectedTab}` : ""}
                disabled={!state || starting || !online}
                onChange={e => void changeInput(e.target.value)}
              >
                <option value="" disabled>
                  {state?.teams.length ? "入力元を選択" : "Teamsのタブなし"}
                </option>
                {state?.teams.map((t) => (
                  <option key={t.id} value={`teams:${t.id}`}>
                    {t.title
                      .replace(/^Chat\s*\|\s*/, "")
                      .replace(/\s*\|\s*Microsoft Teams$/, "")}
                  </option>
                ))}
                <option value="microphone">マイク入力</option>
              </select>
            </label>
          {state?.inputSource === "microphone" && (
            <label className="input-selector" title="画面を取得するTeamsタブ">
              <Icon name="screen" size={15} />
              <select aria-label="画面を取得するTeamsタブ" value={state.selectedTab ?? ""} disabled={starting || !online}
                onChange={e => { const tabId = Number(e.target.value); api("teams", { tabId }).then(() => setState(current => current ? { ...current, selectedTab: tabId } : current)).catch(e => setError(e.message)); }}>
                <option value="" disabled>画面のTeamsタブ</option>
                {state.teams.map(tab => <option key={tab.id} value={tab.id}>{tab.title.replace(/^Chat\s*\|\s*/, "").replace(/\s*\|\s*Microsoft Teams$/, "")}</option>)}
              </select>
            </label>
          )}
          <span
            className={
              "global-status " + (state?.ai.ready ? "ai-connected" : "warning")
            }
            title={state?.ai.ready ? "AI 接続済み" : "AI 未接続"}
          >
            <Icon name="wave" size={14} />
            <span>AI</span>
          </span>
          <span
            className={
              "global-status caption-status " +
              (active && (state?.inputSource === "microphone" || state?.extension) && !stale ? "connected" : "warning")
            }
            title={
              captionStatus +
              (state?.readerHealth?.method === "not-found"
                ? " · 字幕の文字要素が未検出"
                : "")
            }
          >
            <span
              className={
                "live-dot" +
                (active && (state?.inputSource === "microphone" || state?.extension) && !stale ? " live" : "")
              }
            />
            <span>
              {!active
                ? "停止中"
                : state?.inputSource === "microphone"
                  ? (stale || !state.lastCaptionAt ? "音声待ち" : state.captionCount + " 件")
                : !state?.extension
                  ? "字幕未接続"
                  : !state.lastCaptionAt
                    ? "字幕確認中"
                    : stale
                      ? "字幕更新待ち"
                      : state.captionCount + " 件"}
            </span>
          </span>
        </div>
        <div className="toolbar-actions">
          <button
            className={"capture-toggle" + (active ? " running" : "")}
            onClick={active ? stop : start}
            disabled={!state || starting || changingLecture || !online}
          >
            <Icon name={active ? "pause" : "play"} size={14} />
            <span>{starting ? "接続中" : active ? "停止" : "開始"}</span>
          </button>
          <button
            className="icon-button"
            onClick={screenAction}
            disabled={!active || !state?.extension || state.selectedTab == null || !online || frameBusy || starting}
            title={state?.screen ? "共有画面を取得" : state?.screenHealth?.message || "共有画面を取得"}
            aria-label="画面を取得"
          >
            <Icon name="screen" size={17} />
          </button>
          {!state?.extension && (
            <details className="global-setup">
              <summary title="拡張機能の設定" aria-label="拡張機能の設定">
                <Icon name="settings" size={16} />
              </summary>
              <div>
                <p>
                  chrome://extensions または edge://extensions
                  でデベロッパーモードを有効にし、このフォルダを読み込んでください。
                </p>
                <code>{extensionPath}</code>
              </div>
            </details>
          )}
        </div>
      </header>
      {slidesLecture && <SlideGallery title={slidesLecture.title} loadList={loadSlides} loadImage={loadSlide} onClose={() => setSlidesLecture(null)} />}
      {stockOpen && state && <EnglishStock key={state.sessionId} lectureId={state.sessionId} lectureTitle={state.lectureTitle} api={api} exporting={exportingStock} onExport={exportStock} onDelete={() => setSavedSelection("")} onClose={() => setStockOpen(false)} />}
      <section className="chat-pane glass">
        <main
          className="conversation pane-scroll"
          data-view="chat"
          ref={scrollBox}
          onWheel={event => { if (event.deltaY < 0) scrollState.current.chat.follow = false; }}
          onTouchMove={() => { scrollState.current.chat.follow = false; }}
          onScroll={() => {
            const el = scrollBox.current!;
            if (el.scrollTop === scrollState.current.chat.top) return;
            scrollState.current.chat = {
              top: el.scrollTop,
              follow: el.scrollHeight - el.scrollTop - el.clientHeight <= 2,
            };
          }}
        >
            <>
              <div className="message-list">
                {messages.map((message) => (
                  <MessageRow key={message.id} message={message} streaming={state?.busy === "answer" && message.id === lastMessage?.id} loadScreen={loadMessageScreen} />
                ))}
              </div>
            </>

        </main>
        {notice && (
          <div className="error error-notice" role="alert">
            <Icon name="warning" size={14} />
            <span>{notice.text}</span>
            <button
              className="icon-button"
              onClick={() => { setDismissedNotices(previous => new Set([...previous, noticeKey(notice)])); if (notice.source === "local") setError(""); }}
              aria-label="通知を閉じる"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        )}
        <div className="composer-wrap">
          {questionQuote && <div className="question-quote">
            <p>{questionQuote}</p>
            <button type="button" className="icon-button" aria-label="引用を外す" onClick={() => setQuestionQuote("")}><Icon name="close" size={13} /></button>
          </div>}
          <div className="quick-send" role="group" aria-label="クイック送信">
            {QUICK_QUESTIONS.map((question) => (
              <button
                key={question.text}
                type="button"
                title={question.text}
                aria-label={question.text}
                disabled={sending || !state || !online || state.busy === "answer" || (!!question.operation && (!state.capture || !state.extension || state.selectedTab == null))}
                onClick={() => sendQuestion(question.text, false, undefined, question.operation)}
              >
                {question.label}
              </button>
            ))}
          </div>
          <form className="composer" ref={composer} onSubmit={submit} onPointerDownCapture={event => { if (event.ctrlKey) enableCtrlScreen(); }}>
            <button type="button" className="icon-button question-screen-toggle" aria-label="送信時に共有画面を取得" aria-pressed={(screenWithQuestion || ctrlScreen) && active}
              title={ctrlScreen && active ? "画面を添付（Ctrlを離すとオフ）" : screenWithQuestion && active ? "画面添付を保持中（クリック、またはCtrlを押して離すと解除）" : "画面を添付（Ctrlを押しながら送信／クリックで保持）"}
              disabled={!active || !state?.extension || state.selectedTab == null || sending || starting || !online}
              onClick={() => setScreenWithQuestion(value => !value)}><Icon name="screen" size={16} /></button>
            <textarea
              ref={textarea}
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.ctrlKey) enableCtrlScreen();
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  if (input.trim()) submit(e);
                }
              }}
              placeholder={questionQuote ? "この引用について質問" : "質問を入力"}
              aria-label="講義について質問"
              maxLength={6000}
            />
            <div className="composer-bottom">
              <div>
                {state?.busy === "answer" ? (
                  <button
                    type="button"
                    className="composer-control cancel-answer"
                    onClick={() =>
                      api("cancel", {}).catch((e) => setError(e.message))
                    }
                    title="回答を停止"
                    aria-label="回答を停止"
                  >
                    <span className="stop-square" aria-hidden="true" />
                  </button>
                ) : (
                <button
                  type="submit"
                  className="composer-control send-button"
                  disabled={!input.trim() || sending || !state || !online}
                  aria-label="質問を送信"
                >
                  <Icon name="arrow" size={18} />
                </button>
                )}
              </div>
            </div>
          </form>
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
      <aside className="summary-pane" data-active={rightTab}>
        <nav className="right-tabs" aria-label="右ペインの表示">
          <button className="translation-tab" aria-pressed={rightTab === "subtitles"} onClick={() => setRightTab("subtitles")}><Icon name="translate" size={14} />原文・翻訳</button>
          <button className="summary-tab" aria-pressed={rightTab === "summary"} onClick={() => setRightTab("summary")}><Icon name="notes" size={14} />要約</button>
        </nav>
        <div className="right-window glass">
        <div className="summary-view" hidden={rightTab !== "summary"}>
        <header className="summary-toolbar">
          <div className="summary-update-meta">
            <span className="summary-updated-at">{state?.busy === "summary" ? "更新中" : state?.summaryAt ? time(state.summaryAt) + " 更新" : "自動更新"}</span>
            <span className="summary-word-count">{Math.min(state?.pendingWords || 0, 300)} / 300 語</span>
          </div>
          <button
            className="summary-create"
            title="現在の項目を最初から整理して更新"
            aria-label={state?.busy === "summary" ? "要約を更新中" : "要約を更新"}
            aria-busy={state?.busy === "summary"}
            disabled={!state?.captionCount || !!state?.busy || !online}
            onClick={() => api("summary", {}).catch((e) => setError(e.message))}
          >
            <Icon name="refresh" size={16} />
          </button>
          <div
            className="word-progress"
            role="progressbar"
            aria-label="自動更新までの字幕量"
            aria-valuemin={0}
            aria-valuemax={300}
            aria-valuenow={Math.min(state?.pendingWords || 0, 300)}
          >
            <span style={{ width: Math.min(100, (state?.pendingWords || 0) / 3) + "%" }} />
          </div>
        </header>
        <div className="summary-scroll pane-scroll">
          {state?.summary ? (
            <SummaryContent value={state.summary} />
          ) : (
            <p className="summary-pending">未生成</p>
          )}
          {state?.autoError && (
            <div className="summary-error error-notice" role="alert">
              <Icon name="warning" size={14} />
              <span>{state.autoError}</span>
            </div>
          )}
        </div>
        </div>
        <div className="translation-view" hidden={rightTab !== "subtitles"}>
          {!!displayedCaptions.length && (
            <div className="subtitle-labels">
              <span><Icon name="captions" size={14} />原文</span>
              <span><Icon name="translate" size={14} />日本語訳
                {draftTranslator.current?.status === "loading" && <small className="draft-translation-status">仮訳を準備中</small>}
                {["idle", "activation", "error"].includes(draftTranslator.current?.status || "") && <button className="draft-translation-setup" title="Chromeの英日モデルを読み込み、本翻訳までの仮訳を表示" onClick={() => void draftTranslator.current?.prepare()}>{draftTranslator.current?.status === "error" ? "仮訳を再試行" : "仮訳を有効化"}</button>}
              </span>
            </div>
          )}
        <div className="translation-scroll pane-scroll" ref={subtitleScroll}
          onWheel={event => { if (event.deltaY < 0) scrollState.current.subtitles.follow = false; }}
          onTouchMove={() => { scrollState.current.subtitles.follow = false; }}
          onPointerDown={event => {
            if (event.button === 0 && (event.target as Element).closest(".subtitle-pair")) {
              selectingText.current = true;
              setFrozenCaptions(current => current || liveCaptions.current);
            }
          }}
          onScroll={() => {
            const el = subtitleScroll.current!;
            if (el.scrollTop === scrollState.current.subtitles.top) return;
            scrollState.current.subtitles = { top: el.scrollTop, follow: el.scrollHeight - el.scrollTop - el.clientHeight <= 2 };
            setSelectionAction(null);
          }}>
            <div className="subtitles">
              {!displayedCaptions.length && (
                <div className="empty-transcript">
                  <Icon name="captions" size={30} />
                  <p>字幕なし</p>
                </div>
              )}
              {displayedCaptions.map((c) => (
                <CaptionRow key={c.id} id={c.id} text={c.text} at={c.at} translation={c.translation} provisional={c.provisional} />
              ))}
            </div>

        </div>
        </div>
        </div>
      </aside>
      {selectionAction && <div className="selection-question" ref={selectionPopup} role="toolbar" aria-label="選択した文章の操作"
        style={{ left: selectionAction.x, top: selectionAction.y }}
        onPointerDown={event => event.preventDefault()}>
        <button type="button" onClick={() => {
          setQuestionQuote(selectionAction.text);
          setSelectionAction(null);
          window.getSelection()?.removeAllRanges();
          requestAnimationFrame(() => textarea.current?.focus());
        }}><Icon name="chat" size={14} />引用</button>
        <button type="button" title="選択した英文を引用して解説を送信（E）" aria-keyshortcuts="e" disabled={sending || !state || !online} onClick={explainSelection}><Icon name="translate" size={14} />英語を解説</button>
        <button type="button" title="英語ストックに保存（S）" aria-keyshortcuts="s" disabled={stockSaving || !online} onClick={() => void stockSelection()}>
          <Icon name={savedSelection === selectionAction.lectureId + ":" + selectionAction.text ? "check" : "bookmark"} size={14} />{savedSelection === selectionAction.lectureId + ":" + selectionAction.text ? "保存済み" : "ストック"}
        </button>
      </div>}
    </div>
  );
}
function quoteText(children: React.ReactNode): string {
  return React.Children.toArray(children).map((child) => {
    if (typeof child === "string" || typeof child === "number") return String(child);
    if (React.isValidElement<{ children?: React.ReactNode }>(child)) return quoteText(child.props.children);
    return "";
  }).join("");
}

function CollapsedQuote({ children }: { children?: React.ReactNode }) {
  const firstLine = quoteText(children).trim().split(/\r?\n/)[0];
  return (
    <details className="quote-fold">
      <summary aria-label="引用を開閉">
        <span className="quote-preview">{firstLine || "引用"}</span>
        <span className="quote-open-label">引用</span>
      </summary>
      <blockquote>{children}</blockquote>
    </details>
  );
}

const timeFormat = new Intl.DateTimeFormat("ja-JP", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Asia/Kolkata",
});
const time = (at: number) => timeFormat.format(at);

const MessageRow = React.memo(function MessageRow({
  message,
  streaming,
  loadScreen,
}: {
  message: Message;
  streaming: boolean;
  loadScreen: (id: string) => Promise<{ image: string }>;
}) {
  const translation = useMemo(() => {
    try { return JSON.parse(message.context || "null")?.translatedSlide as SlideTranslation | undefined; } catch { return undefined; }
  }, [message.context]);
  return (
    <article className={"message " + message.role}>
      <div className="message-content">
        <small>
          {message.role !== "user" && (
            <span className="assistant-mark">
              <Icon name="wave" size={13} />
            </span>
          )}
          {message.role === "user" ? "あなた" : "Companion"}
          <time>{time(message.at)}</time>
          {message.role === "assistant" && message.text && !translation && (
            <CopyButton
              text={message.text}
              label="返答をコピー"
              className="message-copy"
              disabled={streaming}
            />
          )}
        </small>
        <div className="markdown">
          {translation ? <TranslatedSlide id={message.id} translation={translation} load={loadScreen} /> : message.text ? (
            <MarkdownText
              text={message.text}
              preserveLineBreaks={message.role === "user"}
              streaming={streaming}
            />
          ) : (
            <p className="thinking">
              <span />
              <span />
              <span />
              {streaming ? "回答中" : "停止"}
            </p>
          )}
        </div>
        {message.role === "user" && (
          <ScreenAttachment message={message} load={loadScreen} />
        )}
      </div>
    </article>
  );
});

const CaptionRow = React.memo(function CaptionRow({
  id,
  text,
  at,
  translation,
  provisional,
}: Pick<AppState["captions"][number], "id" | "text" | "at" | "translation" | "provisional">) {
  return (
    <article className="subtitle-pair" data-caption-id={id}>
      <div lang="en">
        <p>
          <time className="caption-time">{time(at)}</time>
          {text}
        </p>
      </div>
      <div lang="ja">
        <p
          className={provisional ? "translation-draft" : translation ? "" : "translation-pending"}
          title={provisional ? "Chromeの仮訳。本翻訳が届くと置き換わります。" : translation ? undefined : "翻訳待ち"}
        >
          {provisional && <span className="draft-badge">仮</span>}
          {translation || "—"}
        </p>
      </div>
    </article>
  );
});

const ScreenAttachment = React.memo(function ScreenAttachment({ message, load }: { message: Message; load: (id: string) => Promise<{ image: string }> }) {
  const screen = useMemo(() => {
    try { return JSON.parse(message.context || "null")?.screen as { status: string; frameId?: string } | undefined; }
    catch { return undefined; }
  }, [message.context]);
  const [image, setImage] = useState("");
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  if (!screen) return null;
  const labels: Record<string, string> = { waiting: "画面取得待ち", capturing: "画面を取得中", captured: "画面取得済み", sent: "画面付きで送信済み", failed: "画面取得に失敗", cancelled: "画面取得を中止" };
  const label = labels[screen.status];
  if (!label) return null;
  if (!screen.frameId) return <div className="message-screen-status" role="status"><Icon name={screen.status === "failed" ? "warning" : "screen"} size={13} />{label}</div>;
  return <details className="message-screen" onToggle={async event => {
    if (!event.currentTarget.open || image || loading) return;
    setLoading(true); setError(false);
    try {
      const result = await load(message.id);
      if (typeof result.image !== "string" || !result.image.startsWith("data:image/jpeg;base64,")) throw new Error("Invalid screenshot");
      setImage(result.image);
    } catch { setError(true); }
    finally { setLoading(false); }
  }}>
    <summary><Icon name="screen" size={13} />{label}</summary>
    {image ? <>
      <button type="button" className="screenshot-thumbnail" aria-label="添付した画面を拡大" onClick={() => dialog.current?.showModal()}><img src={image} alt="この質問に添付した共有画面" /></button>
      <dialog ref={dialog} className="screenshot-preview" aria-label="添付した共有画面" onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
        <button type="button" className="icon-button" aria-label="画像を閉じる" onClick={() => dialog.current?.close()}><Icon name="close" size={16} /></button>
        <img src={image} alt="この質問に添付した共有画面" />
      </dialog>
    </> : <span className="screenshot-loading" role="status">{error ? "画像を表示できません" : "画像を読み込み中"}</span>}
  </details>;
});

function CopyButton({ text, label, className = "", disabled = false }: { text: string; label: string; className?: string; disabled?: boolean }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const title = status === "copied" ? "コピーしました" : status === "failed" ? "コピーできませんでした" : label;
  return <button type="button" className={`icon-button copy-button ${className}`} aria-label={label} title={title} disabled={disabled}
    onClick={async () => {
      clearTimeout(timer.current);
      try { await navigator.clipboard.writeText(text); setStatus("copied"); }
      catch { setStatus("failed"); }
      timer.current = setTimeout(() => setStatus("idle"), 1800);
    }}><Icon name={status === "copied" ? "check" : status === "failed" ? "close" : "copy"} size={14} /></button>;
}

const MarkdownText = React.memo(function MarkdownText({ text, streaming = false, preserveLineBreaks = false }: { text: string; streaming?: boolean; preserveLineBreaks?: boolean }) {
  const components = useMemo<Components>(() => ({
    blockquote: ({ children }) => <CollapsedQuote>{children}</CollapsedQuote>,
    pre: ({ node, children, ...props }) => {
      const child = React.Children.toArray(children)[0];
      const code = React.isValidElement<{ className?: string; children?: React.ReactNode }>(child) ? String(child.props.children ?? "") : "";
      const diagram = React.isValidElement<{ className?: string }>(child) && /\blanguage-(mermaid|mmd)\b/i.test(child.props.className || "");
      return <div className={`code-block${diagram ? " diagram-block" : ""}`}>
        <CopyButton text={code} label={diagram ? "図のコードをコピー" : "コードをコピー"} disabled={streaming || !code} />
        {diagram ? <MermaidDiagram source={code.trim()} streaming={streaming} /> : <pre {...props}>{children}</pre>}
      </div>;
    },
    table: ({ node, ...props }) => <div className="table-scroll"><table {...props} /></div>,
  }), [streaming]);
  return (
    <ReactMarkdown
      remarkPlugins={preserveLineBreaks ? [remarkGfm, remarkMath, remarkBreaks] : [remarkGfm, remarkMath]}
      rehypePlugins={[[rehypeKatex, { trust: false, strict: "ignore" }]]}
      components={components}
    >
      {normalizeMarkdown(text)}
    </ReactMarkdown>
  );
});
type SummaryPoint = { title: string; details: string[]; example: string };
function SummaryContent({ value }: { value: string }) {
  let summary: {
    topic: string;
    points: SummaryPoint[];
    terms: { term: string; meaning: string }[];
  };
  try {
    const parsed = JSON.parse(value);
    if (
      typeof parsed.topic !== "string" ||
      !Array.isArray(parsed.points) ||
      !Array.isArray(parsed.terms)
    )
      throw new Error();
    summary = {
      ...parsed,
      points: parsed.points.map((point: SummaryPoint | string) =>
        typeof point === "string"
          ? { title: "", details: [point], example: "" }
          : point,
      ),
    };
  } catch {
    return (
      <div className="markdown summary-markdown">
        <MarkdownText text={value} />
      </div>
    );
  }
  return (
    <div className="fixed-summary markdown">
      <section className="summary-topic-section">
        <h3>テーマ</h3>
        <p className="summary-topic">{summary.topic || "—"}</p>
      </section>
      <section>
        <h3>
          <Icon name="notes" size={13} />
          要点
        </h3>
        {summary.points.length ? (
          <ol className="summary-cards">
            {summary.points.map((point, i) => (
              <li className="summary-card" key={i}>
                {point.title && <h4>{point.title}</h4>}
                <ul>
                  {point.details.map((detail, j) => (
                    <li key={j}>
                      <MarkdownText text={detail} />
                    </li>
                  ))}
                </ul>
                {point.example && (
                  <div className="point-example">
                    <span>例</span>
                    <MarkdownText text={point.example} />
                  </div>
                )}
              </li>
            ))}
          </ol>
        ) : (
          <p className="summary-pending">—</p>
        )}
      </section>
      <section>
        <h3>
          <Icon name="translate" size={13} />
          用語
        </h3>
        {summary.terms.length ? (
          <dl className="summary-terms">
            {summary.terms.map((item, i) => (
              <div key={i}>
                <dt>{item.term}</dt>
                <dd>{item.meaning}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="summary-pending">—</p>
        )}
      </section>
    </div>
  );
}
function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, string> = {
    copy: "M9 8h11v13H9zM15 8V3H4v13h5",
    warning: "M12 3 2 21h20L12 3Zm0 6v5m0 3v1",
    refresh: "M20 7v5h-5M4 17v-5h5m11 0a8 8 0 0 0-14-5M4 12a8 8 0 0 0 14 5",
    "layout-left": "M3 4h18v16H3zM16 4v16",
    "layout-equal": "M3 4h18v16H3zM12 4v16",
    "layout-right": "M3 4h18v16H3zM10 4v16",
    edit: "m15 4 5 5M4 20l4-1 12-12-4-4L4 15z",
    check: "m5 12 4 4 10-10",
    "chevron-down": "m6 9 6 6 6-6",
    history: "M4 5v5h5M4 10a8 8 0 1 1 1 7m7-12v7l4 2",
    teams: "M3 7h8v12H3zM13 8h7v10h-7M5 3h4v2H5zM15 3h3v3h-3z",
    microphone: "M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0V6Zm-3 6a6 6 0 0 0 12 0m-6 6v3m-3 0h6",
    settings: "M4 7h16M4 17h16M8 4v6M16 14v6",
    notes: "M6 3h9l3 3v15H6zM14 3v5h4M9 12h6M9 16h6",
    translate:
      "M3 5h12M9 3v2M5 8c2 5 6 8 10 9M13 8c-2 5-5 8-10 10m13-8 5 11m-7-3h8",
    wave: "M4 9v6m4-10v14m4-17v20m4-17v14m4-10v6",
    chat: "M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3V6a2 2 0 0 1 1-2Z",
    captions: "M4 5h16v14H4zM7 10h4m2 0h4M7 14h3m2 0h5",
    plus: "M12 5v14M5 12h14",
    screen: "M3 4h18v13H3zM8 21h8m-4-4v4",
    slides: "M7 3h14v14H7zM3 7v14h14M10 13l3-3 5 5M16 7h1",
    bookmark: "M6 3h12v18l-6-4-6 4V3Z",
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
