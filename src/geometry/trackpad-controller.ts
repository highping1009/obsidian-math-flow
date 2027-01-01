import {
  GeoPoint,
  GeometryScene,
  Vec2,
  genGeoId,
  getPointById,
  nextPointLabel
} from "./model";
import { distToFiniteSegment, eraseObjectsAlongPath, recognizeStroke } from "./recognizer";
import { SnapResult, dist, snapCircumcircle, snapCursor } from "./snapper";
import { HapticPattern } from "../native/haptic-bridge";

export type AdjustingShape =
  | { kind: "segment"; start: Vec2; startSnap: SnapResult; end: Vec2; endSnap: SnapResult }
  | {
      kind: "circle";
      center: Vec2;
      centerSnap: SnapResult;
      radius: number;
      radiusSnap?: SnapResult;
      circumcircleLabel?: string;
    };

export type ControllerMode =
  | { type: "idle" }
  | { type: "drawing_stroke"; points: Vec2[]; startSnap: SnapResult }
  | { type: "adjusting_shape"; shape: AdjustingShape }
  | { type: "rubber_band"; startPointId: string; currentSnap: SnapResult }
  | { type: "dragging_point"; pointId: string; moved: boolean; startPos: Vec2; snapshotCaptured: boolean }
  | {
      type: "dragging_component";
      pointIds: string[];
      segmentIds: string[];
      startPos: Vec2;
      origins: Map<string, Vec2>;
      snapshotCaptured: boolean;
    }
  | {
      type: "resizing_circle";
      circleId: string;
      centerId: string;
      snapshotCaptured: boolean;
    }
  | {
      type: "panning_scene";
      startPos: Vec2;
      origins: Map<string, Vec2>;
      snapshotCaptured: boolean;
    }
  | { type: "erasing"; sticky: boolean; moved: boolean; cursor: Vec2; prevPos: Vec2; snapshotCaptured: boolean };

export interface ViewportBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface TrackpadControllerCallbacks {
  onSceneChanged: (scene: GeometryScene) => void;
  onRenderOverlay: (overlay: OverlayState) => void;
  onHaptic: (pattern: HapticPattern) => void;
  onRequestRenamePoint: (point: GeoPoint) => void;
  isHoldToShapeEnabled?: () => boolean;
  /** Optional active viewport bounds (e.g. expanded 1:1 Focus Overlay bounds) */
  getViewportBounds?: () => ViewportBounds;
}

export interface GrabHighlight {
  segmentIds?: string[];
  circleId?: string;
  badge?: { x: number; y: number; text: string };
}

export interface OverlayState {
  strokePreview?: Vec2[];
  rubberBand?: { from: Vec2; to: Vec2; snap: SnapResult };
  adjustingShape?: AdjustingShape;
  grabHighlight?: GrabHighlight;
  eraserCursor?: Vec2;
  activeSnap?: SnapResult;
}

const HOLD_DWELL_MS = 380;
const HOLD_MOVE_EPSILON = 4.0;
const HOLD_MIN_PATH_LEN = 22;
const GRAB_ELEMENT_DWELL_MS = 220;
const GRAB_PAN_DWELL_MS = 280;
const GRAB_CANCEL_DIST = 6.0;
const MAX_UNDO_HISTORY = 50;

