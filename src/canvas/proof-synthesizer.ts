export interface CanvasNodeLike {
  id: string;
  type: string;
  x: number;
  y: number;
  text?: string;
  file?: string;
  url?: string;
}

export interface CanvasEdgeLike {
  id?: string;
  fromNode: string;
  toNode: string;
  fromSide?: string;
  toSide?: string;
  label?: string;
}

function compareSpatial(a: CanvasNodeLike, b: CanvasNodeLike): number {
  // Group nodes roughly on the same row (within 60px vertically) left-to-right; otherwise top-to-bottom
  if (Math.abs(a.y - b.y) > 60) return a.y - b.y;
  return a.x - b.x;
}

/**
 * Topologically sorts Canvas nodes by directed proof edges (Kahn's algorithm),
 * breaking ties and resolving cycles/disconnected components spatially (top-to-bottom, left-to-right),
 * and synthesizes clean standard Markdown suitable for pasting into a formal proof note.
 */
export function synthesizeCanvasProof(
  nodes: CanvasNodeLike[],
  edges: CanvasEdgeLike[]
): string {
  const usableNodes = nodes.filter((n) => n.type !== "group");
  if (usableNodes.length === 0) return "";

  const nodeMap = new Map<string, CanvasNodeLike>();
  for (const n of usableNodes) nodeMap.set(n.id, n);

  const validEdges = edges.filter((e) => nodeMap.has(e.fromNode) && nodeMap.has(e.toNode));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, CanvasEdgeLike[]>();
  const incoming = new Map<string, CanvasEdgeLike[]>();

  for (const n of usableNodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
    incoming.set(n.id, []);
  }

  for (const e of validEdges) {
    if (e.fromNode === e.toNode) continue;
    outgoing.get(e.fromNode)!.push(e);
    incoming.get(e.toNode)!.push(e);
    inDegree.set(e.toNode, (inDegree.get(e.toNode) ?? 0) + 1);
  }

  // Kahn's algorithm with spatial priority queue
  const ordered: CanvasNodeLike[] = [];
  const visited = new Set<string>();

  const ready: CanvasNodeLike[] = usableNodes
    .filter((n) => (inDegree.get(n.id) ?? 0) === 0)
    .sort(compareSpatial);

  while (ready.length > 0) {
    const current = ready.shift()!;
    if (visited.has(current.id)) continue;
    visited.add(current.id);
    ordered.push(current);

    for (const edge of outgoing.get(current.id) ?? []) {
      const nextDeg = (inDegree.get(edge.toNode) ?? 1) - 1;
      inDegree.set(edge.toNode, nextDeg);
      if (nextDeg === 0 && !visited.has(edge.toNode)) {
        const target = nodeMap.get(edge.toNode)!;
        ready.push(target);
        ready.sort(compareSpatial);
      }
    }
  }

  // Fallback for any nodes trapped in cycles: append in spatial order
  if (ordered.length < usableNodes.length) {
    const remaining = usableNodes.filter((n) => !visited.has(n.id)).sort(compareSpatial);
    ordered.push(...remaining);
  }

  // Render clean Markdown blocks
  const blocks: string[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const node = ordered[i];
    const inEdges = (incoming.get(node.id) ?? []).filter((e) => e.label && e.label.trim());
    const connector =
      inEdges.length > 0
        ? inEdges
            .map((e) => e.label!.trim())
            .filter((v, idx, arr) => arr.indexOf(v) === idx)
            .join(" / ")
        : "";

    let body = "";
    if (node.type === "text" && node.text) {
      body = node.text.trim();
    } else if (node.type === "file" && node.file) {
      body = `![[${node.file}]]`;
    } else if (node.type === "link" && node.url) {
      body = node.url;
    }
    if (!body) continue;

    if (connector && i > 0) {
      blocks.push(`${connector}\n\n${body}`);
    } else {
      blocks.push(body);
    }
  }

  return blocks.join("\n\n");
}
