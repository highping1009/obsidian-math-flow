import { GeoPoint, GeometryScene, Vec2, getPointById } from "./model";

export type SnapKind =
  | "none"
  | "point"
  | "midpoint"
  | "intersection"
  | "perpendicular"
  | "tangent"
  | "extension"
  | "axis";

export interface SnapResult {
  x: number;
  y: number;
  kind: SnapKind;
  /** Unique key identifying the snap target (used to fire haptic pulse only on target change) */
  targetKey: string;
  pointId?: string;
  /** Present when kind === "perpendicular" so renderer/controller can draw & auto-add a right-angle cue */
  perpSegmentId?: string;
  label?: string;
}

export interface CircumcircleSnap {
  cx: number;
  cy: number;
  radius: number;
  pointIds: [string, string, string];
  labels: [string, string, string];
}

export function dist(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Computes intersection of two finite segments (p1-p2) and (p3-p4), if any.
 */
export function segmentSegmentIntersection(
  p1: Vec2,
  p2: Vec2,
  p3: Vec2,
  p4: Vec2
): Vec2 | null {
  const dx1 = p2.x - p1.x;
  const dy1 = p2.y - p1.y;
  const dx2 = p4.x - p3.x;
  const dy2 = p4.y - p3.y;
  const denom = dx1 * dy2 - dy1 * dx2;
  if (Math.abs(denom) < 1e-6) return null;

  const t = ((p3.x - p1.x) * dy2 - (p3.y - p1.y) * dx2) / denom;
  const u = ((p3.x - p1.x) * dy1 - (p3.y - p1.y) * dx1) / denom;
  if (t >= 0.01 && t <= 0.99 && u >= 0.01 && u <= 0.99) {
    return { x: p1.x + t * dx1, y: p1.y + t * dy1 };
  }
  return null;
}

/**
 * Computes intersections between finite segment (p1-p2) and circle (c, r).
 */
export function segmentCircleIntersections(p1: Vec2, p2: Vec2, c: Vec2, r: number): Vec2[] {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const fx = p1.x - c.x;
  const fy = p1.y - c.y;
  const a = dx * dx + dy * dy;
  if (a < 1e-6) return [];
  const b = 2 * (fx * dx + fy * dy);
  const cc = fx * fx + fy * fy - r * r;
  const disc = b * b - 4 * a * cc;
  if (disc < 0) return [];
  const sqrtD = Math.sqrt(disc);
  const out: Vec2[] = [];
  for (const t of [(-b - sqrtD) / (2 * a), (-b + sqrtD) / (2 * a)]) {
    if (t >= 0 && t <= 1) {
      out.push({ x: p1.x + t * dx, y: p1.y + t * dy });
    }
  }
  return out;
}

/**
 * Computes intersections between two circles (c1, r1) and (c2, r2).
 */
export function circleCircleIntersections(c1: Vec2, r1: number, c2: Vec2, r2: number): Vec2[] {
  const d = dist(c1, c2);
  if (d < 1e-6 || d > r1 + r2 || d < Math.abs(r1 - r2)) return [];
  const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d);
  const hSq = r1 * r1 - a * a;
  if (hSq < 0) return [];
  const h = Math.sqrt(hSq);
  const mx = c1.x + (a * (c2.x - c1.x)) / d;
  const my = c1.y + (a * (c2.y - c1.y)) / d;
  const rx = (-(c2.y - c1.y) * h) / d;
  const ry = ((c2.x - c1.x) * h) / d;
  if (h < 1e-3) return [{ x: mx, y: my }];
  return [
    { x: mx + rx, y: my + ry },
    { x: mx - rx, y: my - ry }
  ];
}

/**
 * Projects point `anchor` perpendicularly onto segment (p1-p2).
 */
export function perpendicularFoot(anchor: Vec2, p1: Vec2, p2: Vec2): Vec2 | null {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return null;
  const t = ((anchor.x - p1.x) * dx + (anchor.y - p1.y) * dy) / lenSq;
  if (t < 0 || t > 1) return null;
  return { x: p1.x + t * dx, y: p1.y + t * dy };
}

