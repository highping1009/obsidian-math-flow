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

export type AdjustingShape =
  | { kind: "segment"; start: Vec2; startSnap: SnapResult; end: Vec2; endSnap: SnapResult }
  | { kind: "circle"; center: Vec2; centerSnap: SnapResult; radius: number; radiusSnap?: SnapResult };

export type ControllerMode =
  | { type: "idle" }
  | { type: "drawing_stroke"; points: Vec2[]; startSnap: SnapResult }
  | { type: "adjusting_shape"; shape: AdjustingShape }
  | { type: "rubber_band"; startPointId: string; currentSnap: SnapResult }
  | { type: "dragging_point"; pointId: string; moved: boolean; startPos: Vec2 }
  | { type: "erasing"; sticky: boolean; moved: boolean; cursor: Vec2; prevPos: Vec2 };

export interface TrackpadControllerCallbacks {
  onSceneChanged: (scene: GeometryScene) => void;
  onRenderOverlay: (overlay: OverlayState) => void;
  onHaptic: (pattern: HapticPattern) => void;
  onRequestRenamePoint: (point: GeoPoint) => void;
  isHoldToShapeEnabled?: () => boolean;
}

export interface OverlayState {
  strokePreview?: Vec2[];
  rubberBand?: { from: Vec2; to: Vec2; snap: SnapResult };
  adjustingShape?: AdjustingShape;
  eraserCursor?: Vec2;
  activeSnap?: SnapResult;
}

const HOLD_DWELL_MS = 380;
const HOLD_MOVE_EPSILON = 4.0;
const HOLD_MIN_PATH_LEN = 22;

/**
 * Pure Trackpad Zero-Modifier, Zero-Scroll-Trap Geometry State Machine:
 * 1. Blank tap -> create point
 * 2. Blank drag -> one-stroke recognition (segment/circle/angle/erase)
 *    + GoodNotes Hold-to-Shape: pause ~380ms mid-stroke to snap into exact line/circle with haptic pulse;
 *      keep dragging while held to smoothly adjust endpoint / angle / circle radius!
 * 3. Right-click / Two-finger tap -> Eraser mode (right-drag erases while held; two-finger tap toggles
 *    zero-pressure glide eraser where sweeping over any element erases it immediately; tap/Esc exits)
 * 4. Existing point tap -> zero-pressure rubber-band line preview -> second tap commits segment
 * 5. Existing point drag -> smoothly move vertex
 * 6. Double-tap segment/circle -> toggle dashed auxiliary style; double-tap point -> rename label
 * (Wheel / two-finger scroll is NEVER intercepted -> Zero Scroll Trap!)
 */
export class TrackpadGeometryController {
  private mode: ControllerMode = { type: "idle" };
  private lastTapTime = 0;
  private lastTapPos: Vec2 = { x: -999, y: -999 };
  private lastSnapKey = "";
  private activePointerId: number | null = null;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private holdAnchorPos: Vec2 | null = null;

  constructor(
    public scene: GeometryScene,
    private readonly cb: TrackpadControllerCallbacks
  ) {}

  getMode(): ControllerMode {
    return this.mode;
  }

  private clearHoldTimer(): void {
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    this.holdAnchorPos = null;
  }

  cancel(): void {
    this.clearHoldTimer();
    if (this.mode.type !== "idle") {
      this.mode = { type: "idle" };
      this.activePointerId = null;
      this.lastSnapKey = "";
      this.cb.onRenderOverlay({});
    }
  }

