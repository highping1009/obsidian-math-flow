import * as path from "path";
import { describe, expect, it } from "vitest";
import {
  createEmptyScene,
  parseSceneFromSvg,
  resolveHiddenVaultRelativePath,
  serializeSceneToSvg
} from "../src/geometry/model";
import { recognizeStroke } from "../src/geometry/recognizer";
import { circleTangentPoints, circumcircleFromThreePoints, snapCircumcircle, snapCursor } from "../src/geometry/snapper";
import { TrackpadGeometryController } from "../src/geometry/trackpad-controller";
import { transformEdgeLabelText } from "../src/canvas/edge-label-hook";
import { synthesizeCanvasProof } from "../src/canvas/proof-synthesizer";
import {
  computeEvolvedNodeLayout,
  extractGeometryTargetFromCanvasNode
} from "../src/canvas/canvas-geometry";
import { HapticBridge } from "../src/native/haptic-bridge";

describe("In-Document SVG Geometry Engine", () => {
  it("losslessly round-trips GeometryScene through standard SVG <metadata>", () => {
    const scene = createEmptyScene(560, 280);
    scene.points.push(
      { id: "p1", x: 100, y: 100, label: "A" },
      { id: "p2", x: 260, y: 100, label: "B" },
      { id: "p3", x: 180, y: 180, label: "O_1" }
    );
    scene.segments.push({ id: "s1", p1Id: "p1", p2Id: "p2", dashed: true });
    scene.circles.push({ id: "c1", centerId: "p3", radius: 60, dashed: false });

    const svg = serializeSceneToSvg(scene);
    expect(svg).toContain("<svg");
    expect(svg).toContain('stroke-dasharray="5 4"');
    expect(svg).toContain("O<tspan");

    const parsed = parseSceneFromSvg(svg);
    expect(parsed).toEqual(scene);
  });

  it("snaps to points, midpoints, intersections, perpendicular feet, and horizontal/vertical axes", () => {
    const scene = createEmptyScene();
    scene.points.push(
      { id: "a", x: 100, y: 100, label: "A" },
      { id: "b", x: 300, y: 100, label: "B" },
      { id: "c", x: 200, y: 20, label: "C" },
      { id: "d", x: 200, y: 180, label: "D" }
    );
    scene.segments.push(
      { id: "ab", p1Id: "a", p2Id: "b", dashed: false },
      { id: "cd", p1Id: "c", p2Id: "d", dashed: false }
    );

    // 1. Existing point
    expect(snapCursor(scene, { x: 103, y: 98 }).kind).toBe("point");

    // 2. Intersection of AB and CD at (200, 100)
    const inter = snapCursor(scene, { x: 203, y: 102 });
    expect(inter.kind).toBe("intersection");
    expect(inter.x).toBeCloseTo(200, 1);
    expect(inter.y).toBeCloseTo(100, 1);

    // 3. Perpendicular foot from (150, 200) onto AB -> (150, 100)
    const perp = snapCursor(scene, { x: 152, y: 103 }, { anchor: { x: 150, y: 200 } });
    expect(perp.kind).toBe("perpendicular");
    expect(perp.x).toBeCloseTo(150, 1);
    expect(perp.y).toBeCloseTo(100, 1);

    // 4. Horizontal axis lock within ±4°
    const axis = snapCursor(scene, { x: 300, y: 203 }, { anchor: { x: 100, y: 200 } });
    expect(axis.kind).toBe("axis");
    expect(axis.y).toBe(200);
  });

  it("recognizes tap->point, straight->segment, loop->circle, right-angle arc, and scribble->erase", () => {
    const scene = createEmptyScene();

    // Point
    expect(recognizeStroke([{ x: 50, y: 50 }, { x: 52, y: 51 }], scene)?.kind).toBe("point");

    // Segment
    const linePts = Array.from({ length: 15 }, (_, i) => ({ x: 40 + i * 10, y: 80 + i * 2 }));
    expect(recognizeStroke(linePts, scene)?.kind).toBe("segment");

    // Circle
    const circlePts = Array.from({ length: 40 }, (_, i) => {
      const a = (i / 39) * Math.PI * 2;
      return { x: 200 + Math.cos(a) * 50, y: 140 + Math.sin(a) * 50 };
    });
    const recCircle = recognizeStroke(circlePts, scene);
    expect(recCircle?.kind).toBe("circle");
    if (recCircle?.kind === "circle") {
      expect(recCircle.cx).toBeCloseTo(200, 0);
      expect(recCircle.cy).toBeCloseTo(140, 0);
      expect(recCircle.radius).toBeCloseTo(50, 0);
    }

    // Scribble erase (back-and-forth sharp reversals)
    const scribble = [
      { x: 100, y: 100 }, { x: 140, y: 100 },
      { x: 100, y: 106 }, { x: 140, y: 106 },
      { x: 100, y: 112 }, { x: 140, y: 112 }
    ];
    expect(recognizeStroke(scribble, scene)?.kind).toBe("erase");

    // Right angle arc at vertex (100, 100) between horizontal and vertical segments
    scene.points.push(
      { id: "v", x: 100, y: 100, label: "A" },
      { id: "h", x: 200, y: 100, label: "B" },
      { id: "u", x: 100, y: 200, label: "C" }
    );
    scene.segments.push(
      { id: "s1", p1Id: "v", p2Id: "h", dashed: false },
      { id: "s2", p1Id: "v", p2Id: "u", dashed: false }
    );
    const arcPts = Array.from({ length: 12 }, (_, i) => {
      const a = (i / 11) * (Math.PI / 2);
      return { x: 100 + Math.cos(a) * 20, y: 100 + Math.sin(a) * 20 };
    });
    const recAngle = recognizeStroke(arcPts, scene);
    expect(recAngle?.kind).toBe("angle");
    if (recAngle?.kind === "angle") {
      expect(recAngle.isRightAngle).toBe(true);
    }
  });

  it("supports pure trackpad zero-pressure tap-glide-tap line drawing and haptic triggers", () => {
    const scene = createEmptyScene();
    const haptics: string[] = [];
    const ctrl = new TrackpadGeometryController(scene, {
      onSceneChanged: () => {},
      onRenderOverlay: () => {},
      onHaptic: (p) => haptics.push(p),
      onRequestRenamePoint: () => {}
    });

    // Tap blank -> create point A at (100, 100)
    ctrl.onPointerDown({ x: 100, y: 100 });
    ctrl.onPointerUp({ x: 100, y: 100 });
    expect(scene.points.length).toBe(1);
    expect(scene.points[0].label).toBe("A");

    // Tap blank -> create point B at (260, 100)
    ctrl.onPointerDown({ x: 260, y: 100 });
    ctrl.onPointerUp({ x: 260, y: 100 });
    expect(scene.points.length).toBe(2);

    // Short tap on existing point A -> enters zero-pressure rubber_band mode!
    ctrl.onPointerDown({ x: 100, y: 100 });
    ctrl.onPointerUp({ x: 100, y: 100 });
    expect(ctrl.getMode().type).toBe("rubber_band");

    // Glide effortlessly toward B (snaps and triggers alignment haptic)
    ctrl.onPointerMove({ x: 258, y: 101 });
    expect(haptics).toContain("alignment");

    // Second tap at B -> completes segment AB!
    ctrl.onPointerDown({ x: 258, y: 101 });
    expect(scene.segments.length).toBe(1);
    expect(ctrl.getMode().type).toBe("idle");
  });

  it("supports right-click drag eraser and two-finger-tap sticky glide eraser", () => {
    const scene = createEmptyScene();
    scene.points.push(
      { id: "p1", x: 50, y: 100, label: "A" },
      { id: "p2", x: 200, y: 100, label: "B" },
      { id: "p3", x: 50, y: 180, label: "C" },
      { id: "p4", x: 200, y: 180, label: "D" }
    );
    scene.segments.push(
      { id: "s1", p1Id: "p1", p2Id: "p2", dashed: false },
      { id: "s2", p1Id: "p3", p2Id: "p4", dashed: false }
    );

    const haptics: string[] = [];
    const ctrl = new TrackpadGeometryController(scene, {
      onSceneChanged: () => {},
      onRenderOverlay: () => {},
      onHaptic: (p) => haptics.push(p),
      onRequestRenamePoint: () => {}
    });

    // 1. Right-click drag across segment s1 -> erases s1 on contact, releases back to idle
    ctrl.onPointerDown({ x: 120, y: 80 }, 1, 2);
    ctrl.onPointerMove({ x: 120, y: 102 });
    expect(scene.segments.length).toBe(1);
    expect(haptics).toContain("generic");
    ctrl.onPointerUp({ x: 120, y: 115 }, 2);
    expect(ctrl.getMode().type).toBe("idle");

    // 2. Quick two-finger tap (right-click without moving) -> Sticky Glide Eraser!
    ctrl.onPointerDown({ x: 120, y: 140 }, 1, 2);
    ctrl.onPointerUp({ x: 120, y: 140 }, 2);
    expect(ctrl.getMode().type).toBe("erasing");

    // Glide with zero pressure across s2 -> erases s2 immediately
    ctrl.onPointerMove({ x: 120, y: 180 });
    expect(scene.segments.length).toBe(0);

    // Left-click exits sticky eraser
    ctrl.onPointerDown({ x: 10, y: 10 }, 1, 0);
    expect(ctrl.getMode().type).toBe("idle");
  });

  it("supports GoodNotes hold-to-shape with haptic pulse and live radius/endpoint adjustment", async () => {
    const scene = createEmptyScene();
    const haptics: string[] = [];
    let holdEnabled = true;

    const ctrl = new TrackpadGeometryController(scene, {
      onSceneChanged: () => {},
      onRenderOverlay: () => {},
      onHaptic: (p) => haptics.push(p),
      onRequestRenamePoint: () => {},
      isHoldToShapeEnabled: () => holdEnabled
    });

    // Draw a straight stroke from (60, 100) to (180, 102) and HOLD still > 380ms
    ctrl.onPointerDown({ x: 60, y: 100 }, 1, 0);
    for (let i = 1; i <= 10; i++) {
      ctrl.onPointerMove({ x: 60 + i * 12, y: 100 + i * 0.2 });
    }
    await new Promise((r) => setTimeout(r, 430));

    // Automatically snapped into adjusting_shape with alignment haptic!
    expect(ctrl.getMode().type).toBe("adjusting_shape");
    expect(haptics).toContain("alignment");

    // Continue moving while held to adjust endpoint to (240, 160), then release!
    ctrl.onPointerMove({ x: 240, y: 160 });
    ctrl.onPointerUp({ x: 240, y: 160 }, 0);
    expect(scene.segments.length).toBe(1);
    const endPt = scene.points[1];
    expect(endPt.x).toBeCloseTo(240, 0);
    expect(endPt.y).toBeCloseTo(160, 0);

    // Draw a circle and hold still -> snaps to circle, then drag outward to enlarge radius!
    const N = 36;
    for (let i = 0; i <= N; i++) {
      const a = (i / N) * Math.PI * 2;
      const pt = { x: 260 + Math.cos(a) * 40, y: 140 + Math.sin(a) * 40 };
      if (i === 0) ctrl.onPointerDown(pt, 1, 0);
      else ctrl.onPointerMove(pt);
    }
    await new Promise((r) => setTimeout(r, 430));
    expect(ctrl.getMode().type).toBe("adjusting_shape");
    // Drag outward to radius ~80
    ctrl.onPointerMove({ x: 340, y: 140 });
    ctrl.onPointerUp({ x: 340, y: 140 }, 0);
    expect(scene.circles.length).toBe(1);
    expect(scene.circles[0].radius).toBeCloseTo(80, 0);

    // When disabled via setting, holding still stays in drawing_stroke
    holdEnabled = false;
    ctrl.onPointerDown({ x: 20, y: 20 }, 1, 0);
    ctrl.onPointerMove({ x: 100, y: 20 });
    await new Promise((r) => setTimeout(r, 430));
    expect(ctrl.getMode().type).toBe("drawing_stroke");
    ctrl.cancel();
  });

  it("resolves hidden per-note .math-flow SVG paths cleanly beneath the owning note", () => {
    expect(
      resolveHiddenVaultRelativePath(
        ".math-flow/%E5%B9%BE%E4%BD%95%E9%A1%8C/math-fig-abc.svg",
        "數奧/幾何題.md"
      )
    ).toBe("數奧/.math-flow/幾何題/math-fig-abc.svg");

    expect(
      resolveHiddenVaultRelativePath(".math-flow/Note1/math-fig-1.svg", "Note1.md")
    ).toBe(".math-flow/Note1/math-fig-1.svg");
  });

  it("recognizes one-stroke closed triangles & quadrilaterals without misclassifying circles", () => {
    const scene = createEmptyScene();

    // Helper to sample straight edge points between consecutive vertices
    const tracePoly = (verts: Array<{ x: number; y: number }>) => {
      const pts: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < verts.length; i++) {
        const a = verts[i];
        const b = verts[(i + 1) % verts.length];
        for (let s = 0; s < 14; s++) {
          const t = s / 14;
          pts.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
        }
      }
      pts.push({ ...verts[0] });
      return pts;
    };

    // 1. One-stroke triangle
    const triStroke = tracePoly([
      { x: 100, y: 200 },
      { x: 260, y: 200 },
      { x: 180, y: 60 }
    ]);
    const recTri = recognizeStroke(triStroke, scene);
    expect(recTri?.kind).toBe("polygon");
    if (recTri?.kind === "polygon") {
      expect(recTri.vertices.length).toBe(3);
    }

    // 2. One-stroke quadrilateral (rectangle)
    const rectStroke = tracePoly([
      { x: 80, y: 60 },
      { x: 240, y: 60 },
      { x: 240, y: 180 },
      { x: 80, y: 180 }
    ]);
    const recRect = recognizeStroke(rectStroke, scene);
    expect(recRect?.kind).toBe("polygon");
    if (recRect?.kind === "polygon") {
      expect(recRect.vertices.length).toBe(4);
    }

    // 3. Smooth hand-drawn circle MUST still be classified as circle, not polygon!
    const circlePts = Array.from({ length: 48 }, (_, i) => {
      const a = (i / 47) * Math.PI * 2;
      return { x: 220 + Math.cos(a) * 65, y: 140 + Math.sin(a) * 65 };
    });
    expect(recognizeStroke(circlePts, scene)?.kind).toBe("circle");

    // 4. Commit triangle via controller -> creates 3 labeled vertices and 3 segments
    const ctrl = new TrackpadGeometryController(scene, {
      onSceneChanged: () => {},
      onRenderOverlay: () => {},
      onHaptic: () => {},
      onRequestRenamePoint: () => {}
    });
    ctrl.onPointerDown(triStroke[0], 1, 0);
    for (let i = 1; i < triStroke.length; i++) ctrl.onPointerMove(triStroke[i]);
    ctrl.onPointerUp(triStroke[triStroke.length - 1], 0);
    expect(scene.points.length).toBe(3);
    expect(scene.segments.length).toBe(3);
    expect(scene.points.map((p) => p.label)).toEqual(["A", "B", "C"]);
  });

  it("snaps rough freehand circle through 3 vertices to their exact circumcircle", () => {
    const scene = createEmptyScene();
    // Exact circle centered at (200, 140) with radius 60
    const pts = [
      { id: "a", x: 260, y: 140, label: "A" },
      { id: "b", x: 200, y: 80, label: "B" },
      { id: "c", x: 140, y: 140, label: "C" }
    ];
    scene.points.push(...pts);

    const exact = circumcircleFromThreePoints(pts[0], pts[1], pts[2]);
    expect(exact).not.toBeNull();
    expect(exact!.cx).toBeCloseTo(200, 1);
    expect(exact!.cy).toBeCloseTo(140, 1);
    expect(exact!.radius).toBeCloseTo(60, 1);

    // Slightly imprecise hand-drawn circle near A, B, C
    const snapped = snapCircumcircle(scene, { cx: 204, cy: 136, radius: 63 });
    expect(snapped).not.toBeNull();
    expect(snapped!.cx).toBeCloseTo(200, 1);
    expect(snapped!.cy).toBeCloseTo(140, 1);
    expect(snapped!.radius).toBeCloseTo(60, 1);

    // Commit via controller (start from blank space at 45° so pointerdown doesn't grab vertex A)
    const ctrl = new TrackpadGeometryController(scene, {
      onSceneChanged: () => {},
      onRenderOverlay: () => {},
      onHaptic: () => {},
      onRequestRenamePoint: () => {}
    });
    const roughLoop = Array.from({ length: 40 }, (_, i) => {
      const a = Math.PI / 4 + (i / 39) * Math.PI * 2;
      return { x: 203 + Math.cos(a) * 62, y: 137 + Math.sin(a) * 62 };
    });
    ctrl.onPointerDown(roughLoop[0], 1, 0);
    for (let i = 1; i < roughLoop.length; i++) ctrl.onPointerMove(roughLoop[i]);
    ctrl.onPointerUp(roughLoop[roughLoop.length - 1], 0);
    expect(scene.circles.length).toBe(1);
    expect(scene.circles[0].radius).toBeCloseTo(60, 1);
    const center = scene.points.find((p) => p.id === scene.circles[0].centerId);
    expect(center?.label).toBe("O");
    expect(center?.x).toBeCloseTo(200, 0);
    expect(center?.y).toBeCloseTo(140, 0);
  });

  it("auto-adds right-angle mark on perpendicular foot and snaps to circle tangents & extensions", () => {
    const scene = createEmptyScene();
    scene.points.push(
      { id: "a", x: 180, y: 50, label: "A" },
      { id: "b", x: 80, y: 180, label: "B" },
      { id: "c", x: 300, y: 180, label: "C" },
      { id: "o", x: 420, y: 140, label: "O" }
    );
    scene.segments.push({ id: "bc", p1Id: "b", p2Id: "c", dashed: false });
    scene.circles.push({ id: "c1", centerId: "o", radius: 50, dashed: false });

    // 1. Tangent snap from P=(320, 140) to circle (O=(420,140), r=50)
    const tangents = circleTangentPoints({ x: 320, y: 140 }, { x: 420, y: 140 }, 50);
    expect(tangents.length).toBe(2);
    // Verify orthogonality: (T - O) · (P - T) == 0
    for (const t of tangents) {
      const dot = (t.x - 420) * (320 - t.x) + (t.y - 140) * (140 - t.y);
      expect(dot).toBeCloseTo(0, 3);
    }
    const tanSnap = snapCursor(scene, { x: tangents[0].x + 2, y: tangents[0].y - 2 }, { anchor: { x: 320, y: 140 } });
    expect(tanSnap.kind).toBe("tangent");

    // 2. Extension snap continuing past C=(300,180) from BC
    const extSnap = snapCursor(scene, { x: 360, y: 183 }, { anchor: { x: 300, y: 180 }, excludePointId: "c" });
    expect(extSnap.kind).toBe("extension");
    expect(extSnap.y).toBeCloseTo(180, 1);

    // 3. Draw altitude from A onto BC via rubber-band -> auto-adds right-angle mark!
    const ctrl = new TrackpadGeometryController(scene, {
      onSceneChanged: () => {},
      onRenderOverlay: () => {},
      onHaptic: () => {},
      onRequestRenamePoint: () => {}
    });
    // Tap A to start rubber-band
    ctrl.onPointerDown({ x: 180, y: 50 });
    ctrl.onPointerUp({ x: 180, y: 50 });
    expect(ctrl.getMode().type).toBe("rubber_band");
    // Tap near perpendicular foot (180, 180) on BC
    ctrl.onPointerDown({ x: 182, y: 178 });
    expect(scene.segments.length).toBe(2);
    expect(scene.angles.length).toBe(1);
    expect(scene.angles[0].isRightAngle).toBe(true);
  });

  it("supports scoped Undo / Redo across creation, drag, erase, and resize", () => {
    const scene = createEmptyScene(560, 280);
    const ctrl = new TrackpadGeometryController(scene, {
      onSceneChanged: () => {},
      onRenderOverlay: () => {},
      onHaptic: () => {},
      onRequestRenamePoint: () => {}
    });

    expect(ctrl.canUndo()).toBe(false);
    // Create point A at (100, 100) and point B at (260, 100)
    ctrl.onPointerDown({ x: 100, y: 100 });
    ctrl.onPointerUp({ x: 100, y: 100 });
    ctrl.onPointerDown({ x: 260, y: 100 });
    ctrl.onPointerUp({ x: 260, y: 100 });
    expect(scene.points.length).toBe(2);
    expect(ctrl.canUndo()).toBe(true);

    // Drag point A in multiple move frames -> must collapse into ONE undo step
    ctrl.onPointerDown({ x: 100, y: 100 });
    ctrl.onPointerMove({ x: 130, y: 110 });
    ctrl.onPointerMove({ x: 160, y: 120 });
    ctrl.onPointerUp({ x: 160, y: 120 });
    expect(scene.points[0].x).toBeCloseTo(160, 0);

    // Resize scene
    ctrl.resizeScene(720, 400);
    expect(scene.width).toBe(720);
    expect(scene.height).toBe(400);

    // Undo resize
    expect(ctrl.undo()).toBe(true);
    expect(scene.width).toBe(560);
    expect(scene.points[0].x).toBeCloseTo(160, 0);

    // Undo entire drag in one step
    expect(ctrl.undo()).toBe(true);
    expect(scene.points[0].x).toBeCloseTo(100, 0);

    // Undo point B creation
    expect(ctrl.undo()).toBe(true);
    expect(scene.points.length).toBe(1);

    // Redo point B creation & drag
    expect(ctrl.redo()).toBe(true);
    expect(scene.points.length).toBe(2);
    expect(ctrl.redo()).toBe(true);
    expect(scene.points[0].x).toBeCloseTo(160, 0);
  });
});

