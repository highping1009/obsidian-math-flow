import { GeometryScene, Vec2, getPointById } from "./model";
import { dist } from "./snapper";

export type RecognizedStroke =
  | { kind: "point"; x: number; y: number }
  | { kind: "segment"; start: Vec2; end: Vec2 }
  | { kind: "circle"; cx: number; cy: number; radius: number }
  | { kind: "angle"; vertexId: string; p1Id: string; p2Id: string; isRightAngle: boolean }
  | { kind: "erase"; path: Vec2[] };

function totalPathLength(pts: Vec2[]): number {
  let sum = 0;
  for (let i = 1; i < pts.length; i++) {
    sum += dist(pts[i - 1], pts[i]);
  }
  return sum;
}

function pointToLineDistance(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return dist(p, a);
  return Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / len;
}

/**
 * Resamples stroke points to evenly spaced points for stable geometric classification.
 */
function resample(pts: Vec2[], step = 6): Vec2[] {
  if (pts.length <= 2) return pts;
  const out: Vec2[] = [pts[0]];
  let accum = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = dist(pts[i - 1], pts[i]);
    accum += d;
    if (accum >= step) {
      out.push(pts[i]);
      accum = 0;
    }
  }
  const last = pts[pts.length - 1];
  if (dist(out[out.length - 1], last) > 1) out.push(last);
  return out;
}

/**
 * Detects a back-and-forth scribble-to-erase gesture:
 * >= 2 sharp reversals (>125°) where path length significantly exceeds bounding diagonal.
 */
function isScribbleErase(pts: Vec2[]): boolean {
  const sampled = resample(pts, 8);
  if (sampled.length < 6) return false;

  let sharpTurns = 0;
  let prevVec: Vec2 | null = null;
  for (let i = 1; i < sampled.length; i++) {
    const v = { x: sampled[i].x - sampled[i - 1].x, y: sampled[i].y - sampled[i - 1].y };
    const len = Math.hypot(v.x, v.y);
    if (len < 4) continue;
    if (prevVec) {
      const prevLen = Math.hypot(prevVec.x, prevVec.y);
      const cos = (prevVec.x * v.x + prevVec.y * v.y) / (prevLen * len);
      if (cos < -0.57) {
        // Angle > ~125 deg
        sharpTurns++;
      }
    }
    prevVec = v;
  }

  if (sharpTurns < 2) return false;
  const pathLen = totalPathLength(sampled);
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const p of sampled) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const diag = Math.hypot(maxX - minX, maxY - minY);
  return diag > 12 && pathLen / diag >= 1.9;
}

/**
 * Checks if a short curved stroke lies inside the angle corner of an existing vertex
 * with at least two incident segments.
 */
