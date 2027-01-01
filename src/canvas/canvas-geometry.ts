import { CanvasNodeLike } from "./proof-synthesizer";

export interface CanvasNodeWithSize extends CanvasNodeLike {
  width?: number;
  height?: number;
}

/**
 * Extracts a `math-fig-*.svg` link target from a selected Canvas File or Text node.
 */
export function extractGeometryTargetFromCanvasNode(node: CanvasNodeLike): string | null {
  if (node.type === "file" && node.file && /math-fig-[^/?#"]+\.svg$/i.test(node.file)) {
    return node.file;
  }
  if (node.type === "text" && node.text) {
    const hiddenMatch = node.text.match(/(\.math-flow\/[^)\s"]+?math-fig-[^/?#")\s]+\.svg)/i);
    if (hiddenMatch) return hiddenMatch[1];
    const wikiMatch = node.text.match(/!\[\[([^|\]]*math-fig-[^|\]]+\.svg)(?:\|[^\]]*)?\]\]/i);
    if (wikiMatch) return wikiMatch[1];
    const mdMatch = node.text.match(/!\[[^\]]*\]\(([^)]*math-fig-[^)]+\.svg)\)/i);
    if (mdMatch) return mdMatch[1];
  }
  return null;
}

/**
 * Computes clean placement for an evolved geometry step card to the right of its parent card.
 */
export function computeEvolvedNodeLayout(source: CanvasNodeWithSize): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const width = Math.max(360, Math.round(source.width ?? 560));
  const height = Math.max(240, Math.round(source.height ?? 320));
  const gap = 120;
  return {
    x: Math.round(source.x + width + gap),
    y: Math.round(source.y),
    width,
    height
  };
}
