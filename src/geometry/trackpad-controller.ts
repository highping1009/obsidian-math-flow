import {
  GeoPoint,
  GeometryScene,
  Vec2,
  genGeoId,
  getPointById,
  nextPointLabel
} from "./model";
import { distToFiniteSegment, eraseObjectsAlongPath, recognizeStroke } from "./recognizer";
import { SnapResult, dist, snapCursor } from "./snapper";
import { HapticPattern } from "../native/haptic-bridge";

export type ControllerMode =
  | { type: "idle" }
  | { type: "drawing_stroke"; points: Vec2[]; startSnap: SnapResult }
  | { type: "rubber_band"; startPointId: string; currentSnap: SnapResult }
  | { type: "dragging_point"; pointId: string; moved: boolean; startPos: Vec2 };

export interface TrackpadControllerCallbacks {
  onSceneChanged: (scene: GeometryScene) => void;
  onRenderOverlay: (overlay: OverlayState) => void;
  onHaptic: (pattern: HapticPattern) => void;
  onRequestRenamePoint: (point: GeoPoint) => void;
}

export interface OverlayState {
  strokePreview?: Vec2[];
  rubberBand?: { from: Vec2; to: Vec2; snap: SnapResult };
  activeSnap?: SnapResult;
}

/**
 * Pure Trackpad Zero-Modifier, Zero-Scroll-Trap Geometry State Machine:
 * 1. Blank tap -> create point
 * 2. Blank drag (press-drag or macOS Three-Finger Drag) -> one-stroke recognition (segment/circle/angle/erase)
 * 3. Existing point tap -> enter zero-pressure rubber-band line preview -> second tap commits segment
 * 4. Existing point drag -> smoothly move vertex
 * 5. Double-tap segment/circle -> toggle dashed auxiliary style
 * 6. Double-tap point -> rename point label
 * (Wheel / two-finger scroll is NEVER intercepted -> Zero Scroll Trap!)
 */
export class TrackpadGeometryController {
  private mode: ControllerMode = { type: "idle" };
  private lastTapTime = 0;
  private lastTapPos: Vec2 = { x: -999, y: -999 };
  private lastSnapKey = "";
  private activePointerId: number | null = null;

  constructor(
    public scene: GeometryScene,
    private readonly cb: TrackpadControllerCallbacks
  ) {}

  getMode(): ControllerMode {
    return this.mode;
  }

  cancel(): void {
    if (this.mode.type !== "idle") {
      this.mode = { type: "idle" };
      this.activePointerId = null;
      this.lastSnapKey = "";
      this.cb.onRenderOverlay({});
    }
  }

  onPointerDown(pos: Vec2, pointerId = 1): void {
    this.activePointerId = pointerId;
    const now = Date.now();
    const isDoubleTap = now - this.lastTapTime < 340 && dist(pos, this.lastTapPos) < 14;
    this.lastTapTime = now;
    this.lastTapPos = pos;

    // If currently in zero-pressure rubber-band line mode, second tap completes the segment!
    if (this.mode.type === "rubber_band") {
      const startPt = getPointById(this.scene, this.mode.startPointId);
      if (startPt) {
        const snap = snapCursor(this.scene, pos, {
          anchor: startPt,
          excludePointId: startPt.id
        });
        if (dist(startPt, snap) >= 6) {
          const endPt = this.resolveOrCreatePoint(snap);
          this.addSegmentUnique(startPt.id, endPt.id, false);
          this.cb.onHaptic("alignment");
          this.cb.onSceneChanged(this.scene);
        }
      }
      this.mode = { type: "idle" };
      this.lastSnapKey = "";
      this.cb.onRenderOverlay({});
      return;
    }

    // Check if touching an existing point
    const hitPoint = this.findHitPoint(pos, 12);
    if (hitPoint) {
      if (isDoubleTap) {
        this.mode = { type: "idle" };
        this.cb.onRequestRenamePoint(hitPoint);
        return;
      }
      this.mode = {
        type: "dragging_point",
        pointId: hitPoint.id,
        moved: false,
        startPos: { ...pos }
      };
      return;
    }

    // Check double-tap on segment or circle -> toggle dashed auxiliary line
    if (isDoubleTap) {
      const hitSeg = this.findHitSegment(pos, 9);
      if (hitSeg) {
        hitSeg.dashed = !hitSeg.dashed;
        this.cb.onHaptic("generic");
        this.cb.onSceneChanged(this.scene);
        return;
      }
      const hitCircle = this.findHitCircle(pos, 9);
      if (hitCircle) {
        hitCircle.dashed = !hitCircle.dashed;
        this.cb.onHaptic("generic");
        this.cb.onSceneChanged(this.scene);
        return;
      }
    }

    // Start freehand stroke from blank space (snapped to intersection/midpoint if close)
    const startSnap = snapCursor(this.scene, pos);
    this.mode = {
      type: "drawing_stroke",
      points: [{ x: startSnap.x, y: startSnap.y }],
      startSnap
    };
    this.cb.onRenderOverlay({
      strokePreview: this.mode.points,
      activeSnap: startSnap.kind !== "none" ? startSnap : undefined
    });
  }