/**
 * Computes the two tangent points on circle (center, radius) from an external point `anchor`.
 */
export function circleTangentPoints(anchor: Vec2, center: Vec2, radius: number): Vec2[] {
  const dx = anchor.x - center.x;
  const dy = anchor.y - center.y;
  const d = Math.hypot(dx, dy);
  if (radius < 4 || d <= radius + 4) return [];
  const base = Math.atan2(dy, dx);
  const alpha = Math.acos(Math.max(-1, Math.min(1, radius / d)));
  return [
    { x: center.x + radius * Math.cos(base + alpha), y: center.y + radius * Math.sin(base + alpha) },
    { x: center.x + radius * Math.cos(base - alpha), y: center.y + radius * Math.sin(base - alpha) }
  ];
}

/**
 * Computes the exact circumcircle passing through three non-collinear points.
 */
export function circumcircleFromThreePoints(
  a: Vec2,
  b: Vec2,
  c: Vec2
): { cx: number; cy: number; radius: number } | null {
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) < 1e-3) return null;
  const a2 = a.x * a.x + a.y * a.y;
  const b2 = b.x * b.x + b.y * b.y;
  const c2 = c.x * c.x + c.y * c.y;
  const cx = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
  const cy = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
  const radius = Math.hypot(a.x - cx, a.y - cy);
  if (!Number.isFinite(radius) || radius < 10 || radius > 2000) return null;
  return { cx, cy, radius };
}

/**
 * Checks if a freehand circle passes near 3 existing vertices in `scene` and snaps it
 * to their exact circumcircle.
 */
export function snapCircumcircle(
  scene: GeometryScene,
  raw: { cx: number; cy: number; radius: number },
  threshold = 14
): CircumcircleSnap | null {
  const tol = Math.max(threshold, raw.radius * 0.16);
  const candidates = scene.points
    .map((pt) => ({
      pt,
      err: Math.abs(dist(pt, { x: raw.cx, y: raw.cy }) - raw.radius)
    }))
    .filter((c) => c.err <= tol)
    .sort((a, b) => a.err - b.err)
    .slice(0, 12);

  if (candidates.length < 3) return null;

  let best: { snap: CircumcircleSnap; score: number } | null = null;
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      for (let k = j + 1; k < candidates.length; k++) {
        const p1 = candidates[i].pt;
        const p2 = candidates[j].pt;
        const p3 = candidates[k].pt;
        // Skip near-duplicate points
        if (dist(p1, p2) < 12 || dist(p2, p3) < 12 || dist(p1, p3) < 12) continue;
        const cc = circumcircleFromThreePoints(p1, p2, p3);
        if (!cc) continue;
        const centerShift = dist({ x: cc.cx, y: cc.cy }, { x: raw.cx, y: raw.cy });
        if (centerShift > Math.max(22, raw.radius * 0.35)) continue;
        if (cc.radius < raw.radius * 0.72 || cc.radius > raw.radius * 1.35) continue;
        const score = centerShift + Math.abs(cc.radius - raw.radius);
        if (!best || score < best.score) {
          best = {
            score,
            snap: {
              cx: cc.cx,
              cy: cc.cy,
              radius: cc.radius,
              pointIds: [p1.id, p2.id, p3.id],
              labels: [p1.label || "?", p2.label || "?", p3.label || "?"]
            }
          };
        }
      }
    }
  }

  return best?.snap ?? null;
}

/**
 * Finds the highest-priority geometric snap target near `cursor` (within `threshold` px).
 * Implements 8 geometric targets:
 * 1. Existing vertex / circle center
 * 2. Segment-segment, segment-circle & circle-circle intersections
 * 3. Segment midpoint
 * 4. Perpendicular foot from `anchor` onto a segment
 * 5. Tangent point from `anchor` onto a circle
 * 6. Collinear extension ray beyond an incident segment
 * 7. Horizontal / vertical axis lock (±4°) from `anchor`
 */
