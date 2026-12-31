import { GeoPoint, GeometryScene, Vec2, getPointById } from "./model";

export type SnapKind =
  | "none"
  | "point"
  | "midpoint"
  | "intersection"
  | "perpendicular"
  | "axis";

export interface SnapResult {
  x: number;
  y: number;
  kind: SnapKind;
  /** Unique key identifying the snap target (used to fire haptic pulse only on target change) */
  targetKey: string;
  pointId?: string;
  /** Present when kind === "perpendicular" so renderer can draw a right-angle cue */
  perpSegmentId?: string;
  label?: string;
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
 * Finds the highest-priority geometric snap target near `cursor` (within `threshold` px).
 * Implements the 6 spec targets:
 * 1. Existing vertex / circle center
 * 2. Segment midpoint
 * 3. Segment-segment intersection
 * 4. Segment-circle & circle-circle intersections
 * 5. Perpendicular foot from `anchor` onto a segment
 * 6. Horizontal / vertical axis lock (±4°) from `anchor`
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

  // 3. Segment midpoints
  let bestMid: { p: Vec2; d: number; segId: string } | null = null;
  for (const sc of segCoords) {
    const mid = { x: (sc.p1.x + sc.p2.x) / 2, y: (sc.p1.y + sc.p2.y) / 2 };
    const d = dist(cursor, mid);
    if (d <= threshold && (!bestMid || d < bestMid.d)) {
      bestMid = { p: mid, d, segId: sc.seg.id };
    }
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

  // 4. Perpendicular foot from anchor onto any segment
  if (anchor) {
    let bestPerp: { p: Vec2; d: number; segId: string } | null = null;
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
    if (bestPerp) {
      return {
        x: bestPerp.p.x,
        y: bestPerp.p.y,
        kind: "perpendicular",
        targetKey: `perp:${bestPerp.segId}`,
        perpSegmentId: bestPerp.segId,
        label: "垂足 ∟"
      };
    }

    // 5. Horizontal / vertical angle lock (±4°)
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
