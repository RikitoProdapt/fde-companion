import { useEffect, useRef, useState } from "react";

export type SlideTranslation = {
  blocks: {
    x: number;
    y: number;
    width: number;
    height: number;
    text: string;
    fontSize: number;
    color: string;
    background: string;
    bold: boolean;
    align: "left" | "center" | "right";
  }[];
};

function wrapText(
  context: CanvasRenderingContext2D,
  text: string,
  width: number,
) {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const character of paragraph) {
      if (line && context.measureText(line + character).width > width) {
        lines.push(line);
        line = "";
      }
      line += character;
    }
    lines.push(line);
  }
  return lines;
}

export async function renderTranslatedSlide(
  source: string,
  translation: SlideTranslation,
) {
  if (!source.startsWith("data:image/jpeg;base64,"))
    throw new Error("元スライドを読み込めませんでした。");
  const image = new Image();
  image.src = source;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("画像を作成できませんでした。");
  context.drawImage(image, 0, 0);
  for (const block of translation.blocks) {
    const x = (block.x * canvas.width) / 1000,
      y = (block.y * canvas.height) / 1000;
    const width = (block.width * canvas.width) / 1000,
      height = (block.height * canvas.height) / 1000;
    context.fillStyle = block.background;
    context.fillRect(x, y, width, height);
    let low = Math.min(4, height),
      high = Math.min((block.fontSize * canvas.height) / 1000, height);
    for (let step = 0; step < 8; step++) {
      const middle = (low + high) / 2;
      context.font = `${block.bold ? "700" : "400"} ${middle}px "Yu Gothic", Meiryo, sans-serif`;
      const lines = wrapText(context, block.text, Math.max(1, width - 2));
      if (lines.length * middle * 1.18 <= height) low = middle;
      else high = middle;
    }
    const size = low;
    context.font = `${block.bold ? "700" : "400"} ${size}px "Yu Gothic", Meiryo, sans-serif`;
    const lines = wrapText(context, block.text, Math.max(1, width - 2));
    context.save();
    context.beginPath();
    context.rect(x, y, width, height);
    context.clip();
    context.fillStyle = block.color;
    context.textAlign = block.align;
    context.textBaseline = "top";
    const left =
      block.align === "center"
        ? x + width / 2
        : block.align === "right"
          ? x + width - 1
          : x + 1;
    lines.forEach((line, index) =>
      context.fillText(
        line,
        left,
        y + (height - lines.length * size * 1.18) / 2 + index * size * 1.18,
      ),
    );
    context.restore();
  }
  return canvas.toDataURL("image/png");
}

export function TranslatedSlide({
  id,
  translation,
  load,
}: {
  id: string;
  translation: SlideTranslation;
  load: (id: string) => Promise<{ image: string }>;
}) {
  const [image, setImage] = useState(""),
    [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    let cancelled = false;
    load(id)
      .then((result) => renderTranslatedSlide(result.image, translation))
      .then((value) => {
        if (!cancelled) setImage(value);
      })
      .catch((e) => {
        if (!cancelled) setError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [id, translation, load]);
  if (!image) return <p role="status">{error || "日本語版画像を作成中"}</p>;
  return (
    <div className="translated-slide">
      <button
        type="button"
        className="screenshot-thumbnail"
        aria-label="日本語版スライドを拡大"
        onClick={() => dialog.current?.showModal()}
      >
        <img src={image} alt="日本語版スライド" />
      </button>
      <a
        className="translated-slide-download"
        href={image}
        download="slide-ja.png"
        aria-label="日本語版スライドを保存"
      >
        PNGを保存
      </a>
      <dialog
        ref={dialog}
        className="screenshot-preview"
        aria-label="日本語版スライド"
        onClick={(event) => {
          if (event.target === event.currentTarget) dialog.current?.close();
        }}
      >
        <button
          type="button"
          className="icon-button"
          aria-label="画像を閉じる"
          onClick={() => dialog.current?.close()}
        >
          ×
        </button>
        <img src={image} alt="日本語版スライド（拡大）" />
      </dialog>
    </div>
  );
}
