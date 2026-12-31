import * as path from "path";
import { describe, expect, it } from "vitest";
import {
  createEmptyScene,
  parseSceneFromSvg,
  serializeSceneToSvg
} from "../src/geometry/model";
import { recognizeStroke } from "../src/geometry/recognizer";
import { snapCursor } from "../src/geometry/snapper";
import { TrackpadGeometryController } from "../src/geometry/trackpad-controller";
import { transformEdgeLabelText } from "../src/canvas/edge-label-hook";
import { synthesizeCanvasProof } from "../src/canvas/proof-synthesizer";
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
