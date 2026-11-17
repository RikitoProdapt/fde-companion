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
  const back = () => { setSelected(null); requestAnimationFrame(() => selectedButton.current?.focus()); };
  return <dialog ref={dialog} className="slide-gallery" aria-label="AIに渡した画面" onClose={onClose}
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
          {selected && <figure className="slide-expanded"><img src={selected.image} alt={`AIに渡した画面 ${slideTime(selected.slide.at)}`} /><figcaption>{slideTime(selected.slide.at)}</figcaption></figure>}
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
