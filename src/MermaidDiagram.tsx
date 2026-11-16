import { useEffect, useState } from "react";

let renderer: Promise<typeof import("mermaid")["default"]> | undefined;
let nextDiagram = 0;

function getRenderer() {
  return renderer ??= import("mermaid").then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      look: "classic",
      htmlLabels: false,
      theme: "base",
      fontFamily: '"Segoe UI", "Yu Gothic UI", sans-serif',
      themeVariables: {
        fontSize: "14px",
        darkMode: true,
        background: "#191d25",
        primaryColor: "#354353",
        primaryTextColor: "#f5f5f3",
        primaryBorderColor: "#8195ae",
        secondaryColor: "#30273d",
        secondaryTextColor: "#f5f5f3",
        tertiaryColor: "#155760",
        tertiaryTextColor: "#f5f5f3",
        lineColor: "#c0c0c0",
        textColor: "#f5f5f3",
        edgeLabelBackground: "#191d25",
      },
      flowchart: { padding: 10, diagramPadding: 10, nodeSpacing: 24, rankSpacing: 24, useMaxWidth: false },
    });
    return mermaid;
  });
}

export function MermaidDiagram({ source, streaming }: { source: string; streaming: boolean }) {
  const [svg, setSvg] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (streaming) return;
    let cancelled = false;
    setSvg("");
    setFailed(false);
    getRenderer()
      .then((mermaid) => mermaid.render("lecture-diagram-" + ++nextDiagram, source))
      .then(({ svg }) => { if (!cancelled) setSvg(svg); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [source, streaming]);

  if (svg) return <div className="mermaid-diagram pane-scroll" role="img" aria-label="解説の図" dangerouslySetInnerHTML={{ __html: svg }} />;
  if (streaming || !failed) return <div className="mermaid-pending">図を作成中…</div>;
  return <pre title="図の構文を確認できませんでした"><code>{source}</code></pre>;
}
