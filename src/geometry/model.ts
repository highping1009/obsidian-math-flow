export interface Vec2 {
  x: number;
  y: number;
}

export interface GeoPoint {
  id: string;
  x: number;
  y: number;
  label: string;
}

export interface GeoSegment {
  id: string;
  p1Id: string;
  p2Id: string;
  dashed: boolean;
}

export interface GeoCircle {
  id: string;
  centerId: string;
  radius: number;
  dashed: boolean;
}

export interface GeoAngleMark {
  id: string;
  vertexId: string;
  p1Id: string;
  p2Id: string;
  isRightAngle: boolean;
}

export interface GeometryScene {
  version: 1;
  width: number;
  height: number;
  points: GeoPoint[];
  segments: GeoSegment[];
  circles: GeoCircle[];
  angles: GeoAngleMark[];
}

export function createEmptyScene(width = 560, height = 280): GeometryScene {
  return {
    version: 1,
    width,
    height,
    points: [],
    segments: [],
    circles: [],
    angles: []
  };
}

/**
 * Resolves a relative hidden SVG link like `.math-flow/NoteName/math-fig-abc.svg`
 * against `sourcePath` (e.g. `Folder/NoteName.md` -> `Folder/.math-flow/NoteName/math-fig-abc.svg`).
 */
export function resolveHiddenVaultRelativePath(linkTarget: string, sourcePath: string): string {
  let decoded = linkTarget;
  try {
    decoded = decodeURIComponent(linkTarget);
  } catch {
    // keep raw if malformed percent-encoding
  }
  const cleanLink = decoded.replace(/^\.\//, "");
  if (!sourcePath || sourcePath.startsWith("file:")) return cleanLink;
  const slash = sourcePath.lastIndexOf("/");
  if (slash === -1) return cleanLink;
  const dir = sourcePath.slice(0, slash);
  if (cleanLink.startsWith(`${dir}/`)) return cleanLink;
  return `${dir}/${cleanLink}`;
}

let idCounter = 1;
export function genGeoId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${(idCounter++).toString(36)}`;
}

/**
 * Generates the next Olympiad-style point label:
 * - Circle centers prefer O, O_1, O_2...
 * - Regular points sequence A, B, C, ..., N, P, Q, ..., Z, A', B'...
 */
export function nextPointLabel(scene: GeometryScene, preferCenter = false): string {
  const used = new Set(scene.points.map((p) => p.label));
  if (preferCenter) {
    if (!used.has("O")) return "O";
    for (let i = 1; i < 50; i++) {
      const lbl = `O_${i}`;
      if (!used.has(lbl)) return lbl;
    }
  }
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // skip I and O for clarity
  for (const ch of letters) {
    if (!used.has(ch)) return ch;
  }
  for (const ch of letters) {
    const prime = `${ch}'`;
    if (!used.has(prime)) return prime;
  }
  return `P_${scene.points.length + 1}`;
}

export function getPointById(scene: GeometryScene, id: string): GeoPoint | undefined {
  return scene.points.find((p) => p.id === id);
}