describe("Native Canvas Enhancements", () => {
  it("transforms edge label shorthand into clean Unicode math symbols", () => {
    expect(transformEdgeLabelText("=>")).toBe("⇒");
    expect(transformEdgeLabelText("<=>")).toBe("⇔");
    expect(transformEdgeLabelText("矛盾")).toBe("⊥ 矛盾");
    expect(transformEdgeLabelText("AB 垂直")).toBe("AB ⊥");
  });

  it("synthesizes Canvas proof graph into topologically ordered Markdown", () => {
    const md = synthesizeCanvasProof(
      [
        { id: "n3", type: "text", x: 100, y: 400, text: "結論：$\\triangle ABC \\cong \\triangle DEF$" },
        { id: "n1", type: "file", x: 100, y: 50, file: "math-fig-1.svg" },
        { id: "n2", type: "text", x: 100, y: 200, text: "引理：$\\angle A = \\angle D$" }
      ],
      [
        { fromNode: "n1", toNode: "n2", label: "由圖" },
        { fromNode: "n2", toNode: "n3", label: "⇒" }
      ]
    );
    expect(md).toBe(
      "![[math-fig-1.svg]]\n\n由圖\n\n引理：$\\angle A = \\angle D$\n\n⇒\n\n結論：$\\triangle ABC \\cong \\triangle DEF$"
    );
  });

  it("extracts geometry targets from Canvas File/Text nodes and computes evolved card placement", () => {
    expect(
      extractGeometryTargetFromCanvasNode({
        id: "f1",
        type: "file",
        x: 0,
        y: 0,
        file: "assets/math-fig-abc.svg"
      })
    ).toBe("assets/math-fig-abc.svg");

    expect(
      extractGeometryTargetFromCanvasNode({
        id: "t1",
        type: "text",
        x: 0,
        y: 0,
        text: "題目圖：\n![](.math-flow/Proof/math-fig-xyz.svg)"
      })
    ).toBe(".math-flow/Proof/math-fig-xyz.svg");

    expect(
      extractGeometryTargetFromCanvasNode({
        id: "t2",
        type: "text",
        x: 0,
        y: 0,
        text: "純文字卡片沒有圖"
      })
    ).toBeNull();

    expect(
      computeEvolvedNodeLayout({ id: "f1", type: "file", x: 100, y: 200, width: 560, height: 320 })
    ).toEqual({ x: 780, y: 200, width: 560, height: 320 });
  });
});

describe("macOS Native Haptic Helper", () => {
  it("spawns compiled Swift helper and triggers alignment pulse cleanly on macOS", () => {
    const projectRoot = path.resolve(__dirname, "..");
    const bridge = new HapticBridge(projectRoot, () => true);
    if (process.platform === "darwin") {
      expect(bridge.getStatus()).toBe("ready");
      expect(bridge.pulse("alignment")).toBe(true);
    }
    bridge.dispose();
  });
});
