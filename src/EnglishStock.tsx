import { useEffect, useRef, useState } from "react";

type Item = { id: string; session: string; text: string; created: number; lectureTitle: string };
type Props = {
  lectureId: string;
  lectureTitle: string;
  api: (path: string, body?: unknown, method?: "DELETE") => Promise<{ items?: Item[] }>;
  exporting: boolean;
  onExport: (scope: "lecture" | "all") => Promise<void>;
  onDelete: () => void;
  onClose: () => void;
};

export function EnglishStock({ lectureId, lectureTitle, api, exporting, onExport, onDelete, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [scope, setScope] = useState<"lecture" | "all">("lecture");
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [deleting, setDeleting] = useState<string | null>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    let disposed = false;
    setLoading(true); setError("");
    api(`english-stock?scope=${scope}&lectureId=${encodeURIComponent(lectureId)}`)
      .then(data => { if (!disposed) setItems(data.items || []); })
      .catch(e => { if (!disposed) setError(e.message); })
      .finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, [api, scope, lectureId, retry]);
  async function remove(item: Item) {
    if (deleting) return;
    setDeleting(item.id); setError("");
    try {
      await api(`english-stock/${encodeURIComponent(item.id)}`, { lectureId: item.session }, "DELETE");
      setItems(current => current.filter(row => row.id !== item.id));
      onDelete();
    } catch (e) { setError((e as Error).message); }
    finally { setDeleting(null); }
  }
  return <dialog ref={dialog} className="english-stock-dialog" aria-label="英語ストック" onClose={onClose}
    onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
    <header>
      <strong>英語ストック</strong>
      <button className="icon-button" aria-label="英語ストックを閉じる" onClick={() => dialog.current?.close()}>×</button>
    </header>
    <div className="stock-controls">
      <nav aria-label="ストックの表示範囲">
        <button aria-pressed={scope === "lecture"} disabled={!!deleting} onClick={() => setScope("lecture")}>この講義</button>
        <button aria-pressed={scope === "all"} disabled={!!deleting} onClick={() => setScope("all")}>全講義</button>
      </nav>
      <button disabled={exporting || loading} onClick={() => void onExport(scope)}>エクスポート</button>
    </div>
    <div className="stock-current-scope">{scope === "lecture" ? lectureTitle : "全講義"}{!loading && !error ? ` · ${items.length}件` : ""}</div>
    <div className="stock-list pane-scroll">
      {error && <div className="error-notice" role="alert">{error}<button onClick={() => setRetry(value => value + 1)}>再読み込み</button></div>}
      {loading ? <p role="status">読み込み中</p> : !items.length && !error ? <p role="status">ストックはまだありません。</p> : items.map(item => <article key={item.id}>
        <div>
          <p>{item.text}</p>
          <small>{scope === "all" && <span>{item.lectureTitle} · </span>}<time>{new Date(item.created).toLocaleString("ja-JP", { timeZone: "Asia/Kolkata", hour12: false })}</time></small>
        </div>
        <button className="icon-button" title="このストックを削除" aria-label={item.text + "を削除"} disabled={!!deleting} onClick={() => void remove(item)}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" /></svg>
        </button>
      </article>)}
    </div>
  </dialog>;
}