function escapeXmlAttr(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeXmlAttr(str: string): string {
  return str
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function formatLabelSvgText(label: string): string {
  // Render simple subscript like O_1 -> O<tspan dy="3" font-size="10">1</tspan>
  const match = label.match(/^([^_]+)_(.+)$/);
  if (!match) return escapeXmlAttr(label);
  return `${escapeXmlAttr(match[1])}<tspan dy="3" font-size="10">${escapeXmlAttr(match[2])}</tspan>`;
}

function renderAngleMarkSvg(scene: GeometryScene, mark: GeoAngleMark): string {
  const v = getPointById(scene, mark.vertexId);
  const p1 = getPointById(scene, mark.p1Id);
  const p2 = getPointById(scene, mark.p2Id);
  if (!v || !p1 || !p2) return "";

  const a1 = Math.atan2(p1.y - v.y, p1.x - v.x);
  const a2 = Math.atan2(p2.y - v.y, p2.x - v.x);
  let diff = a2 - a1;
  while (diff <= -Math.PI) diff += Math.PI * 2;
  while (diff > Math.PI) diff -= Math.PI * 2;

  if (mark.isRightAngle) {
    const size = 12;
    const u1x = Math.cos(a1) * size;
    const u1y = Math.sin(a1) * size;
    const u2x = Math.cos(a2) * size;
    const u2y = Math.sin(a2) * size;
    const x1 = (v.x + u1x).toFixed(1);
    const y1 = (v.y + u1y).toFixed(1);
    const xm = (v.x + u1x + u2x).toFixed(1);
    const ym = (v.y + u1y + u2y).toFixed(1);
    const x2 = (v.x + u2x).toFixed(1);
    const y2 = (v.y + u2y).toFixed(1);
    return `<path d="M ${x1} ${y1} L ${xm} ${ym} L ${x2} ${y2}" fill="none" stroke="currentColor" stroke-width="1.35" opacity="0.85" />`;
  }

  const r = 18;
  const startX = (v.x + Math.cos(a1) * r).toFixed(1);
  const startY = (v.y + Math.sin(a1) * r).toFixed(1);
  const endX = (v.x + Math.cos(a1 + diff) * r).toFixed(1);
  const endY = (v.y + Math.sin(a1 + diff) * r).toFixed(1);
  const sweep = diff >= 0 ? 1 : 0;
  return `<path d="M ${startX} ${startY} A ${r} ${r} 0 0 ${sweep} ${endX} ${endY}" fill="none" stroke="currentColor" stroke-width="1.35" opacity="0.85" />`;
}

/**
 * Serializes a GeometryScene into a crisp, standalone, theme-adaptive SVG
 * with embedded lossless JSON inside <metadata data-math-flow="...">.
 */
export function serializeSceneToSvg(scene: GeometryScene): string {
  const payload = escapeXmlAttr(JSON.stringify(scene));
  const elements: string[] = [];

  for (const mark of scene.angles) {
    const s = renderAngleMarkSvg(scene, mark);
    if (s) elements.push(`  ${s}`);
  }

  for (const c of scene.circles) {
    const center = getPointById(scene, c.centerId);
    if (!center) continue;
    const dash = c.dashed ? ` stroke-dasharray="5 4" opacity="0.72"` : "";
    elements.push(
      `  <circle cx="${center.x.toFixed(1)}" cy="${center.y.toFixed(1)}" r="${c.radius.toFixed(1)}" fill="none" stroke="currentColor" stroke-width="1.75"${dash} />`
    );
  }

  for (const seg of scene.segments) {
    const p1 = getPointById(scene, seg.p1Id);
    const p2 = getPointById(scene, seg.p2Id);
    if (!p1 || !p2) continue;
    const dash = seg.dashed ? ` stroke-dasharray="5 4" opacity="0.72"` : "";
    elements.push(
      `  <line x1="${p1.x.toFixed(1)}" y1="${p1.y.toFixed(1)}" x2="${p2.x.toFixed(1)}" y2="${p2.y.toFixed(1)}" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"${dash} />`
    );
  }

  for (const pt of scene.points) {
    elements.push(
      `  <circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.2" fill="currentColor" />`
    );
    if (pt.label) {
      elements.push(
        `  <text x="${(pt.x + 8).toFixed(1)}" y="${(pt.y - 8).toFixed(1)}" fill="currentColor" font-family="Georgia, 'Times New Roman', serif" font-style="italic" font-size="14">${formatLabelSvgText(pt.label)}</text>`
      );
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${scene.width} ${scene.height}" width="${scene.width}" height="${scene.height}" class="mf-geo-svg">`,
    `  <style>.mf-geo-svg { color: var(--text-normal, #1e1e1e); } @media (prefers-color-scheme: dark) { .mf-geo-svg { color: var(--text-normal, #e5e5e5); } }</style>`,
    `  <metadata data-math-flow="${payload}"></metadata>`,
    ...elements,
    `</svg>`
  ].join("\n");
}

/**
 * Extracts the lossless GeometryScene JSON embedded in a Math Flow SVG file.
 */
export function parseSceneFromSvg(svgText: string): GeometryScene | null {
  const match = svgText.match(/<metadata\s+data-math-flow="([^"]+)"/);
  if (!match) return null;
  try {
    const raw = unescapeXmlAttr(match[1]);
    const parsed = JSON.parse(raw) as GeometryScene;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.points)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a GeometryScene after drawing in a wider/unbounded Focus Overlay viewport:
 * - Shifts all points into positive coordinates with breathing padding if any geometry went negative.
 * - Expands `width` / `height` to comfortably enclose all points & circles (preserving existing
 *   minimum dimensions and keeping all relative distances & circle radii strictly invariant).
 */
export function normalizeSceneToFitBounds(scene: GeometryScene, padding = 28): boolean {
  if (scene.points.length === 0) return false;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const pt of scene.points) {
    // Include small room for point label
    minX = Math.min(minX, pt.x - 10);
    minY = Math.min(minY, pt.y - 20);
    maxX = Math.max(maxX, pt.x + 24);
    maxY = Math.max(maxY, pt.y + 12);
  }
  for (const c of scene.circles) {
    const center = getPointById(scene, c.centerId);
    if (!center) continue;
    minX = Math.min(minX, center.x - c.radius);
    minY = Math.min(minY, center.y - c.radius);
    maxX = Math.max(maxX, center.x + c.radius);
    maxY = Math.max(maxY, center.y + c.radius);
  }

  let changed = false;
  const shiftX = minX < padding ? Math.round((padding - minX) * 10) / 10 : 0;
  const shiftY = minY < padding ? Math.round((padding - minY) * 10) / 10 : 0;
  if (shiftX > 0 || shiftY > 0) {
    for (const pt of scene.points) {
      pt.x = Math.round((pt.x + shiftX) * 10) / 10;
      pt.y = Math.round((pt.y + shiftY) * 10) / 10;
    }
    maxX += shiftX;
    maxY += shiftY;
    changed = true;
  }

  const neededW = Math.min(2000, Math.ceil((maxX + padding) / 10) * 10);
  const neededH = Math.min(1400, Math.ceil((maxY + padding) / 10) * 10);
  if (neededW > scene.width) {
    scene.width = neededW;
    changed = true;
  }
  if (neededH > scene.height) {
    scene.height = neededH;
    changed = true;
  }
  return changed;
}

/**
 * Removes the Markdown embed referencing a specific `math-fig-*.svg` basename from a note,
 * leaving all other diagrams and prose strictly untouched.
 */
export function removeGeometryEmbedFromMarkdown(markdown: string, filename: string): string {
  const base = filename.split("/").pop() ?? filename;
  if (!base || !base.includes("math-fig-")) return markdown;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match standalone embed line (either `![[...filename]]` or `![alt](...filename)`)
  const standaloneLineRe = new RegExp(
    `^[ \\t]*(?:!\\[\\[[^\\]]*${escaped}(?:\\|[^\\]]*)?\\]\\]|!\\[[^\\]]*\\]\\([^)]*${escaped}\\))[ \\t]*(?:\\r?\\n)?`,
    "gm"
  );
  const afterLine = markdown.replace(standaloneLineRe, "");
  if (afterLine !== markdown) return afterLine;
  // Fallback: inline embed within a line containing surrounding prose
  const inlineRe = new RegExp(
    `(?:!\\[\\[[^\\]]*${escaped}(?:\\|[^\\]]*)?\\]\\]|!\\[[^\\]]*\\]\\([^)]*${escaped}\\))`,
    "g"
  );
  return markdown.replace(inlineRe, "");
}