/**
 * Pure Trackpad Zero-Modifier, Zero-Scroll-Trap Geometry State Machine:
 * 1. Blank tap -> create point
 * 2. Blank drag -> one-stroke recognition (segment/polygon/circle/angle/erase)
 *    + GoodNotes Hold-to-Shape: pause ~380ms mid-stroke to snap into exact line/circle with haptic pulse;
 *      keep dragging while held to smoothly adjust endpoint / angle / circle radius!
 *    + 3-point Circumcircle snap & Perpendicular auto right-angle mark
 * 3. Right-click / Two-finger tap -> Eraser mode (right-drag erases while held; two-finger tap toggles
 *    zero-pressure glide eraser where sweeping over any element erases it immediately; tap/Esc exits)
 * 4. Existing point tap -> zero-pressure rubber-band line preview -> second tap commits segment
 * 5. Existing point drag -> smoothly move vertex
 * 6. Double-tap segment/circle -> toggle dashed auxiliary style; double-tap point -> rename label
 * 7. Scoped Undo / Redo history stack (⌘+Z / ⌘+⇧+Z)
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
  private grabTimer: ReturnType<typeof setTimeout> | null = null;
  private grabStartPos: Vec2 | null = null;
  private undoStack: string[] = [];
  private redoStack: string[] = [];

  constructor(
    public scene: GeometryScene,
    private readonly cb: TrackpadControllerCallbacks
  ) {}

  getMode(): ControllerMode {
    return this.mode;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  private captureSnapshot(): string {
    return JSON.stringify(this.scene);
  }

  private pushUndoSnapshot(snapshot?: string): void {
    const snap = snapshot ?? this.captureSnapshot();
    if (this.undoStack[this.undoStack.length - 1] === snap) return;
    this.undoStack.push(snap);
    if (this.undoStack.length > MAX_UNDO_HISTORY) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
  }

  private applySnapshot(snapshot: string): void {
    const parsed = JSON.parse(snapshot) as GeometryScene;
    this.scene.version = parsed.version;
    this.scene.width = parsed.width;
    this.scene.height = parsed.height;
    this.scene.points = parsed.points;
    this.scene.segments = parsed.segments;
    this.scene.circles = parsed.circles;
    this.scene.angles = parsed.angles;
  }

  undo(): boolean {
    if (this.undoStack.length === 0) return false;
    this.cancel();
    const prev = this.undoStack.pop()!;
    this.redoStack.push(this.captureSnapshot());
    this.applySnapshot(prev);
    this.cb.onHaptic("generic");
    this.cb.onSceneChanged(this.scene);
    return true;
  }

  redo(): boolean {
    if (this.redoStack.length === 0) return false;
    this.cancel();
    const next = this.redoStack.pop()!;
    this.undoStack.push(this.captureSnapshot());
    this.applySnapshot(next);
    this.cb.onHaptic("generic");
    this.cb.onSceneChanged(this.scene);
    return true;
  }

  private getClampBounds(): ViewportBounds {
    if (this.cb.getViewportBounds) {
      return this.cb.getViewportBounds();
    }
    return {
      minX: 8,
      minY: 8,
      maxX: Math.max(24, this.scene.width - 8),
      maxY: Math.max(24, this.scene.height - 8)
    };
  }

  resizeScene(width: number, height: number): void {
    const w = Math.max(240, Math.min(1600, Math.round(width)));
    const h = Math.max(160, Math.min(1200, Math.round(height)));
    if (w === this.scene.width && h === this.scene.height) return;
    this.pushUndoSnapshot();
    this.scene.width = w;
    this.scene.height = h;
    this.cb.onSceneChanged(this.scene);
  }

  private clearHoldTimer(): void {
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    this.holdAnchorPos = null;
  }

  private clearGrabTimer(): void {
    if (this.grabTimer) {
      clearTimeout(this.grabTimer);
      this.grabTimer = null;
    }
    this.grabStartPos = null;
  }

  cancel(): void {
    this.clearHoldTimer();
    this.clearGrabTimer();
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
    this.clearGrabTimer();
    this.activePointerId = pointerId;

    // --- Right-click / Two-finger tap -> Eraser ---
    if (button === 2) {
      if (this.mode.type === "erasing" && this.mode.sticky) {
        // Second right-tap exits sticky eraser mode
        this.cancel();
        return;
      }
      const preSnap = this.captureSnapshot();
      this.mode = {
        type: "erasing",
        sticky: false,
        moved: false,
        cursor: { ...pos },
        prevPos: { ...pos },
        snapshotCaptured: false
      };
      // Immediately erase if clicking directly on an element
      if (eraseObjectsAlongPath(this.scene, [pos])) {
        this.pushUndoSnapshot(preSnap);
        this.mode.snapshotCaptured = true;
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
          this.pushUndoSnapshot();
          const endPt = this.resolveOrCreatePoint(snap);
          this.addSegmentUnique(startPt.id, endPt.id, false);
          if (snap.kind === "perpendicular" && snap.perpSegmentId) {
            this.addRightAngleForPerpFoot(startPt.id, endPt.id, snap.perpSegmentId);
          }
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
        startPos: { ...pos },
        snapshotCaptured: false
      };
      return;
    }

    // Check double-tap on segment or circle -> toggle dashed auxiliary line
    if (isDoubleTap) {
      const hitSeg = this.findHitSegment(pos, 9);
      if (hitSeg) {
        this.pushUndoSnapshot();
        hitSeg.dashed = !hitSeg.dashed;
        this.cb.onHaptic("generic");
        this.cb.onSceneChanged(this.scene);
        return;
      }
      const hitCircle = this.findHitCircle(pos, 9);
      if (hitCircle) {
        this.pushUndoSnapshot();
        hitCircle.dashed = !hitCircle.dashed;
        this.cb.onHaptic("generic");
        this.cb.onSceneChanged(this.scene);
        return;
      }
    }

    // Start freehand stroke from blank space / segment / circle (snapped to intersection/midpoint if close)
    const startSnap = snapCursor(this.scene, pos);
    const hitCircle = this.findHitCircle(pos, 10);
    const hitSeg = this.findHitSegment(pos, 10);

    this.mode = {
      type: "drawing_stroke",
      points: [{ x: startSnap.x, y: startSnap.y }],
      startSnap
    };
    this.cb.onRenderOverlay({
      strokePreview: this.mode.points,
      activeSnap: startSnap.kind !== "none" ? startSnap : undefined
    });

    // Zero-conflict Hold-to-Grab:
    // - Hold still ~220ms on a circle circumference -> Haptic lock -> Compass radius resize!
    // - Hold still ~220ms on a segment body -> Haptic lock -> Rigid-body move connected shape!
    // - Hold still ~280ms on blank space (non-empty scene) -> Haptic lock -> Pan entire figure!
    // Moving immediately (> 6px) cancels the timer so freehand drawing stays 100% untouched.
    this.armHoldToGrabTimer(pos, hitCircle?.id ?? null, hitSeg?.id ?? null);
  }

  private armHoldToGrabTimer(pos: Vec2, circleId: string | null, segId: string | null): void {
    if (!circleId && !segId && this.scene.points.length === 0) return;
    this.grabStartPos = { ...pos };
    const delay = circleId || segId ? GRAB_ELEMENT_DWELL_MS : GRAB_PAN_DWELL_MS;

    this.grabTimer = setTimeout(() => {
      this.grabTimer = null;
      if (this.mode.type !== "drawing_stroke") return;

      if (circleId) {
        const circle = this.scene.circles.find((c) => c.id === circleId);
        if (!circle) return;
        this.mode = {
          type: "resizing_circle",
          circleId: circle.id,
          centerId: circle.centerId,
          snapshotCaptured: false
        };
        this.cb.onHaptic("generic");
        this.cb.onRenderOverlay({
          grabHighlight: {
            circleId: circle.id,
            badge: { x: pos.x, y: pos.y, text: `縮放半徑 r=${Math.round(circle.radius)}` }
          }
        });
        return;
      }

      if (segId) {
        const comp = this.collectConnectedComponent(segId);
        if (comp.pointIds.length === 0) return;
        const origins = new Map<string, Vec2>();
        for (const pid of comp.pointIds) {
          const pt = getPointById(this.scene, pid);
          if (pt) origins.set(pid, { x: pt.x, y: pt.y });
        }
        this.mode = {
          type: "dragging_component",
          pointIds: comp.pointIds,
          segmentIds: comp.segmentIds,
          startPos: { ...pos },
          origins,
          snapshotCaptured: false
        };
        this.cb.onHaptic("generic");
        this.cb.onRenderOverlay({
          grabHighlight: {
            segmentIds: comp.segmentIds,
            badge: { x: pos.x, y: pos.y, text: "拖移圖形" }
          }
        });
        return;
      }

      if (this.scene.points.length > 0) {
        const origins = new Map<string, Vec2>();
        for (const pt of this.scene.points) {
          origins.set(pt.id, { x: pt.x, y: pt.y });
        }
        this.mode = {
          type: "panning_scene",
          startPos: { ...pos },
          origins,
          snapshotCaptured: false
        };
        this.cb.onHaptic("level");
        this.cb.onRenderOverlay({
          grabHighlight: {
            badge: { x: pos.x, y: pos.y, text: "平移畫布" }
          }
        });
      }
    }, delay);
  }

  private collectConnectedComponent(seedSegId: string): { pointIds: string[]; segmentIds: string[] } {
    const seed = this.scene.segments.find((s) => s.id === seedSegId);
    if (!seed) return { pointIds: [], segmentIds: [] };
    const visitedPts = new Set<string>([seed.p1Id, seed.p2Id]);
    const visitedSegs = new Set<string>([seed.id]);
    const queue = [seed.p1Id, seed.p2Id];

    while (queue.length > 0) {
      const pid = queue.shift()!;
      for (const s of this.scene.segments) {
        if (s.p1Id === pid || s.p2Id === pid) {
          visitedSegs.add(s.id);
          const other = s.p1Id === pid ? s.p2Id : s.p1Id;
          if (!visitedPts.has(other)) {
            visitedPts.add(other);
            queue.push(other);
          }
        }
      }
    }
    return {
      pointIds: Array.from(visitedPts),
      segmentIds: Array.from(visitedSegs)
    };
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
      const preSnap = this.mode.snapshotCaptured ? undefined : this.captureSnapshot();
      if (eraseObjectsAlongPath(this.scene, sweepPath)) {
        if (!this.mode.snapshotCaptured && preSnap) {
          this.pushUndoSnapshot(preSnap);
          this.mode.snapshotCaptured = true;
        }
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
          if (!this.mode.snapshotCaptured) {
            this.pushUndoSnapshot();
            this.mode.snapshotCaptured = true;
          }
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
          const bounds = this.getClampBounds();
          pt.x = Math.max(bounds.minX, Math.min(bounds.maxX, nx));
          pt.y = Math.max(bounds.minY, Math.min(bounds.maxY, ny));
          this.cb.onSceneChanged(this.scene);
        }
      }
      return;
    }

    // --- Hold-to-Grab: Rigid-body component drag with stationary-vertex alignment snap ---
    if (this.mode.type === "dragging_component") {
      const { pointIds, segmentIds, startPos, origins } = this.mode;
      let dx = pos.x - startPos.x;
      let dy = pos.y - startPos.y;
      if (Math.hypot(dx, dy) < 1) return;

      if (!this.mode.snapshotCaptured) {
        this.pushUndoSnapshot();
        this.mode.snapshotCaptured = true;
      }

      const movedSet = new Set(pointIds);
      const stationary = this.scene.points.filter((p) => !movedSet.has(p.id));
      let snapKey = "";
      let snapBadge = "拖移圖形";
      let activeSnap: SnapResult | undefined;

      // Snap moved vertices against stationary points (coincidence first, then H/V axis alignment)
      let snappedCoincide = false;
      for (const pid of pointIds) {
        const orig = origins.get(pid);
        if (!orig) continue;
        const tx = orig.x + dx;
        const ty = orig.y + dy;
        for (const other of stationary) {
          if (dist({ x: tx, y: ty }, other) <= 7) {
            dx = other.x - orig.x;
            dy = other.y - orig.y;
            snapKey = `comp:pt:${pid}:${other.id}`;
            snapBadge = `對齊 ${other.label || "頂點"}`;
            activeSnap = { x: other.x, y: other.y, kind: "point", targetKey: snapKey, label: snapBadge };
            snappedCoincide = true;
            break;
          }
        }
        if (snappedCoincide) break;
      }

      if (!snappedCoincide) {
        for (const pid of pointIds) {
          const orig = origins.get(pid);
          if (!orig) continue;
          const tx = orig.x + dx;
          const ty = orig.y + dy;
          for (const other of stationary) {
            if (Math.abs(tx - other.x) <= 5) {
              dx = other.x - orig.x;
              snapKey = `comp:axX:${pid}:${other.id}`;
              snapBadge = "垂直對齊";
              break;
            }
            if (Math.abs(ty - other.y) <= 5) {
              dy = other.y - orig.y;
              snapKey = `comp:axY:${pid}:${other.id}`;
              snapBadge = "水平對齊";
              break;
            }
          }
          if (snapKey) break;
        }
      }

      // Clamp translation so entire rigid component stays within active viewport bounds
      const bounds = this.getClampBounds();
      let minDx = -Infinity;
      let maxDx = Infinity;
      let minDy = -Infinity;
      let maxDy = Infinity;
      for (const orig of origins.values()) {
        minDx = Math.max(minDx, bounds.minX - orig.x);
        maxDx = Math.min(maxDx, bounds.maxX - orig.x);
        minDy = Math.max(minDy, bounds.minY - orig.y);
        maxDy = Math.min(maxDy, bounds.maxY - orig.y);
      }
      dx = Math.max(minDx, Math.min(maxDx, dx));
      dy = Math.max(minDy, Math.min(maxDy, dy));

      if (snapKey && snapKey !== this.lastSnapKey) {
        this.lastSnapKey = snapKey;
        this.cb.onHaptic("alignment");
      } else if (!snapKey) {
        this.lastSnapKey = "";
      }

      for (const pid of pointIds) {
        const pt = getPointById(this.scene, pid);
        const orig = origins.get(pid);
        if (pt && orig) {
          pt.x = Math.round((orig.x + dx) * 10) / 10;
          pt.y = Math.round((orig.y + dy) * 10) / 10;
        }
      }
      this.cb.onSceneChanged(this.scene);
      this.cb.onRenderOverlay({
        grabHighlight: { segmentIds, badge: { x: pos.x, y: pos.y, text: snapBadge } },
        activeSnap
      });
      return;
    }

    // --- Hold-to-Grab: Compass circle radius resize with pass-through-point & tangent snap ---
    if (this.mode.type === "resizing_circle") {
      const { circleId } = this.mode;
      const circle = this.scene.circles.find((c) => c.id === circleId);
      const center = circle ? getPointById(this.scene, circle.centerId) : undefined;
      if (!circle || !center) {
        this.cancel();
        return;
      }
      if (!this.mode.snapshotCaptured) {
        this.pushUndoSnapshot();
        this.mode.snapshotCaptured = true;
      }

      let nextR = Math.max(12, dist(center, pos));
      let snapKey = "";
      let badgeText = `r = ${Math.round(nextR)}`;
      let activeSnap: SnapResult | undefined;

      // 1. Snap circumference onto any existing vertex
      const ptSnap = snapCursor(this.scene, pos, { excludePointId: center.id });
      if (ptSnap.kind === "point") {
        nextR = Math.max(12, dist(center, ptSnap));
        snapKey = `cirR:pt:${ptSnap.pointId}`;
        badgeText = `過點 ${ptSnap.label || ""}`.trim();
        activeSnap = ptSnap;
      } else {
        // 2. Snap circumference tangent to any existing segment
        for (const seg of this.scene.segments) {
          const p1 = getPointById(this.scene, seg.p1Id);
          const p2 = getPointById(this.scene, seg.p2Id);
          if (!p1 || !p2) continue;
          const dSeg = distToFiniteSegment(center, p1, p2);
          if (dSeg >= 12 && Math.abs(dSeg - nextR) <= 6) {
            nextR = dSeg;
            snapKey = `cirR:tan:${seg.id}`;
            badgeText = "相切";
            break;
          }
        }
      }

      if (snapKey && snapKey !== this.lastSnapKey) {
        this.lastSnapKey = snapKey;
        this.cb.onHaptic("alignment");
      } else if (!snapKey) {
        this.lastSnapKey = "";
      }

      circle.radius = Math.round(nextR * 10) / 10;
      this.cb.onSceneChanged(this.scene);
      this.cb.onRenderOverlay({
        grabHighlight: { circleId: circle.id, badge: { x: pos.x, y: pos.y, text: badgeText } },
        activeSnap
      });
      return;
    }

    // --- Hold-to-Grab: Pan entire geometric scene cleanly ---
    if (this.mode.type === "panning_scene") {
      const { startPos, origins } = this.mode;
      let dx = pos.x - startPos.x;
      let dy = pos.y - startPos.y;
      if (Math.hypot(dx, dy) < 1) return;

      if (!this.mode.snapshotCaptured) {
        this.pushUndoSnapshot();
        this.mode.snapshotCaptured = true;
      }

      const bounds = this.getClampBounds();
      let minDx = -Infinity;
      let maxDx = Infinity;
      let minDy = -Infinity;
      let maxDy = Infinity;
      for (const orig of origins.values()) {
        minDx = Math.max(minDx, bounds.minX - orig.x);
        maxDx = Math.min(maxDx, bounds.maxX - orig.x);
        minDy = Math.max(minDy, bounds.minY - orig.y);
        maxDy = Math.min(maxDy, bounds.maxY - orig.y);
      }
      dx = Math.max(minDx, Math.min(maxDx, dx));
      dy = Math.max(minDy, Math.min(maxDy, dy));

      for (const pt of this.scene.points) {
        const orig = origins.get(pt.id);
        if (orig) {
          pt.x = Math.round((orig.x + dx) * 10) / 10;
          pt.y = Math.round((orig.y + dy) * 10) / 10;
        }
      }
      this.cb.onSceneChanged(this.scene);
      this.cb.onRenderOverlay({
        grabHighlight: { badge: { x: pos.x, y: pos.y, text: "平移畫布" } }
      });
      return;
    }

    if (this.mode.type === "drawing_stroke") {
      if (this.grabStartPos && dist(this.grabStartPos, pos) > GRAB_CANCEL_DIST) {
        // Immediate drag cancels Hold-to-Grab -> preserves fast freehand drawing with zero conflict!
        this.clearGrabTimer();
      }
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
      const circum = snapCircumcircle(this.scene, recognized);
      const cx = circum ? circum.cx : recognized.cx;
      const cy = circum ? circum.cy : recognized.cy;
      const radius = circum ? circum.radius : recognized.radius;
      const cSnap = snapCursor(this.scene, { x: cx, y: cy });
      const circumLabel = circum ? `外接圓 (${circum.labels.join(",")})` : undefined;
      const shape: AdjustingShape = {
        kind: "circle",
        center: circum ? { x: cx, y: cy } : { x: cSnap.x, y: cSnap.y },
        centerSnap: circum
          ? { x: cx, y: cy, kind: "point", targetKey: `cc:${circum.pointIds.join(",")}`, label: circumLabel }
          : cSnap,
        radius: Math.max(12, Math.round(radius * 10) / 10),
        circumcircleLabel: circumLabel
      };
      this.mode = { type: "adjusting_shape", shape };
      this.cb.onHaptic("alignment");
      this.cb.onRenderOverlay({
        adjustingShape: shape,
        activeSnap: circum
          ? shape.centerSnap
          : cSnap.kind !== "none"
            ? cSnap
            : undefined
      });
    }
  }

  onPointerUp(pos: Vec2, button = 0): void {
    this.clearHoldTimer();
    this.clearGrabTimer();
    this.activePointerId = null;

    if (
      this.mode.type === "dragging_component" ||
      this.mode.type === "resizing_circle" ||
      this.mode.type === "panning_scene"
    ) {
      this.mode = { type: "idle" };
      this.lastSnapKey = "";
      this.cb.onRenderOverlay({});
      return;
    }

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
        const preSnap = this.captureSnapshot();
        const p1 = this.resolveOrCreatePoint(shape.startSnap);
        const p2 = this.resolveOrCreatePoint(shape.endSnap);
        if (p1.id !== p2.id) {
          this.pushUndoSnapshot(preSnap);
          this.addSegmentUnique(p1.id, p2.id, false);
          if (shape.endSnap.kind === "perpendicular" && shape.endSnap.perpSegmentId) {
            this.addRightAngleForPerpFoot(p1.id, p2.id, shape.endSnap.perpSegmentId);
          }
          this.cb.onSceneChanged(this.scene);
        } else {
          this.applySnapshot(preSnap);
        }
      } else if (shape.kind === "circle") {
        this.pushUndoSnapshot();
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
          this.pushUndoSnapshot();
          const snap = snapCursor(this.scene, recognized);
          this.resolveOrCreatePoint(snap);
          this.cb.onHaptic("generic");
          this.cb.onSceneChanged(this.scene);
          break;
        }
        case "segment": {
          const preSnap = this.captureSnapshot();
          const s1 = startSnap.kind !== "none" ? startSnap : snapCursor(this.scene, recognized.start);
          const p1 = this.resolveOrCreatePoint(s1);
          const s2 = snapCursor(this.scene, recognized.end, {
            anchor: p1,
            excludePointId: p1.id
          });
          const p2 = this.resolveOrCreatePoint(s2);
          if (p1.id !== p2.id) {
            this.pushUndoSnapshot(preSnap);
            this.addSegmentUnique(p1.id, p2.id, false);
            if (s2.kind === "perpendicular" && s2.perpSegmentId) {
              this.addRightAngleForPerpFoot(p1.id, p2.id, s2.perpSegmentId);
            }
            this.cb.onHaptic("alignment");
            this.cb.onSceneChanged(this.scene);
          } else {
            this.applySnapshot(preSnap);
          }
          break;
        }
        case "polygon": {
          this.pushUndoSnapshot();
          const resolvedPts: GeoPoint[] = [];
          for (const v of recognized.vertices) {
            const vSnap = snapCursor(this.scene, v);
            resolvedPts.push(this.resolveOrCreatePoint(vSnap));
          }
          for (let i = 0; i < resolvedPts.length; i++) {
            const a = resolvedPts[i];
            const b = resolvedPts[(i + 1) % resolvedPts.length];
            if (a.id !== b.id) {
              this.addSegmentUnique(a.id, b.id, false);
            }
          }
          this.cb.onHaptic("alignment");
          this.cb.onSceneChanged(this.scene);
          break;
        }
        case "circle": {
          this.pushUndoSnapshot();
          const circum = snapCircumcircle(this.scene, recognized);
          const cx = circum ? circum.cx : recognized.cx;
          const cy = circum ? circum.cy : recognized.cy;
          const radius = circum ? circum.radius : recognized.radius;
          const centerSnap = circum
            ? { x: cx, y: cy, kind: "none" as const, targetKey: "" }
            : snapCursor(this.scene, { x: cx, y: cy });
          const centerPt = this.resolveOrCreatePoint(centerSnap, true);
          this.scene.circles.push({
            id: genGeoId("cir"),
            centerId: centerPt.id,
            radius: Math.round(radius * 10) / 10,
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
            this.pushUndoSnapshot();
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
          const preSnap = this.captureSnapshot();
          if (eraseObjectsAlongPath(this.scene, recognized.path)) {
            this.pushUndoSnapshot(preSnap);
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
    const trimmed = newLabel.trim();
    if (pt.label === trimmed) return;
    this.pushUndoSnapshot();
    pt.label = trimmed;
    this.cb.onSceneChanged(this.scene);
  }

  private addRightAngleForPerpFoot(anchorId: string, footId: string, perpSegmentId: string): void {
    const baseSeg = this.scene.segments.find((s) => s.id === perpSegmentId);
    if (!baseSeg) return;
    const foot = getPointById(this.scene, footId);
    const q1 = getPointById(this.scene, baseSeg.p1Id);
    const q2 = getPointById(this.scene, baseSeg.p2Id);
    if (!foot || !q1 || !q2) return;
    // Choose the endpoint further from the foot as the second ray of the right-angle mark
    const ray2Id = dist(foot, q1) >= dist(foot, q2) ? q1.id : q2.id;
    if (ray2Id === footId || anchorId === footId || ray2Id === anchorId) return;
    const exists = this.scene.angles.some(
      (a) =>
        a.vertexId === footId &&
        ((a.p1Id === anchorId && a.p2Id === ray2Id) || (a.p1Id === ray2Id && a.p2Id === anchorId))
    );
    if (!exists) {
      this.scene.angles.push({
        id: genGeoId("ang"),
        vertexId: footId,
        p1Id: anchorId,
        p2Id: ray2Id,
        isRightAngle: true
      });
    }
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