  /**
   * Handles pointerdown. `button === 2` (right-click / Mac trackpad two-finger click) opens the Eraser!
   */
  onPointerDown(pos: Vec2, pointerId = 1, button = 0): void {
    this.clearHoldTimer();
    this.activePointerId = pointerId;

    // --- Right-click / Two-finger tap -> Eraser ---
    if (button === 2) {
      if (this.mode.type === "erasing" && this.mode.sticky) {
        // Second right-tap exits sticky eraser mode
        this.cancel();
        return;
      }
      this.mode = {
        type: "erasing",
        sticky: false,
        moved: false,
        cursor: { ...pos },
        prevPos: { ...pos }
      };
      // Immediately erase if clicking directly on an element
      if (eraseObjectsAlongPath(this.scene, [pos])) {
        this.cb.onHaptic("generic");
        this.cb.onSceneChanged(this.scene);
      }
      this.cb.onRenderOverlay({ eraserCursor: pos });
      return;
    }

    // Left-click while in sticky eraser mode exits eraser cleanly
    if (this.mode.type === "erasing" && this.mode.sticky) {
      this.cancel();
      return;
    }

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
    // --- Eraser sweep: erase any touched element immediately ---
    if (this.mode.type === "erasing") {
      if (dist(pos, this.mode.prevPos) >= 4) {
        this.mode.moved = true;
      }
      const sweepPath = [this.mode.prevPos, pos];
      this.mode.prevPos = { ...pos };
      this.mode.cursor = { ...pos };
      if (eraseObjectsAlongPath(this.scene, sweepPath)) {
        this.cb.onHaptic("generic");
        this.cb.onSceneChanged(this.scene);
      }
      this.cb.onRenderOverlay({ eraserCursor: pos });
      return;
    }

    // --- GoodNotes Hold-to-Shape Live Adjustment ---
    if (this.mode.type === "adjusting_shape") {
      const shape = this.mode.shape;
      if (shape.kind === "segment") {
        const endSnap = snapCursor(this.scene, pos, {
          anchor: shape.start,
          excludePointId: shape.startSnap.pointId
        });
        shape.end = { x: endSnap.x, y: endSnap.y };
        shape.endSnap = endSnap;
        if (endSnap.kind !== "none" && endSnap.targetKey !== this.lastSnapKey) {
          this.lastSnapKey = endSnap.targetKey;
          this.cb.onHaptic("alignment");
        } else if (endSnap.kind === "none") {
          this.lastSnapKey = "";
        }
        this.cb.onRenderOverlay({
          adjustingShape: shape,
          activeSnap: endSnap.kind !== "none" ? endSnap : undefined
        });
      } else {
        // Circle radius adjustment: snap circumference onto any existing vertex if cursor is close!
        const radSnap = snapCursor(this.scene, pos, {
          excludePointId: shape.centerSnap.pointId
        });
        const target = radSnap.kind === "point" ? radSnap : pos;
        shape.radius = Math.max(12, dist(shape.center, target));
        shape.radiusSnap = radSnap.kind === "point" ? radSnap : undefined;
        if (radSnap.kind === "point" && radSnap.targetKey !== this.lastSnapKey) {
          this.lastSnapKey = radSnap.targetKey;
          this.cb.onHaptic("alignment");
        } else if (radSnap.kind !== "point") {
          this.lastSnapKey = "";
        }
        this.cb.onRenderOverlay({
          adjustingShape: shape,
          activeSnap: radSnap.kind === "point" ? radSnap : undefined
        });
      }
      return;
    }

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
      this.armHoldToShapeTimer(pos);
    }
  }

  /**
   * Arms/resets the GoodNotes-style dwell timer while drawing a stroke.
   * When the pointer pauses within HOLD_MOVE_EPSILON for HOLD_DWELL_MS, snaps the stroke
   * into an exact line segment or circle with haptic feedback and enters live adjustment mode!
   */
  private armHoldToShapeTimer(pos: Vec2): void {
    const enabled = this.cb.isHoldToShapeEnabled ? this.cb.isHoldToShapeEnabled() : true;
    if (!enabled) return;

    if (this.holdAnchorPos && dist(this.holdAnchorPos, pos) <= HOLD_MOVE_EPSILON && this.holdTimer) {
      // Still dwelling near the same anchor -> let the existing timer fire!
      return;
    }

    this.clearHoldTimer();
    this.holdAnchorPos = { ...pos };
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.trySnapHeldStroke();
    }, HOLD_DWELL_MS);
  }

  private trySnapHeldStroke(): void {
    if (this.mode.type !== "drawing_stroke") return;
    const { points, startSnap } = this.mode;
    if (points.length < 3) return;

    let pathLen = 0;
    for (let i = 1; i < points.length; i++) pathLen += dist(points[i - 1], points[i]);
    if (pathLen < HOLD_MIN_PATH_LEN) return;

    const recognized = recognizeStroke(points, this.scene);
    if (!recognized) return;

    if (recognized.kind === "segment") {
      const s1 = startSnap.kind !== "none" ? startSnap : snapCursor(this.scene, recognized.start);
      const s2 = snapCursor(this.scene, recognized.end, {
        anchor: s1,
        excludePointId: s1.pointId
      });
      const shape: AdjustingShape = {
        kind: "segment",
        start: { x: s1.x, y: s1.y },
        startSnap: s1,
        end: { x: s2.x, y: s2.y },
        endSnap: s2
      };
      this.mode = { type: "adjusting_shape", shape };
      this.cb.onHaptic("alignment");
      this.cb.onRenderOverlay({
        adjustingShape: shape,
        activeSnap: s2.kind !== "none" ? s2 : undefined
      });
    } else if (recognized.kind === "circle") {
      const cSnap = snapCursor(this.scene, { x: recognized.cx, y: recognized.cy });
      const shape: AdjustingShape = {
        kind: "circle",
        center: { x: cSnap.x, y: cSnap.y },
        centerSnap: cSnap,
        radius: Math.max(12, Math.round(recognized.radius * 10) / 10)
      };
      this.mode = { type: "adjusting_shape", shape };
      this.cb.onHaptic("alignment");
      this.cb.onRenderOverlay({
        adjustingShape: shape,
        activeSnap: cSnap.kind !== "none" ? cSnap : undefined
      });
    }
  }

  onPointerUp(pos: Vec2, button = 0): void {
    this.clearHoldTimer();
    this.activePointerId = null;

    // Right-button release:
    // - If user dragged while holding right-click -> exit erasing mode immediately.
    // - If user did a quick two-finger tap (no movement) -> stay in Sticky Glide Eraser mode!
    if (this.mode.type === "erasing" && button === 2) {
      if (this.mode.moved) {
        this.mode = { type: "idle" };
        this.cb.onRenderOverlay({});
      } else {
        this.mode.sticky = true;
        this.cb.onRenderOverlay({ eraserCursor: pos });
      }
      return;
    }

    // Commit GoodNotes-adjusted shape!
    if (this.mode.type === "adjusting_shape") {
      const shape = this.mode.shape;
      this.mode = { type: "idle" };
      this.lastSnapKey = "";
      this.cb.onRenderOverlay({});

      if (shape.kind === "segment") {
        const p1 = this.resolveOrCreatePoint(shape.startSnap);
        const p2 = this.resolveOrCreatePoint(shape.endSnap);
        if (p1.id !== p2.id) {
          this.addSegmentUnique(p1.id, p2.id, false);
          this.cb.onSceneChanged(this.scene);
        }
      } else if (shape.kind === "circle") {
        const centerPt = this.resolveOrCreatePoint(shape.centerSnap, true);
        this.scene.circles.push({
          id: genGeoId("cir"),
          centerId: centerPt.id,
          radius: Math.round(shape.radius * 10) / 10,
          dashed: false
        });
        this.cb.onSceneChanged(this.scene);
      }
      return;
    }

    if (this.mode.type === "dragging_point") {
      const { pointId, moved } = this.mode;
      if (!moved) {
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