  onPointerMove(pos: Vec2): void {
    if (this.mode.type === "rubber_band") {
      const startPt = getPointById(this.scene, this.mode.startPointId);
      if (!startPt) {
        this.cancel();
        return;
      }
      const snap = snapCursor(this.scene, pos, {
        anchor: startPt,
        excludePointId: startPt.id
      });
      this.mode.currentSnap = snap;
      if (snap.kind !== "none" && snap.targetKey !== this.lastSnapKey) {
        this.lastSnapKey = snap.targetKey;
        this.cb.onHaptic("alignment");
      } else if (snap.kind === "none") {
        this.lastSnapKey = "";
      }
      this.cb.onRenderOverlay({
        rubberBand: { from: startPt, to: { x: snap.x, y: snap.y }, snap },
        activeSnap: snap.kind !== "none" ? snap : undefined
      });
      return;
    }

    if (this.mode.type === "dragging_point") {
      if (dist(pos, this.mode.startPos) >= 5) {
        this.mode.moved = true;
      }
      if (this.mode.moved) {
        const pt = getPointById(this.scene, this.mode.pointId);
        if (pt) {
          // Light horizontal/vertical alignment snap to other points while dragging
          let nx = pos.x;
          let ny = pos.y;
          let snapKey = "";
          for (const other of this.scene.points) {
            if (other.id === pt.id) continue;
            if (Math.abs(nx - other.x) <= 5) {
              nx = other.x;
              snapKey = `alignX:${other.id}`;
            }
            if (Math.abs(ny - other.y) <= 5) {
              ny = other.y;
              snapKey = `alignY:${other.id}`;
            }
          }
          if (snapKey && snapKey !== this.lastSnapKey) {
            this.lastSnapKey = snapKey;
            this.cb.onHaptic("alignment");
          } else if (!snapKey) {
            this.lastSnapKey = "";
          }
          pt.x = Math.max(8, Math.min(this.scene.width - 8, nx));
          pt.y = Math.max(8, Math.min(this.scene.height - 8, ny));
          this.cb.onSceneChanged(this.scene);
        }
      }
      return;
    }

    if (this.mode.type === "drawing_stroke") {
      const pts = this.mode.points;
      const last = pts[pts.length - 1];
      if (dist(last, pos) >= 2.5) {
        pts.push({ x: pos.x, y: pos.y });
        this.cb.onRenderOverlay({ strokePreview: pts });
      }
    }
  }

