import { useEffect, useRef, useState } from "react";

type Slide = { id: string; at: number };
type LoadImage = (id: string) => Promise<{ image: string }>;
const slideTime = (at: number) => new Date(at).toLocaleTimeString("ja-JP", {
  timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

export function SlideGallery({ title, loadList, loadImage, onClose }: {
  title: string;
  loadList: () => Promise<{ slides: Slide[] }>;
  loadImage: LoadImage;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [slides, setSlides] = useState<Slide[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<{ slide: Slide; image: string } | null>(null);
  const [previewError, setPreviewError] = useState(false);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const expanded = useRef<HTMLElement>(null);
  const selectedButton = useRef<HTMLButtonElement | null>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    let disposed = false;
    setLoading(true); setError(false);
    loadList().then(data => { if (!disposed) setSlides(data.slides); })
      .catch(() => { if (!disposed) setError(true); })
      .finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, [loadList, attempt]);
  useEffect(() => { expanded.current?.focus({ preventScroll: true }); }, [selected?.slide.id, selected?.image]);
  useEffect(() => {
    if (!selected || selected.image) return;
    let disposed = false;
    const id = selected.slide.id;
    setPreviewError(false);
    loadImage(id).then(data => {
      if (!data.image.startsWith("data:image/jpeg;base64,")) throw new Error("Invalid image");
      if (!disposed) setSelected(current => current?.slide.id === id ? { ...current, image: data.image } : current);
    }).catch(() => { if (!disposed) setPreviewError(true); });
    return () => { disposed = true; };
  }, [selected?.slide.id, selected?.image, loadImage, previewAttempt]);
  const selectedIndex = selected ? slides.findIndex(slide => slide.id === selected.slide.id) : -1;
  const move = (direction: number) => setSelected(current => {
    if (!current) return current;
    const next = slides[slides.findIndex(slide => slide.id === current.slide.id) + direction];
    return next ? { slide: next, image: "" } : current;
  });
  const back = () => { setSelected(null); requestAnimationFrame(() => selectedButton.current?.focus()); };
  return <dialog ref={dialog} className="slide-gallery" aria-label="AIに渡した画面" onClose={onClose}
    onKeyDown={event => {
      if (!selected || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
      event.preventDefault();
      move(event.key === "ArrowLeft" ? -1 : 1);
    }}
    onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
    <header>
      <div><strong>AIに渡した画面</strong><span>{title}{!loading && !error ? ` · ${slides.length}枚` : ""}</span></div>
      {selected && <button type="button" onClick={back}>一覧へ</button>}
      <button type="button" className="icon-button" aria-label="画面一覧を閉じる" onClick={() => dialog.current?.close()}>×</button>
    </header>
    <div className="slide-gallery-content pane-scroll">
      {loading ? <p role="status">読み込み中</p> : error ? <div className="error-notice" role="alert">一覧を読み込めませんでした。<button onClick={() => setAttempt(value => value + 1)}>再試行</button></div>
        : !slides.length ? <p role="status">この講義でAIに渡した画面はまだありません。</p>
        : <>
          <div className="slide-grid" hidden={!!selected}>{slides.map(slide => <SlideThumbnail key={slide.id} slide={slide} load={loadImage}
            onOpen={(image, button) => { selectedButton.current = button; setSelected({ slide, image }); }} />)}</div>
          {selected && <figure className="slide-expanded" ref={expanded} tabIndex={-1}>
            <div className="slide-image">
              {selected.image ? <img src={selected.image} alt={`AIに渡した画面 ${slideTime(selected.slide.at)}`} />
                : previewError ? <div className="error-notice" role="alert">画像を読み込めませんでした。<button onClick={() => setPreviewAttempt(value => value + 1)}>再試行</button></div>
                : <p role="status">画像を読み込み中</p>}
            </div>
            <figcaption className="slide-navigation">
              <button type="button" className="icon-button" aria-label="前の画像" title="前の画像（←）" disabled={selectedIndex <= 0} onClick={() => move(-1)}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg></button>
              <span>{selectedIndex + 1} / {slides.length} · {slideTime(selected.slide.at)}</span>
              <button type="button" className="icon-button" aria-label="次の画像" title="次の画像（→）" disabled={selectedIndex >= slides.length - 1} onClick={() => move(1)}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg></button>
            </figcaption>
          </figure>}
        </>}
    </div>
  </dialog>;
}

function SlideThumbnail({ slide, load, onOpen }: {
  slide: Slide; load: LoadImage; onOpen: (image: string, button: HTMLButtonElement) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  const [image, setImage] = useState("");
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    });
    if (button.current) observer.observe(button.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    setError(false);
    load(slide.id).then(data => {
      if (!data.image.startsWith("data:image/jpeg;base64,")) throw new Error("Invalid image");
      if (!disposed) setImage(data.image);
    }).catch(() => { if (!disposed) setError(true); });
    return () => { disposed = true; };
  }, [visible, slide.id, load, attempt]);
  return <button ref={button} type="button" className="slide-thumbnail" aria-label={`${slideTime(slide.at)}の画面${error ? "を再読み込み" : "を拡大"}`}
    aria-busy={visible && !image && !error} onClick={() => {
      if (error) setAttempt(value => value + 1);
      else if (image && button.current) onOpen(image, button.current);
    }}>
    {image ? <img src={image} alt="" /> : <span>{error ? "取得失敗 · 再試行" : "読み込み中"}</span>}
    <time>{slideTime(slide.at)}</time>
  </button>;
}