export function snapCursor(
  scene: GeometryScene,
  cursor: Vec2,
  options?: {
    threshold?: number;
    anchor?: Vec2;
    excludePointId?: string;
  }
): SnapResult {
  const threshold = options?.threshold ?? 11;
  const anchor = options?.anchor;
  const excludePointId = options?.excludePointId;

  // 1. Existing points / circle centers
  let bestPt: { pt: GeoPoint; d: number } | null = null;
  for (const pt of scene.points) {
    if (pt.id === excludePointId) continue;
    const d = dist(cursor, pt);
    if (d <= threshold && (!bestPt || d < bestPt.d)) {
      bestPt = { pt, d };
    }
  }
  if (bestPt) {
    return {
      x: bestPt.pt.x,
      y: bestPt.pt.y,
      kind: "point",
      targetKey: `pt:${bestPt.pt.id}`,
      pointId: bestPt.pt.id,
      label: bestPt.pt.label
    };
  }

  // 2. Intersections (segment-segment, segment-circle, circle-circle)
  let bestInter: { p: Vec2; d: number; key: string } | null = null;
  const segCoords = scene.segments
    .map((s) => {
      const p1 = getPointById(scene, s.p1Id);
      const p2 = getPointById(scene, s.p2Id);
      return p1 && p2 ? { seg: s, p1, p2 } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  for (let i = 0; i < segCoords.length; i++) {
    for (let j = i + 1; j < segCoords.length; j++) {
      const a = segCoords[i];
      const b = segCoords[j];
      if (
        a.seg.p1Id === b.seg.p1Id ||
        a.seg.p1Id === b.seg.p2Id ||
        a.seg.p2Id === b.seg.p1Id ||
        a.seg.p2Id === b.seg.p2Id
      ) {
        continue;
      }
      const p = segmentSegmentIntersection(a.p1, a.p2, b.p1, b.p2);
      if (p) {
        const d = dist(cursor, p);
        if (d <= threshold && (!bestInter || d < bestInter.d)) {
          bestInter = { p, d, key: `ss:${a.seg.id}:${b.seg.id}` };
        }
      }
    }
  }

  const circleCoords = scene.circles
    .map((c) => {
      const center = getPointById(scene, c.centerId);
      return center ? { circle: c, center } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  for (const sc of segCoords) {
    for (const cc of circleCoords) {
      const pts = segmentCircleIntersections(sc.p1, sc.p2, cc.center, cc.circle.radius);
      pts.forEach((p, idx) => {
        const d = dist(cursor, p);
        if (d <= threshold && (!bestInter || d < bestInter.d)) {
          bestInter = { p, d, key: `sc:${sc.seg.id}:${cc.circle.id}:${idx}` };
        }
      });
    }
  }

  for (let i = 0; i < circleCoords.length; i++) {
    for (let j = i + 1; j < circleCoords.length; j++) {
      const a = circleCoords[i];
      const b = circleCoords[j];
      const pts = circleCircleIntersections(a.center, a.circle.radius, b.center, b.circle.radius);
      pts.forEach((p, idx) => {
        const d = dist(cursor, p);
        if (d <= threshold && (!bestInter || d < bestInter.d)) {
          bestInter = { p, d, key: `cc:${a.circle.id}:${b.circle.id}:${idx}` };
        }
      });
    }
  }

  if (bestInter) {
    return {
      x: bestInter.p.x,
      y: bestInter.p.y,
      kind: "intersection",
      targetKey: bestInter.key,
      label: "交點"
    };
  }

  // 3. Segment midpoints & 4. Perpendicular foot (when anchor is set, pick the closer target)
  let bestMid: { p: Vec2; d: number; segId: string } | null = null;
  for (const sc of segCoords) {
    const mid = { x: (sc.p1.x + sc.p2.x) / 2, y: (sc.p1.y + sc.p2.y) / 2 };
    const d = dist(cursor, mid);
    if (d <= threshold && (!bestMid || d < bestMid.d)) {
      bestMid = { p: mid, d, segId: sc.seg.id };
    }
  }

  let bestPerp: { p: Vec2; d: number; segId: string } | null = null;
  if (anchor) {
    for (const sc of segCoords) {
      // Skip segments already containing anchor
      if (dist(anchor, sc.p1) < 2 || dist(anchor, sc.p2) < 2) continue;
      const foot = perpendicularFoot(anchor, sc.p1, sc.p2);
      if (!foot) continue;
      if (dist(anchor, foot) < 8) continue;
      const d = dist(cursor, foot);
      if (d <= threshold && (!bestPerp || d < bestPerp.d)) {
        bestPerp = { p: foot, d, segId: sc.seg.id };
      }
    }
  }

  if (bestPerp && (!bestMid || bestPerp.d <= bestMid.d)) {
    return {
      x: bestPerp.p.x,
      y: bestPerp.p.y,
      kind: "perpendicular",
      targetKey: `perp:${bestPerp.segId}`,
      perpSegmentId: bestPerp.segId,
      label: "垂足 ∟"
    };
  }

  if (bestMid) {
    return {
      x: bestMid.p.x,
      y: bestMid.p.y,
      kind: "midpoint",
      targetKey: `mid:${bestMid.segId}`,
      label: "中點"
    };
  }

  if (anchor) {

    // 5. Tangent point from anchor onto any existing circle
    let bestTan: { p: Vec2; d: number; key: string } | null = null;
    for (const cc of circleCoords) {
      const tangents = circleTangentPoints(anchor, cc.center, cc.circle.radius);
      for (let idx = 0; idx < tangents.length; idx++) {
        const p = tangents[idx];
        const d = dist(cursor, p);
        if (d <= threshold && (!bestTan || d < bestTan.d)) {
          bestTan = { p, d, key: `tan:${cc.circle.id}:${idx}` };
        }
      }
    }
    if (bestTan) {
      return {
        x: bestTan.p.x,
        y: bestTan.p.y,
        kind: "tangent",
        targetKey: bestTan.key,
        label: "切點"
      };
    }

    // 6. Collinear extension ray continuing past anchor from an incident segment
    let bestExt: { p: Vec2; d: number; segId: string } | null = null;
    for (const sc of segCoords) {
      let other: Vec2 | null = null;
      if (dist(anchor, sc.p1) < 2) other = sc.p2;
      else if (dist(anchor, sc.p2) < 2) other = sc.p1;
      if (!other) continue;
      const segLen = dist(anchor, other);
      if (segLen < 8) continue;
      const ux = (anchor.x - other.x) / segLen;
      const uy = (anchor.y - other.y) / segLen;
      const proj = (cursor.x - anchor.x) * ux + (cursor.y - anchor.y) * uy;
      if (proj < 16) continue;
      const foot = { x: anchor.x + proj * ux, y: anchor.y + proj * uy };
      const d = dist(cursor, foot);
      if (d <= threshold && (!bestExt || d < bestExt.d)) {
        bestExt = { p: foot, d, segId: sc.seg.id };
      }
    }
    if (bestExt) {
      return {
        x: bestExt.p.x,
        y: bestExt.p.y,
        kind: "extension",
        targetKey: `ext:${bestExt.segId}`,
        label: "延長線"
      };
    }

    // 7. Horizontal / vertical angle lock (±4°)
    const dx = cursor.x - anchor.x;
    const dy = cursor.y - anchor.y;
    const len = Math.hypot(dx, dy);
    if (len >= 16) {
      const deg = (Math.abs(Math.atan2(dy, dx)) * 180) / Math.PI;
      if (deg <= 4 || Math.abs(deg - 180) <= 4) {
        return {
          x: cursor.x,
          y: anchor.y,
          kind: "axis",
          targetKey: "axis:h",
          label: "水平"
        };
      }
      if (Math.abs(deg - 90) <= 4) {
        return {
          x: anchor.x,
          y: cursor.y,
          kind: "axis",
          targetKey: "axis:v",
          label: "垂直"
        };
      }
    }
  }

  return {
    x: cursor.x,
    y: cursor.y,
    kind: "none",
    targetKey: ""
  };
}