  onPointerUp(pos: Vec2): void {
    this.activePointerId = null;

    if (this.mode.type === "dragging_point") {
      const { pointId, moved } = this.mode;
      if (!moved) {
        // Short tap on an existing point -> enter zero-pressure rubber-band line preview!
        const pt = getPointById(this.scene, pointId);
        if (pt) {
          this.mode = {
            type: "rubber_band",
            startPointId: pointId,
            currentSnap: { x: pt.x, y: pt.y, kind: "none", targetKey: "" }
          };
          this.cb.onRenderOverlay({
            rubberBand: { from: pt, to: pt, snap: this.mode.currentSnap }
          });
          return;
        }
      }
      this.mode = { type: "idle" };
      this.lastSnapKey = "";
      this.cb.onRenderOverlay({});
      return;
    }

    if (this.mode.type === "drawing_stroke") {
      const { points, startSnap } = this.mode;
      if (dist(points[points.length - 1], pos) >= 1) {
        points.push({ x: pos.x, y: pos.y });
      }
      this.mode = { type: "idle" };
      this.cb.onRenderOverlay({});

      const recognized = recognizeStroke(points, this.scene);
      if (!recognized) return;

      switch (recognized.kind) {
        case "point": {
          const snap = snapCursor(this.scene, recognized);
          this.resolveOrCreatePoint(snap);
          this.cb.onHaptic("generic");
          this.cb.onSceneChanged(this.scene);
          break;
        }
        case "segment": {
          const s1 = startSnap.kind !== "none" ? startSnap : snapCursor(this.scene, recognized.start);
          const p1 = this.resolveOrCreatePoint(s1);
          const s2 = snapCursor(this.scene, recognized.end, {
            anchor: p1,
            excludePointId: p1.id
          });
          const p2 = this.resolveOrCreatePoint(s2);
          if (p1.id !== p2.id) {
            this.addSegmentUnique(p1.id, p2.id, false);
            this.cb.onHaptic("alignment");
            this.cb.onSceneChanged(this.scene);
          }
          break;
        }
        case "circle": {
          const centerSnap = snapCursor(this.scene, { x: recognized.cx, y: recognized.cy });
          const centerPt = this.resolveOrCreatePoint(centerSnap, true);
          this.scene.circles.push({
            id: genGeoId("cir"),
            centerId: centerPt.id,
            radius: Math.round(recognized.radius * 10) / 10,
            dashed: false
          });
          this.cb.onHaptic("alignment");
          this.cb.onSceneChanged(this.scene);
          break;
        }
        case "angle": {
          const exists = this.scene.angles.some(
            (a) =>
              a.vertexId === recognized.vertexId &&
              ((a.p1Id === recognized.p1Id && a.p2Id === recognized.p2Id) ||
                (a.p1Id === recognized.p2Id && a.p2Id === recognized.p1Id))
          );
          if (!exists) {
            this.scene.angles.push({
              id: genGeoId("ang"),
              vertexId: recognized.vertexId,
              p1Id: recognized.p1Id,
              p2Id: recognized.p2Id,
              isRightAngle: recognized.isRightAngle
            });
            this.cb.onHaptic("alignment");
            this.cb.onSceneChanged(this.scene);
          }
          break;
        }
        case "erase": {
          if (eraseObjectsAlongPath(this.scene, recognized.path)) {
            this.cb.onHaptic("generic");
            this.cb.onSceneChanged(this.scene);
          }
          break;
        }
      }
    }
  }

  renamePoint(pointId: string, newLabel: string): void {
    const pt = getPointById(this.scene, pointId);
    if (!pt) return;
    pt.label = newLabel.trim();
    this.cb.onSceneChanged(this.scene);
  }

  private resolveOrCreatePoint(snap: SnapResult, preferCenter = false): GeoPoint {
    if (snap.pointId) {
      const existing = getPointById(this.scene, snap.pointId);
      if (existing) return existing;
    }
    const near = this.findHitPoint(snap, 8);
    if (near) return near;
    const pt: GeoPoint = {
      id: genGeoId("pt"),
      x: Math.round(snap.x * 10) / 10,
      y: Math.round(snap.y * 10) / 10,
      label: nextPointLabel(this.scene, preferCenter)
    };
    this.scene.points.push(pt);
    return pt;
  }

  private addSegmentUnique(p1Id: string, p2Id: string, dashed: boolean): void {
    const dup = this.scene.segments.find(
      (s) => (s.p1Id === p1Id && s.p2Id === p2Id) || (s.p1Id === p2Id && s.p2Id === p1Id)
    );
    if (dup) return;
    this.scene.segments.push({
      id: genGeoId("seg"),
      p1Id,
      p2Id,
      dashed
    });
  }

  private findHitPoint(pos: Vec2, radius: number): GeoPoint | null {
    let best: { pt: GeoPoint; d: number } | null = null;
    for (const pt of this.scene.points) {
      const d = dist(pos, pt);
      if (d <= radius && (!best || d < best.d)) {
        best = { pt, d };
      }
    }
    return best?.pt ?? null;
  }

  private findHitSegment(pos: Vec2, radius: number) {
    for (const seg of this.scene.segments) {
      const p1 = getPointById(this.scene, seg.p1Id);
      const p2 = getPointById(this.scene, seg.p2Id);
      if (!p1 || !p2) continue;
      if (distToFiniteSegment(pos, p1, p2) <= radius) return seg;
    }
    return null;
  }

  private findHitCircle(pos: Vec2, radius: number) {
    for (const c of this.scene.circles) {
      const center = getPointById(this.scene, c.centerId);
      if (!center) continue;
      if (Math.abs(dist(pos, center) - c.radius) <= radius) return c;
    }
    return null;
  }
}