function tryRecognizeAngleMark(
  pts: Vec2[],
  scene: GeometryScene
): { vertexId: string; p1Id: string; p2Id: string; isRightAngle: boolean } | null {
  const pathLen = totalPathLength(pts);
  if (pathLen < 10 || pathLen > 85) return null;
  const start = pts[0];
  const end = pts[pts.length - 1];
  const chord = dist(start, end);
  // Must be noticeably curved (not a straight line) and open (not a full circle)
  if (chord < 6 || pathLen / chord < 1.07 || pathLen / chord > 2.2) return null;

  for (const vertex of scene.points) {
    // Gather segments incident to this vertex
    const neighborIds: string[] = [];
    for (const seg of scene.segments) {
      if (seg.p1Id === vertex.id) neighborIds.push(seg.p2Id);
      else if (seg.p2Id === vertex.id) neighborIds.push(seg.p1Id);
    }
    if (neighborIds.length < 2) continue;

    // Check if stroke points all orbit vertex at radius 8..42 px
    const radii = pts.map((p) => dist(p, vertex));
    const avgR = radii.reduce((a, b) => a + b, 0) / radii.length;
    if (avgR < 8 || avgR > 42) continue;
    const maxRadialErr = Math.max(...radii.map((r) => Math.abs(r - avgR)));
    if (maxRadialErr > avgR * 0.45) continue;

    // Find the two closest rays to start and end
    const aStart = Math.atan2(start.y - vertex.y, start.x - vertex.x);
    const aEnd = Math.atan2(end.y - vertex.y, end.x - vertex.x);

    const rayAngles = neighborIds
      .map((nid) => {
        const np = getPointById(scene, nid);
        if (!np) return null;
        return { nid, angle: Math.atan2(np.y - vertex.y, np.x - vertex.x) };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const angularDist = (a: number, b: number) => {
      let d = Math.abs(a - b) % (Math.PI * 2);
      if (d > Math.PI) d = Math.PI * 2 - d;
      return d;
    };

    const best1 = rayAngles.reduce((best, r) =>
      angularDist(r.angle, aStart) < angularDist(best.angle, aStart) ? r : best
    );
    const best2 = rayAngles.reduce((best, r) =>
      angularDist(r.angle, aEnd) < angularDist(best.angle, aEnd) ? r : best
    );

    if (
      best1.nid !== best2.nid &&
      angularDist(best1.angle, aStart) < 0.45 &&
      angularDist(best2.angle, aEnd) < 0.45
    ) {
      const deg = (angularDist(best1.angle, best2.angle) * 180) / Math.PI;
      const isRightAngle = Math.abs(deg - 90) <= 3.5;
      return { vertexId: vertex.id, p1Id: best1.nid, p2Id: best2.nid, isRightAngle };
    }
  }
  return null;
}

/**
 * Checks if stroke fits a closed circle using centroid radial uniformity + closure check.
 */
function tryRecognizeCircle(pts: Vec2[]): { cx: number; cy: number; radius: number } | null {
  const sampled = resample(pts, 6);
  if (sampled.length < 10) return null;

  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  let sumX = 0,
    sumY = 0;
  for (const p of sampled) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    sumX += p.x;
    sumY += p.y;
  }

  const w = maxX - minX;
  const h = maxY - minY;
  const approxDiameter = (w + h) / 2;
  if (approxDiameter < 24) return null;
  // Aspect ratio shouldn't be too squashed for a circle
  const aspect = Math.min(w, h) / Math.max(w, h);
  if (aspect < 0.62) return null;

  // Endpoints should be reasonably close relative to diameter
  const closeGap = dist(sampled[0], sampled[sampled.length - 1]);
  if (closeGap > approxDiameter * 0.48) return null;

  // Algebraic least-squares circle fit (Kåsa method) for exact center & radius even with uneven sampling
  const n = sampled.length;
  let sX = 0,
    sY = 0,
    sXX = 0,
    sYY = 0,
    sXY = 0,
    sZ = 0,
    sXZ = 0,
    sYZ = 0;
  for (const p of sampled) {
    const z = p.x * p.x + p.y * p.y;
    sX += p.x;
    sY += p.y;
    sXX += p.x * p.x;
    sYY += p.y * p.y;
    sXY += p.x * p.y;
    sZ += z;
    sXZ += p.x * z;
    sYZ += p.y * z;
  }

  const a11 = sXX,
    a12 = sXY,
    a13 = sX;
  const a21 = sXY,
    a22 = sYY,
    a23 = sY;
  const a31 = sX,
    a32 = sY,
    a33 = n;

  const det =
    a11 * (a22 * a33 - a23 * a32) -
    a12 * (a21 * a33 - a23 * a31) +
    a13 * (a21 * a32 - a22 * a31);

  let cx = (minX + maxX) / 2;
  let cy = (minY + maxY) / 2;
  if (Math.abs(det) > 1e-6) {
    const d1 =
      sXZ * (a22 * a33 - a23 * a32) -
      a12 * (sYZ * a33 - a23 * sZ) +
      a13 * (sYZ * a32 - a22 * sZ);
    const d2 =
      a11 * (sYZ * a33 - a23 * sZ) -
      sXZ * (a21 * a33 - a23 * a31) +
      a13 * (a21 * sZ - sYZ * a31);
    cx = d1 / (2 * det);
    cy = d2 / (2 * det);
  }

  const radii = sampled.map((p) => Math.hypot(p.x - cx, p.y - cy));
  const meanR = radii.reduce((a, b) => a + b, 0) / radii.length;
  if (meanR < 12) return null;

  const variance = radii.reduce((acc, r) => acc + (r - meanR) ** 2, 0) / radii.length;
  const cv = Math.sqrt(variance) / meanR;
  if (cv > 0.23) return null;

  // Verify angular sweep covers at least ~260°
  let totalAngle = 0;
  for (let i = 1; i < sampled.length; i++) {
    const a1 = Math.atan2(sampled[i - 1].y - cy, sampled[i - 1].x - cx);
    const a2 = Math.atan2(sampled[i].y - cy, sampled[i].x - cx);
    let da = a2 - a1;
    while (da > Math.PI) da -= Math.PI * 2;
    while (da < -Math.PI) da += Math.PI * 2;
    totalAngle += da;
  }
  if (Math.abs(totalAngle) < Math.PI * 1.45) return null;

  return { cx, cy, radius: meanR };
}

/**
 * Classifies a single freehand pointer stroke into one of the 5 modeless geometry actions:
 * Point | Scribble Erase | Circle | Angle Mark | Line Segment.
 */
export function recognizeStroke(
  rawPoints: Vec2[],
  scene: GeometryScene
): RecognizedStroke | null {
  if (rawPoints.length === 0) return null;
  const pathLen = totalPathLength(rawPoints);

  // 1. Short tap -> Point
  if (pathLen < 8) {
    return { kind: "point", x: rawPoints[0].x, y: rawPoints[0].y };
  }

  // 2. Scribble-to-erase
  if (isScribbleErase(rawPoints)) {
    return { kind: "erase", path: rawPoints };
  }

  // 3. Closed circle
  const circle = tryRecognizeCircle(rawPoints);
  if (circle) {
    return { kind: "circle", ...circle };
  }

  // 4. Short angle arc at an existing vertex
  const angleMark = tryRecognizeAngleMark(rawPoints, scene);
  if (angleMark) {
    return { kind: "angle", ...angleMark };
  }

  // 5. Straight line segment (fallback if sufficiently linear)
  const start = rawPoints[0];
  const end = rawPoints[rawPoints.length - 1];
  const chord = dist(start, end);
  if (chord >= 10) {
    let maxDev = 0;
    for (const p of rawPoints) {
      const d = pointToLineDistance(p, start, end);
      if (d > maxDev) maxDev = d;
    }
    if (maxDev <= Math.max(12, chord * 0.18)) {
      return { kind: "segment", start, end };
    }
  }

  return null;
}

/**
 * Helper to check if an erase path hits a segment or circle.
 */
export function eraseObjectsAlongPath(scene: GeometryScene, path: Vec2[]): boolean {
  const hitThreshold = 12;
  const segsBefore = scene.segments.length;
  const circlesBefore = scene.circles.length;
  const anglesBefore = scene.angles.length;

  scene.segments = scene.segments.filter((seg) => {
    const p1 = getPointById(scene, seg.p1Id);
    const p2 = getPointById(scene, seg.p2Id);
    if (!p1 || !p2) return false;
    for (const pt of path) {
      const d = distToFiniteSegment(pt, p1, p2);
      if (d <= hitThreshold) return false;
    }
    return true;
  });

  scene.circles = scene.circles.filter((c) => {
    const center = getPointById(scene, c.centerId);
    if (!center) return false;
    for (const pt of path) {
      const radialDiff = Math.abs(dist(pt, center) - c.radius);
      if (radialDiff <= hitThreshold) return false;
    }
    return true;
  });

  // Remove orphaned angle marks whose segments were deleted
  const validEdge = (a: string, b: string) =>
    scene.segments.some(
      (s) => (s.p1Id === a && s.p2Id === b) || (s.p1Id === b && s.p2Id === a)
    );
  scene.angles = scene.angles.filter(
    (m) => validEdge(m.vertexId, m.p1Id) && validEdge(m.vertexId, m.p2Id)
  );

  // Remove isolated points only if user directly scribbled over them and they have no attached objects
  const usedPtIds = new Set<string>();
  scene.segments.forEach((s) => {
    usedPtIds.add(s.p1Id);
    usedPtIds.add(s.p2Id);
  });
  scene.circles.forEach((c) => usedPtIds.add(c.centerId));
  const ptsBefore = scene.points.length;
  scene.points = scene.points.filter((pt) => {
    if (usedPtIds.has(pt.id)) return true;
    return !path.some((p) => dist(p, pt) <= hitThreshold);
  });

  return (
    scene.segments.length !== segsBefore ||
    scene.circles.length !== circlesBefore ||
    scene.angles.length !== anglesBefore ||
    scene.points.length !== ptsBefore
  );
}

export function distToFiniteSegment(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return dist(p, a);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return dist(p, { x: a.x + t * dx, y: a.y + t * dy });
}
