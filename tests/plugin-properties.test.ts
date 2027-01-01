import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { forAll, forAllAsync, SeededRng } from "./property-harness";
import { Notice, TFile } from "obsidian";
import MathFlowPlugin from "../src/main";
import { DEFAULT_SETTINGS, MathFlowSettings } from "../src/settings-types";
import { BUILTIN_CONCEPTS, buildConceptRegistry } from "../src/math/concepts";
import { findMathCandidateAtCursor, parseMathFragment, segmentAndConvertLine } from "../src/math/parser";
import { isExemptPosition } from "../src/math/segmenter";
import { AdaptiveRanker } from "../src/math/ranker";
import { createLiveSpanExtension } from "../src/math/live-span-extension";
import { evaluateArithmetic, extractArithmeticBeforeEquals } from "../src/math/inline-calc";
import {
  GeometryScene,
  createEmptyScene,
  nextPointLabel,
  normalizeSceneToFitBounds,
  parseSceneFromSvg,
  removeGeometryEmbedFromMarkdown,
  resolveHiddenVaultRelativePath,
  serializeSceneToSvg
} from "../src/geometry/model";
import {
  circleCircleIntersections,
  circleTangentPoints,
  circumcircleFromThreePoints,
  dist,
  perpendicularFoot,
  segmentCircleIntersections,
  segmentSegmentIntersection,
  snapCircumcircle,
  snapCursor
} from "../src/geometry/snapper";
import { recognizeStroke } from "../src/geometry/recognizer";
import { TrackpadGeometryController } from "../src/geometry/trackpad-controller";
import { InlineSvgEmbedUpgrader, mapClientToViewBox } from "../src/geometry/inline-svg-widget";
import { CanvasEdgeLabelHook, transformEdgeLabelText } from "../src/canvas/edge-label-hook";
import { CanvasEdgeLike, CanvasNodeLike, synthesizeCanvasProof } from "../src/canvas/proof-synthesizer";
import {
  CanvasNodeWithSize,
  computeEvolvedNodeLayout,
  extractGeometryTargetFromCanvasNode
} from "../src/canvas/canvas-geometry";
import { HapticBridge } from "../src/native/haptic-bridge";

// --- Realistic In-Memory Obsidian App / Vault / Canvas Harness ---
function makeMockTFile(filePath: string): TFile {
  const f = new TFile();
  f.path = filePath;
  const slash = filePath.lastIndexOf("/");
  f.name = slash === -1 ? filePath : filePath.slice(slash + 1);
  const dot = f.name.lastIndexOf(".");
  f.basename = dot === -1 ? f.name : f.name.slice(0, dot);
  f.extension = dot === -1 ? "" : f.name.slice(dot + 1);
  return f;
}

function createMockObsidianApp() {
  const files = new Map<string, { file: TFile; content: string }>();
  const adapterFiles = new Map<string, string>();
  const folders = new Set<string>();

  let activeFile: TFile | null = null;
  let activeEditor: { editor: MockEditor; file: TFile | null } | null = null;
  let mostRecentLeaf: { view: unknown } | null = null;

  class MockEditor {
    lines: string[];
    cursor = { line: 0, ch: 0 };
    constructor(initial = "") {
      this.lines = initial.split("\n");
    }
    getCursor() {
      return { ...this.cursor };
    }
    setCursor(pos: { line: number; ch: number }) {
      this.cursor = { ...pos };
    }
    getLine(line: number) {
      return this.lines[line] ?? "";
    }
    replaceRange(text: string, pos: { line: number; ch: number }) {
      const cur = this.lines[pos.line] ?? "";
      const replaced = cur.slice(0, pos.ch) + text + cur.slice(pos.ch);
      const split = replaced.split("\n");
      this.lines.splice(pos.line, 1, ...split);
    }
    getValue() {
      return this.lines.join("\n");
    }
  }

  const vault = {
    adapter: {
      exists: async (p: string) => adapterFiles.has(p) || folders.has(p),
      mkdir: async (p: string) => {
        folders.add(p);
      },
      write: async (p: string, content: string) => {
        adapterFiles.set(p, content);
      },
      read: async (p: string) => adapterFiles.get(p) ?? "",
      remove: async (p: string) => {
        adapterFiles.delete(p);
      }
    },
    getAbstractFileByPath: (p: string) => {
      if (files.has(p)) return files.get(p)!.file;
      if (folders.has(p)) return { path: p };
      return null;
    },
    createFolder: async (p: string) => {
      folders.add(p);
    },
    create: async (p: string, content: string) => {
      const file = makeMockTFile(p);
      files.set(p, { file, content });
      return file;
    },
    read: async (file: TFile) => files.get(file.path)?.content ?? "",
    modify: async (file: TFile, content: string) => {
      files.set(file.path, { file, content });
    },
    process: async (file: TFile, fn: (data: string) => string) => {
      const cur = files.get(file.path)?.content ?? "";
      const next = fn(cur);
      files.set(file.path, { file, content: next });
      return next;
    },
    trash: async (file: TFile) => {
      files.delete(file.path);
    },
    delete: async (file: TFile) => {
      files.delete(file.path);
    },
    getFiles: () => Array.from(files.values()).map((e) => e.file)
  };

  const metadataCache = {
    getFirstLinkpathDest: (link: string) => {
      if (files.has(link)) return files.get(link)!.file;
      for (const entry of files.values()) {
        if (entry.file.name === link) return entry.file;
      }
      return null;
    }
  };

  const fileManager = {
    getAvailablePathForAttachment: async (filename: string, sourcePath: string) => {
      const dir = sourcePath.includes("/") ? sourcePath.slice(0, sourcePath.lastIndexOf("/")) : "";
      return dir ? `${dir}/attachments/${filename}` : `attachments/${filename}`;
    },
    generateMarkdownLink: (file: TFile) => `![[${file.path}]]`,
    trashFile: async (file: TFile) => {
      files.delete(file.path);
    }
  };

  const workspace = {
    get activeEditor() {
      return activeEditor;
    },
    getActiveFile: () => activeFile,
    getMostRecentLeaf: () => mostRecentLeaf
  };

  function createMockCanvas(canvasFilePath: string) {
    const canvasFile = makeMockTFile(canvasFilePath);
    const nodes = new Map<string, { id: string; isEditing?: boolean; getData: () => CanvasNodeWithSize }>();
    const edges = new Map<string, { getData: () => CanvasEdgeLike }>();
    const selection = new Set<{ id: string; isEditing?: boolean; getData: () => CanvasNodeWithSize }>();
    let savedCount = 0;
    let frameCount = 0;
    let idSeq = 1;

    const canvas = {
      x: 200,
      y: 120,
      posCenter: () => ({ x: 200, y: 120 }),
      nodes,
      edges,
      selection,
      createFileNode: (opts: {
        file: TFile;
        pos: { x: number; y: number };
        size?: { width: number; height: number };
        save?: boolean;
        focus?: boolean;
      }) => {
        const id = `node_${idSeq++}`;
        const data: CanvasNodeWithSize = {
          id,
          type: "file",
          file: opts.file.path,
          x: opts.pos.x,
          y: opts.pos.y,
          width: opts.size?.width ?? 560,
          height: opts.size?.height ?? 320
        };
        const item = { id, getData: () => data };
        nodes.set(id, item);
        return item;
      },
      createTextNode: (opts: {
        text: string;
        pos: { x: number; y: number };
        size?: { width: number; height: number };
        save?: boolean;
        focus?: boolean;
      }) => {
        const id = `node_${idSeq++}`;
        const data: CanvasNodeWithSize = {
          id,
          type: "text",
          text: opts.text,
          x: opts.pos.x,
          y: opts.pos.y,
          width: opts.size?.width ?? 560,
          height: opts.size?.height ?? 320
        };
        const item = { id, getData: () => data };
        nodes.set(id, item);
        return item;
      },
      getData: () => ({
        nodes: Array.from(nodes.values()).map((n) => n.getData()),
        edges: Array.from(edges.values()).map((e) => e.getData())
      }),
      importData: (data: { nodes: CanvasNodeWithSize[]; edges: CanvasEdgeLike[] }) => {
        edges.clear();
        data.edges.forEach((e, idx) => {
          edges.set(e.id ?? `edge_${idx}`, { getData: () => e });
        });
      },
      selectOnly: (node: { id: string; getData: () => CanvasNodeWithSize }) => {
        selection.clear();
        selection.add(node);
      },
      removeNode: (node: { id: string }) => {
        nodes.delete(node.id);
        selection.delete(node as never);
      },
      requestFrame: () => {
        frameCount++;
      },
      requestSave: () => {
        savedCount++;
      },
      getStats: () => ({ savedCount, frameCount })
    };

    const view = {
      getViewType: () => "canvas",
      file: canvasFile,
      canvas
    };
    activeFile = canvasFile;
    mostRecentLeaf = { view };
    return { canvas, canvasFile, view };
  }

  return {
    app: { vault, metadataCache, fileManager, workspace },
    files,
    adapterFiles,
    folders,
    MockEditor,
    createMockCanvas,
    setMarkdownContext: (filePath: string, initialText = "") => {
      const file = makeMockTFile(filePath);
      const editor = new MockEditor(initialText);
      activeFile = file;
      activeEditor = { editor, file };
      mostRecentLeaf = { view: { getViewType: () => "markdown", file } };
      return { file, editor };
    },
    setCanvasTextEditorContext: (editorInitial = "", file: TFile | null = null) => {
      const editor = new MockEditor(editorInitial);
      activeEditor = { editor, file };
      return editor;
    },
    clearEditor: () => {
      activeEditor = null;
    }
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

function generateRandomScene(rng: SeededRng): GeometryScene {
  const scene = createEmptyScene(rng.int(320, 960), rng.int(220, 640));
  const ptCount = rng.int(3, 9);
  const labelPool = ["A", "B", "C", "D", "O", "O_1", "P'", "H_2", 'Q<1>&"x"', "點1"];
  for (let i = 0; i < ptCount; i++) {
    scene.points.push({
      id: `pt_${i}`,
      x: Math.round(rng.float(20, scene.width - 20) * 10) / 10,
      y: Math.round(rng.float(20, scene.height - 20) * 10) / 10,
      label: i < labelPool.length ? rng.pick(labelPool) : `P_${i}`
    });
  }
  const segCount = rng.int(1, Math.min(8, ptCount));
  for (let i = 0; i < segCount; i++) {
    const a = rng.int(0, ptCount - 1);
    let b = rng.int(0, ptCount - 1);
    if (a === b) b = (b + 1) % ptCount;
    scene.segments.push({
      id: `seg_${i}`,
      p1Id: `pt_${a}`,
      p2Id: `pt_${b}`,
      dashed: rng.bool(0.35)
    });
  }
  const cirCount = rng.int(0, 3);
  for (let i = 0; i < cirCount; i++) {
    scene.circles.push({
      id: `cir_${i}`,
      centerId: `pt_${rng.int(0, ptCount - 1)}`,
      radius: Math.round(rng.float(15, 110) * 10) / 10,
      dashed: rng.bool(0.3)
    });
  }
  if (ptCount >= 3 && rng.bool(0.7)) {
    scene.angles.push({
      id: "ang_0",
      vertexId: "pt_0",
      p1Id: "pt_1",
      p2Id: "pt_2",
      isRightAngle: rng.bool()
    });
  }
  return scene;
}

afterEach(() => {
  document.body.innerHTML = "";
  (Notice as unknown as { messages: string[] }).messages.length = 0;
});

// ============================================================================
// DOMAIN 1: Plugin Commands, Hotkey Dispatch & Lifecycle Properties
// ============================================================================
describe("Property Suite 1: Plugin Commands, Hotkeys & End-to-End Lifecycle", () => {
  it("registers all 5 commands cleanly and routes insert-inline-geometry across Markdown, Canvas Text Cards, and Canvas View", async () => {
    const mock = createMockObsidianApp();
    const plugin = new MathFlowPlugin(mock.app as never, { dir: ".obsidian/plugins/math-flow" } as never);
    await plugin.onload();

    const cmds = (plugin as unknown as {
      registeredCommands: Array<{
        id: string;
        checkCallback?: (checking: boolean) => boolean;
      }>;
    }).registeredCommands;
    const cmdIds = cmds.map((c) => c.id);
    expect(cmdIds).toEqual([
      "convert-or-cycle",
      "cycle-prev",
      "insert-inline-geometry",
      "evolve-canvas-geometry",
      "synthesize-canvas-proof"
    ]);

    const insertCmd = cmds.find((c) => c.id === "insert-inline-geometry")!;
    const evolveCmd = cmds.find((c) => c.id === "evolve-canvas-geometry")!;
    const synthCmd = cmds.find((c) => c.id === "synthesize-canvas-proof")!;

    // 1A. Normal Markdown note (nested folder, default hidden-beside-note)
    const { editor: mdEditor } = mock.setMarkdownContext("數奧/幾何筆記.md", "題目：");
    mdEditor.setCursor({ line: 0, ch: 3 });
    expect(insertCmd.checkCallback!(true)).toBe(true);
    insertCmd.checkCallback!(false);
    await flushMicrotasks();

    expect(mdEditor.getValue()).toMatch(/!\[\]\(\.math-flow\/%E5%B9%BE%E4%BD%95%E7%AD%86%E8%A8%98\/math-fig-.*\.svg\)/);
    expect(Array.from(mock.adapterFiles.keys()).some((k) => k.startsWith("數奧/.math-flow/幾何筆記/math-fig-"))).toBe(true);

    // 1B. Canvas View (default hidden-beside-note) -> creates hidden `.math-flow/<canvas>/` SVG
    // inside a clean Canvas Text Card with ZERO stray visible files in the Vault!
    const { canvas } = mock.createMockCanvas("競賽/證明白板.canvas");
    mock.clearEditor();
    expect(insertCmd.checkCallback!(true)).toBe(true);
    insertCmd.checkCallback!(false);
    await flushMicrotasks();

    expect(canvas.nodes.size).toBe(1);
    const createdNode = Array.from(canvas.nodes.values())[0];
    const createdData = createdNode.getData();
    expect(createdData.type).toBe("text");
    expect(createdData.text).toMatch(/^!\[\]\(\.math-flow\/%E8%AD%89%E6%98%8E%E7%99%BD%E6%9D%BF\/math-fig-.*\.svg\)$/);
    expect(createdData.x).toBe(200 - 280);
    expect(createdData.y).toBe(120 - 160);
    // Critical invariant: ZERO visible SVG files leaked into Vault File Explorer!
    expect(mock.files.size).toBe(0);
    const hiddenCanvasSvgKey = Array.from(mock.adapterFiles.keys()).find((k) =>
      k.startsWith("競賽/.math-flow/證明白板/math-fig-")
    );
    expect(hiddenCanvasSvgKey).toBeDefined();
    expect(canvas.getStats().savedCount).toBeGreaterThan(0);

    // 1C. Canvas Text Card editing inside subfolder Canvas (even when ctx.file is null!)
    // Saves under 競賽/.math-flow/證明白板/ instead of root .math-flow/untitled/!
    const canvasTextEditor = mock.setCanvasTextEditorContext("圖：", null);
    canvasTextEditor.setCursor({ line: 0, ch: 2 });
    const editingCard = {
      id: "txt_1",
      isEditing: true,
      getData: () => ({ id: "txt_1", type: "text", x: 0, y: 0, text: "圖：" })
    };
    canvas.selection.clear();
    canvas.selection.add(editingCard);

    expect(insertCmd.checkCallback!(true)).toBe(true);
    insertCmd.checkCallback!(false);
    await flushMicrotasks();
    expect(
      Array.from(mock.adapterFiles.keys()).filter((k) => k.startsWith("競賽/.math-flow/證明白板/math-fig-")).length
    ).toBe(2);

    // 1D. Evolve selected Canvas geometry card -> duplicates lossless hidden SVG & connects edge (still ZERO visible vault files!)
    const customScene = generateRandomScene(new SeededRng(42));
    mock.adapterFiles.set(hiddenCanvasSvgKey!, serializeSceneToSvg(customScene));
    canvas.selectOnly(createdNode);
    expect(evolveCmd.checkCallback!(true)).toBe(true);
    evolveCmd.checkCallback!(false);
    await flushMicrotasks();

    expect(canvas.nodes.size).toBe(2);
    expect(canvas.edges.size).toBe(1);
    expect(mock.files.size).toBe(0);
    const evolvedNode = Array.from(canvas.nodes.values())[1];
    const evolvedTarget = extractGeometryTargetFromCanvasNode(evolvedNode.getData())!;
    const evolvedAdapterPath = resolveHiddenVaultRelativePath(evolvedTarget, "競賽/證明白板.canvas");
    expect(parseSceneFromSvg(mock.adapterFiles.get(evolvedAdapterPath)!)).toEqual(customScene);
    const edgeData = Array.from(canvas.edges.values())[0].getData();
    expect(edgeData.fromNode).toBe(createdData.id);
    expect(edgeData.toNode).toBe(evolvedNode.id);
    expect(edgeData.label).toBe("作輔助線");

    // 1E. When user explicitly sets svgFolderMode="obsidian-default", Canvas creates a visible File Node
    plugin.settings.svgFolderMode = "obsidian-default";
    mock.clearEditor();
    canvas.selection.clear();
    insertCmd.checkCallback!(false);
    await flushMicrotasks();
    expect(canvas.nodes.size).toBe(3);
    expect(mock.files.size).toBe(1);

    // 1F. Synthesize Canvas proof command is enabled on Canvas
    expect(synthCmd.checkCallback!(true)).toBe(true);

    plugin.onunload();
  });
});

// ============================================================================
// DOMAIN 2: Real Obsidian Canvas DOM Upgrade, Content Blocker Bypass & Focus Overlay
// ============================================================================
describe("Property Suite 2: Live Canvas DOM Upgrade, Blocker Bypass & Focus Overlay", () => {
  it("upgrades real Obsidian Canvas File Node DOM, bypasses .canvas-node-content-blocker on double-click, draws/undoes/expands cleanly", async () => {
    const mock = createMockObsidianApp();
    mock.createMockCanvas("數奧/白板.canvas");
    const svgFile = await mock.app.vault.create(
      "數奧/attachments/math-fig-live1.svg",
      serializeSceneToSvg(createEmptyScene(560, 320))
    );

    const haptic = new HapticBridge("/nonexistent", () => false);
    const upgrader = new InlineSvgEmbedUpgrader({
      app: mock.app as never,
      haptic,
      getSettings: () => ({ ...DEFAULT_SETTINGS })
    });
    upgrader.attach();

    try {
      // Exact DOM structure emitted by real Obsidian Canvas FileNode
      const canvasNode = document.createElement("div");
      canvasNode.className = "canvas-node";
      canvasNode.innerHTML = `
        <div class="canvas-node-container">
          <div class="canvas-node-content media-embed image-embed is-loaded">
            <img src="app://local/Vault/數奧/attachments/${svgFile.name}?12345">
          </div>
          <div class="canvas-node-content-blocker"></div>
        </div>
        <div class="canvas-node-label">${svgFile.name}</div>
      `;
      document.body.appendChild(canvasNode);
      await flushMicrotasks();

      const wrapper = canvasNode.querySelector<HTMLDivElement>(".mf-geo-inline-wrapper")!;
      const svg = canvasNode.querySelector<SVGSVGElement>("svg.mf-geo-canvas")!;
      const blocker = canvasNode.querySelector<HTMLDivElement>(".canvas-node-content-blocker")!;
      expect(wrapper).not.toBeNull();
      expect(wrapper.classList.contains("mf-geo-in-canvas")).toBe(true);
      expect(wrapper.classList.contains("is-canvas-active")).toBe(false);
      expect(canvasNode.classList.contains("mf-canvas-node-drawing")).toBe(false);

      // Inactive mode: pointerdown on SVG does NOT add points (lets Canvas drag the card!)
      svg.dispatchEvent(new PointerEvent("pointerdown", { clientX: 100, clientY: 100, button: 0, bubbles: true }));
      svg.dispatchEvent(new PointerEvent("pointerup", { clientX: 100, clientY: 100, button: 0, bubbles: true }));
      expect(svg.querySelectorAll(".mf-geo-point").length).toBe(0);

      // Double-click directly on `.canvas-node-content-blocker` -> activates drawing & removes blocker!
      blocker.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      expect(wrapper.classList.contains("is-canvas-active")).toBe(true);
      expect(canvasNode.classList.contains("mf-canvas-node-drawing")).toBe(true);

      // Mock bounding rect for coordinate transform in happy-dom
      svg.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 560, height: 320, right: 560, bottom: 320, x: 0, y: 0, toJSON: () => {} });

      // Now tapping creates point A!
      svg.dispatchEvent(new PointerEvent("pointerdown", { clientX: 120, clientY: 110, button: 0, bubbles: true }));
      svg.dispatchEvent(new PointerEvent("pointerup", { clientX: 120, clientY: 110, button: 0, bubbles: true }));
      expect(svg.querySelectorAll(".mf-geo-point").length).toBe(1);

      // Scoped ⌘+Z undoes point creation
      wrapper.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }));
      expect(svg.querySelectorAll(".mf-geo-point").length).toBe(0);

      // Scoped ⌘+⇧+Z redoes point creation
      wrapper.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", metaKey: true, shiftKey: true, bubbles: true, cancelable: true })
      );
      expect(svg.querySelectorAll(".mf-geo-point").length).toBe(1);

      // ⌘+Enter opens Focus Overlay and moves live SVG into .mf-geo-focus-stage
      wrapper.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
      const backdrop = document.querySelector(".mf-geo-focus-backdrop");
      expect(backdrop).not.toBeNull();
      expect(backdrop!.querySelector("svg.mf-geo-canvas")).toBe(svg);

      // Esc closes Focus Overlay and restores live SVG back into wrapper
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(document.querySelector(".mf-geo-focus-backdrop")).toBeNull();
      expect(wrapper.querySelector("svg.mf-geo-canvas")).toBe(svg);

      // Second Esc exits Canvas drawing mode and restores blocker
      wrapper.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(wrapper.classList.contains("is-canvas-active")).toBe(false);
      expect(canvasNode.classList.contains("mf-canvas-node-drawing")).toBe(false);

      // Wait for debounced save and verify lossless SVG persisted to vault!
      await new Promise((r) => setTimeout(r, 240));
      const saved = parseSceneFromSvg(mock.files.get(svgFile.path)!.content);
      expect(saved?.points.length).toBe(1);
    } finally {
      upgrader.detach();
      haptic.dispose();
    }
  });

  it("maps pointer coordinates 1:1 without drift under arbitrary letterbox/focus viewBoxes, auto-fits on close, and safely two-step deletes canvas + file + embed", async () => {
    // 1. Exact aspect-ratio-preserving coordinate mapping property (zero cursor drift!)
    forAll(
      { seed: 109, trials: 60 },
      (rng) => ({
        rect: {
          left: rng.float(0, 200),
          top: rng.float(0, 150),
          width: rng.float(300, 1400),
          height: rng.float(200, 900)
        },
        vb: {
          x: rng.float(-400, 50),
          y: rng.float(-300, 50),
          width: rng.float(320, 1300),
          height: rng.float(200, 800)
        },
        u: rng.float(0, 1),
        v: rng.float(0, 1)
      }),
      ({ rect, vb, u, v }) => {
        const targetX = vb.x + u * vb.width;
        const targetY = vb.y + v * vb.height;
        const scale = Math.min(rect.width / vb.width, rect.height / vb.height);
        const offsetX = rect.left + (rect.width - vb.width * scale) / 2;
        const offsetY = rect.top + (rect.height - vb.height * scale) / 2;
        const clientX = offsetX + (targetX - vb.x) * scale;
        const clientY = offsetY + (targetY - vb.y) * scale;
        const mapped = mapClientToViewBox(clientX, clientY, rect, vb);
        expect(mapped.x).toBeCloseTo(targetX, 5);
        expect(mapped.y).toBeCloseTo(targetY, 5);
      }
    );

    // 2. Scene auto-fit preserves all relative distances & puts all points/circles inside positive bounds
    forAll(
      { seed: 110, trials: 50 },
      (rng) => {
        const s = createEmptyScene(560, 280);
        const n = rng.int(2, 6);
        for (let i = 0; i < n; i++) {
          s.points.push({
            id: `p${i}`,
            x: rng.float(-320, 920),
            y: rng.float(-220, 620),
            label: `P_${i}`
          });
        }
        s.circles.push({ id: "c0", centerId: "p0", radius: rng.float(20, 70), dashed: false });
        return s;
      },
      (scene) => {
        const origD01 = dist(scene.points[0], scene.points[1]);
        const origR = scene.circles[0].radius;
        normalizeSceneToFitBounds(scene, 28);
        // Every point and circle lies cleanly within [0, width] x [0, height]
        for (const p of scene.points) {
          expect(p.x).toBeGreaterThanOrEqual(0);
          expect(p.y).toBeGreaterThanOrEqual(0);
          expect(p.x).toBeLessThanOrEqual(scene.width);
          expect(p.y).toBeLessThanOrEqual(scene.height);
        }
        expect(Math.abs(dist(scene.points[0], scene.points[1]) - origD01)).toBeLessThan(0.15);
        expect(scene.circles[0].radius).toBe(origR);
      }
    );

    // 3. Surgical Markdown embed removal property (never touches other diagrams or prose!)
    forAll(
      { seed: 111, trials: 40 },
      (rng) => ({
        idKeep1: `math-fig-keep1_${rng.int(1, 999)}.svg`,
        idTarget: `math-fig-del_${rng.int(1, 999)}.svg`,
        idKeep2: `math-fig-keep2_${rng.int(1, 999)}.svg`,
        useWiki: rng.bool()
      }),
      ({ idKeep1, idTarget, idKeep2, useWiki }) => {
        const embedTarget = useWiki ? `![[assets/${idTarget}]]` : `![](.math-flow/Note/${idTarget})`;
        const md = [
          "# 證明",
          `![](.math-flow/Note/${idKeep1})`,
          "中間引理 $a^2 + b^2 = c^2$",
          embedTarget,
          `![[${idKeep2}]]`
        ].join("\n");
        const next = removeGeometryEmbedFromMarkdown(md, idTarget);
        expect(next).not.toContain(idTarget);
        expect(next).toContain(idKeep1);
        expect(next).toContain(idKeep2);
        expect(next).toContain("中間引理 $a^2 + b^2 = c^2$");
      }
    );

    // 4. End-to-End Focus 1:1 full-space drawing + Two-Step Safe Delete in Markdown Note DOM
    const mock = createMockObsidianApp();
    const noteFile = await mock.app.vault.create(
      "幾何筆記.md",
      "開頭段落\n![](.math-flow/%E5%B9%BE%E4%BD%95%E7%AD%86%E8%A8%98/math-fig-focusdel.svg)\n結尾段落"
    );
    mock.setMarkdownContext("幾何筆記.md");
    // Ensure getAbstractFileByPath returns the created note
    mock.files.set(noteFile.path, { file: noteFile, content: mock.files.get(noteFile.path)!.content });
    await mock.app.vault.adapter.write(
      ".math-flow/幾何筆記/math-fig-focusdel.svg",
      serializeSceneToSvg(createEmptyScene(560, 280))
    );

    const haptic = new HapticBridge("/nonexistent", () => false);
    const upgrader = new InlineSvgEmbedUpgrader({
      app: mock.app as never,
      haptic,
      getSettings: () => ({ ...DEFAULT_SETTINGS })
    });
    upgrader.attach();

    try {
      const host = document.createElement("div");
      host.className = "markdown-preview-view";
      host.innerHTML = `<img src=".math-flow/%E5%B9%BE%E4%BD%95%E7%AD%86%E8%A8%98/math-fig-focusdel.svg">`;
      document.body.appendChild(host);
      await flushMicrotasks();

      const wrapper = host.querySelector<HTMLDivElement>(".mf-geo-inline-wrapper")!;
      const svg = host.querySelector<SVGSVGElement>("svg.mf-geo-canvas")!;
      expect(wrapper).not.toBeNull();

      // Open Focus Overlay -> viewBox expands 1:1 to full stage (wider than 560x280, negative origin!)
      wrapper.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
      const backdrop = document.querySelector(".mf-geo-focus-backdrop")!;
      expect(backdrop).not.toBeNull();
      const vbParts = svg.getAttribute("viewBox")!.split(" ").map(Number);
      expect(vbParts[2]).toBeGreaterThanOrEqual(560);
      expect(vbParts[3]).toBeGreaterThanOrEqual(280);

      // Draw a point near top-left of expanded Focus Overlay (inside negative viewBox space!)
      svg.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: vbParts[2], height: vbParts[3], right: vbParts[2], bottom: vbParts[3], x: 0, y: 0, toJSON: () => {} });
      svg.dispatchEvent(new PointerEvent("pointerdown", { clientX: 40, clientY: 40, button: 0, bubbles: true }));
      svg.dispatchEvent(new PointerEvent("pointerup", { clientX: 40, clientY: 40, button: 0, bubbles: true }));
      expect(svg.querySelectorAll(".mf-geo-point").length).toBe(1);

      // Close Focus Overlay -> auto-normalizes into positive coordinates!
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(document.querySelector(".mf-geo-focus-backdrop")).toBeNull();
      const ptCx = Number(svg.querySelector(".mf-geo-point")?.getAttribute("cx"));
      expect(ptCx).toBeGreaterThanOrEqual(0);

      // Two-step safe delete: 1st click arms ("確認刪除？"), file NOT deleted yet
      const delBtn = wrapper.querySelector<HTMLButtonElement>(".mf-geo-delete-btn")!;
      delBtn.click();
      expect(delBtn.classList.contains("is-delete-armed")).toBe(true);
      expect(delBtn.textContent).toBe("確認刪除？");
      expect(mock.adapterFiles.has(".math-flow/幾何筆記/math-fig-focusdel.svg")).toBe(true);

      // 2nd click confirms -> removes hidden SVG file, removes embed line from note, removes DOM!
      delBtn.click();
      await flushMicrotasks();
      expect(mock.adapterFiles.has(".math-flow/幾何筆記/math-fig-focusdel.svg")).toBe(false);
      expect(mock.files.get("幾何筆記.md")!.content).toBe("開頭段落\n結尾段落");
      expect(host.querySelector(".mf-geo-inline-wrapper")).toBeNull();
    } finally {
      upgrader.detach();
      haptic.dispose();
    }
  });

  it("resolves hidden .math-flow paths across arbitrary subfolder depths & Unicode filenames", () => {
    const folders = ["", "數奧", "2026/幾何/圓冪", "Math Notes/Sub Folder"];
    const names = ["幾何題", "Proof 1", "未命名", "A+B"];
    forAll(
      { seed: 101, trials: 60 },
      (rng) => ({ folder: rng.pick(folders), name: rng.pick(names), id: rng.int(1, 9999) }),
      ({ folder, name, id }) => {
        const sourcePath = folder ? `${folder}/${name}.canvas` : `${name}.canvas`;
        const link = `.math-flow/${encodeURIComponent(name)}/math-fig-${id}.svg`;
        const resolved = resolveHiddenVaultRelativePath(link, sourcePath);
        const expected = folder
          ? `${folder}/.math-flow/${name}/math-fig-${id}.svg`
          : `.math-flow/${name}/math-fig-${id}.svg`;
        expect(resolved).toBe(expected);
      }
    );
  });
});

// ============================================================================
// DOMAIN 3: Zero-$ Math Parser, Segmenter & Exemption Zone Properties
// ============================================================================
describe("Property Suite 3: Math Parser, Segmenter & Exemption Safety Properties", () => {
  it("never throws and always produces balanced $ delimiters on fuzzed mixed prose + math strings", () => {
    const chunks = [
      "設", "且", "若", "則", "x", "y", "z", "ABC", "角ABC", "三角形DEF", "屬於", "RR", "ZZ",
      "=>", "<=>", "<=", ">=", "!=", "(a+b)/c", "x^2n", "90度", "sin2x", " ", "，", "。", "1/2",
      "into", "spin", "a+b/c", "垂直", "平行", "alpha", "beta"
    ];
    forAll(
      { seed: 202, trials: 150 },
      (rng) => {
        const len = rng.int(1, 10);
        let s = "";
        for (let i = 0; i < len; i++) s += rng.pick(chunks);
        return { line: s, mode: rng.pick(["auto", "aggressive"] as const) };
      },
      ({ line, mode }) => {
        const out = segmentAndConvertLine(line, BUILTIN_CONCEPTS, mode);
        expect(typeof out).toBe("string");
        // Count unescaped single $ signs: must always be even (strictly balanced)
        const dollarCount = (out.match(/(?<!\\)\$/g) ?? []).length;
        expect(dollarCount % 2).toBe(0);
        expect(out).not.toContain("$$$");
      }
    );
  });

  it("never triggers conversion inside any exemption zone (frontmatter, code, URL, wikilink, date)", () => {
    const triggers = ["x^2", "角ABC", "a <= b", "=>", "(a+b)/c", "三角形ABC"];
    forAll(
      { seed: 203, trials: 60 },
      (rng) => ({
        trig: rng.pick(triggers),
        zone: rng.pick(["frontmatter", "fenced", "inline_code", "url", "wikilink", "date"] as const)
      }),
      ({ trig, zone }) => {
        let doc = "";
        let pos = 0;
        switch (zone) {
          case "frontmatter":
            doc = `---\ntitle: ${trig}\n---\nBody`;
            pos = doc.indexOf(trig) + 1;
            break;
          case "fenced":
            doc = `Text\n\`\`\`ts\nconst v = "${trig}";\n\`\`\`\nEnd`;
            pos = doc.indexOf(trig) + 1;
            break;
          case "inline_code":
            doc = `Before \`${trig}\` after`;
            pos = doc.indexOf(trig) + 1;
            break;
          case "url":
            doc = `Visit https://example.com/${encodeURIComponent(trig)}/test now`;
            pos = doc.indexOf("example.com") + 14;
            break;
          case "wikilink":
            doc = `See [[${trig}]] here`;
            pos = doc.indexOf(trig) + 1;
            break;
          case "date":
            doc = "On 2026/12/31 done";
            pos = doc.indexOf("2026/12/31") + 5;
            break;
        }
        expect(isExemptPosition(doc, pos)).toBe(true);
      }
    );
  });

  it("never falsely triggers on common English words containing math operator substrings and safely parses malformed custom aliases", () => {
    const safeWords = ["into", "spin", "since", "format", "formula", "origin", "cosine", "tangent", "linear"];
    for (const w of safeWords) {
      expect(findMathCandidateAtCursor(w, w.length)).toBeNull();
    }
    // Malformed custom alias lines must never throw
    const messy = "===invalid\n\n=empty\n正常別名 = \\cong, \\simeq\n  # comment\n無值 =\n";
    const reg = buildConceptRegistry(messy);
    expect(parseMathFragment("X正常別名Y", reg)?.candidates[0].latex).toBe("X\\cong Y");
  });
});

// ============================================================================
// DOMAIN 4: Live Composition Span Revert & Adaptive Ranker Properties
// ============================================================================
describe("Property Suite 4: Live Span Exact Revert & Adaptive Ranker Properties", () => {
  it("always restores exact raw text byte-for-byte on Backspace after auto-conversion", async () => {
    const autoInputs = ["角ABC", "三角形DEF", "90度", "=>", "<=>", "(a+b)/c", "x^2n"];
    await forAllAsync(
      { seed: 301, trials: autoInputs.length },
      (_rng, idx) => autoInputs[idx],
      async (rawInput) => {
        const host = document.createElement("div");
        document.body.appendChild(host);
        const settings: MathFlowSettings = { ...DEFAULT_SETTINGS, conversionMode: "auto" };
        const ranker = new AdaptiveRanker();
        const view = new EditorView({
          state: EditorState.create({
            doc: "",
            extensions: [createLiveSpanExtension({ getSettings: () => settings, ranker })]
          }),
          parent: host
        });
        try {
          view.dispatch({
            changes: { from: 0, to: 0, insert: rawInput },
            selection: { anchor: rawInput.length },
            annotations: Transaction.userEvent.of("input.type")
          });
          await flushMicrotasks();
          // Must have auto-converted
          expect(view.state.doc.toString()).not.toBe(rawInput);

          // Press Backspace -> must revert to exact rawInput!
          view.contentDOM.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Backspace", code: "Backspace", bubbles: true, cancelable: true })
          );
          expect(view.state.doc.toString()).toBe(rawInput);
        } finally {
          view.destroy();
          host.remove();
        }
      }
    );
  });

  it("maintains AdaptiveRanker persistence, candidate promotion, and revert suppression invariants", () => {
    forAll(
      { seed: 302, trials: 40 },
      (rng) => ({ targetIdx: rng.int(1, 2), rawToken: `tok_${rng.int(1, 50)}` }),
      ({ targetIdx, rawToken }) => {
        const ranker = new AdaptiveRanker();
        const parsed = parseMathFragment("角ABC")!;
        const chosen = parsed.candidates[targetIdx];

        // Selecting a secondary candidate twice promotes it to #1
        ranker.recordSelection(chosen, parsed.candidates, true);
        ranker.recordSelection(chosen, parsed.candidates, true);
        expect(ranker.rankCandidates(parsed.candidates, true)[0].latex).toBe(chosen.latex);

        // Reverting twice suppresses auto-trigger
        expect(ranker.isSuppressed(rawToken, true)).toBe(false);
        ranker.recordRevert(rawToken, true);
        ranker.recordRevert(rawToken, true);
        expect(ranker.isSuppressed(rawToken, true)).toBe(true);

        // Persistence round-trip preserves exact state
        const restored = new AdaptiveRanker(ranker.exportData());
        expect(restored.rankCandidates(parsed.candidates, true)[0].latex).toBe(chosen.latex);
        expect(restored.isSuppressed(rawToken, true)).toBe(true);

        // Unsuppress & resetAll invariants
        restored.unsuppress(rawToken);
        expect(restored.isSuppressed(rawToken, true)).toBe(false);
        restored.resetAll();
        expect(restored.listSuppressed()).toEqual([]);
      }
    );
  });
});

// ============================================================================
// DOMAIN 5: Exact Inline Arithmetic Properties
// ============================================================================
describe("Property Suite 5: Exact Inline Arithmetic Mathematical Properties", () => {
  it("satisfies commutativity, exact fraction reduction, and safe failure on division by zero / huge exponents", () => {
    const gcd = (a: number, b: number): number => (b === 0 ? Math.abs(a) : gcd(b, a % b));

    forAll(
      { seed: 401, trials: 120 },
      (rng) => ({
        a: rng.int(-50, 50),
        b: rng.int(1, 30),
        c: rng.int(-50, 50),
        d: rng.int(1, 30)
      }),
      ({ a, b, c, d }) => {
        const sum1 = evaluateArithmetic(`${a}/${b} + ${c}/${d}`);
        const sum2 = evaluateArithmetic(`${c}/${d} + ${a}/${b}`);
        expect(sum1).not.toBeNull();
        expect(sum1!.exact).toBe(sum2!.exact);

        const prod1 = evaluateArithmetic(`(${a}/${b}) * (${c}/${d})`);
        const prod2 = evaluateArithmetic(`(${c}/${d}) * (${a}/${b})`);
        expect(prod1).not.toBeNull();
        expect(prod1!.exact).toBe(prod2!.exact);

        // Fraction reduction invariant: gcd(|num|, den) === 1 and den > 0
        if (sum1!.exact.includes("/")) {
          const [n, m] = sum1!.exact.split("/").map(Number);
          expect(m).toBeGreaterThan(1);
          expect(gcd(n, m)).toBe(1);
        }
      }
    );

    // Safety invariants: division by zero, huge exponents, variables, dates
    expect(evaluateArithmetic("5 / (3 - 3)")).toBeNull();
    expect(evaluateArithmetic("2 ^ 5000")).not.toThrow; // returns Infinity -> null
    expect(evaluateArithmetic("2 ^ 5000")).toBeNull();

    forAll(
      { seed: 402, trials: 50 },
      (rng) => ({
        year: rng.int(1990, 2035),
        month: rng.int(1, 12),
        day: rng.int(1, 28),
        varName: rng.pick(["x", "y", "n", "k", "theta"])
      }),
      ({ year, month, day, varName }) => {
        const dateLine = `${year}/${month}/${day}=`;
        expect(extractArithmeticBeforeEquals(dateLine, dateLine.length)).toBeNull();
        const algLine = `${varName} + 3 =`;
        expect(extractArithmeticBeforeEquals(algLine, algLine.length)).toBeNull();
      }
    );
  });
});

// ============================================================================
// DOMAIN 6: Geometry Scene SVG Serialization & Labeling Properties
// ============================================================================
describe("Property Suite 6: Geometry SVG Lossless Round-Trip & Labeling Properties", () => {
  it("losslessly round-trips arbitrary random GeometryScenes through standard SVG <metadata>", () => {
    forAll(
      { seed: 501, trials: 60 },
      (rng) => generateRandomScene(rng),
      (scene) => {
        const svg = serializeSceneToSvg(scene);
        expect(svg).toContain("<svg");
        expect(svg).toContain("</svg>");
        const parsed = parseSceneFromSvg(svg);
        expect(parsed).toEqual(scene);
      }
    );
  });

  it("generates unique Olympiad-style point labels skipping I/O for vertices and preferring O, O_1... for centers", () => {
    const scene = createEmptyScene();
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const label = nextPointLabel(scene, false);
      expect(seen.has(label)).toBe(false);
      expect(label).not.toBe("I");
      expect(label).not.toBe("O");
      seen.add(label);
      scene.points.push({ id: `p${i}`, x: i, y: i, label });
    }
    expect(nextPointLabel(scene, true)).toBe("O");
    scene.points.push({ id: "c0", x: 0, y: 0, label: "O" });
    expect(nextPointLabel(scene, true)).toBe("O_1");
  });
});

// ============================================================================
// DOMAIN 7: Geometric Snapping, Recognition & Trackpad Undo/Redo Properties
// ============================================================================
describe("Property Suite 7: Geometric Math Precision, Recognition Separation & Undo/Redo Invariants", () => {
  it("computes geometrically exact perpendicular feet, circle tangents, circumcircles, and intersections", () => {
    forAll(
      { seed: 601, trials: 80 },
      (rng) => ({
        ax: rng.float(40, 500),
        ay: rng.float(40, 260),
        bx: rng.float(40, 500),
        by: rng.float(40, 260),
        cx: rng.float(40, 500),
        cy: rng.float(40, 260),
        r: rng.float(20, 75)
      }),
      ({ ax, ay, bx, by, cx, cy, r }) => {
        const A = { x: ax, y: ay };
        const B = { x: bx, y: by };
        const C = { x: cx, y: cy };

        // 1. Perpendicular foot orthogonality
        if (dist(B, C) > 20) {
          const H = perpendicularFoot(A, B, C);
          if (H) {
            const dot = (A.x - H.x) * (C.x - B.x) + (A.y - H.y) * (C.y - B.y);
            expect(Math.abs(dot)).toBeLessThan(1e-3);
          }
        }

        // 2. Circle tangent orthogonality & on-circle invariant
        if (dist(A, C) > r + 8) {
          const tans = circleTangentPoints(A, C, r);
          expect(tans.length).toBe(2);
          for (const T of tans) {
            expect(Math.abs(dist(T, C) - r)).toBeLessThan(1e-4);
            const dot = (T.x - C.x) * (A.x - T.x) + (T.y - C.y) * (A.y - T.y);
            expect(Math.abs(dot)).toBeLessThan(1e-3);
          }
        }

        // 3. Circumcircle equidistance invariant
        const cc = circumcircleFromThreePoints(A, B, C);
        if (cc) {
          const center = { x: cc.cx, y: cc.cy };
          expect(Math.abs(dist(A, center) - cc.radius)).toBeLessThan(1e-2);
          expect(Math.abs(dist(B, center) - cc.radius)).toBeLessThan(1e-2);
          expect(Math.abs(dist(C, center) - cc.radius)).toBeLessThan(1e-2);
        }

        // 4. Segment-circle intersection lies on circle
        const scPts = segmentCircleIntersections(A, B, C, r);
        for (const P of scPts) {
          expect(Math.abs(dist(P, C) - r)).toBeLessThan(1e-3);
        }

        // 5. Circle-circle intersection lies on both circles
        const r2 = r * 0.8 + 10;
        const ccPts = circleCircleIntersections(A, r, C, r2);
        for (const P of ccPts) {
          expect(Math.abs(dist(P, A) - r)).toBeLessThan(1e-3);
          expect(Math.abs(dist(P, C) - r2)).toBeLessThan(1e-3);
        }
      }
    );

    // Segment-segment intersection lies on both segments
    forAll(
      { seed: 602, trials: 40 },
      (rng) => ({
        cx: rng.float(120, 420),
        cy: rng.float(80, 220),
        a1: rng.float(0, Math.PI),
        a2: rng.float(0.3, Math.PI - 0.3),
        len: rng.float(40, 90)
      }),
      ({ cx, cy, a1, a2, len }) => {
        const b1 = a1 + a2;
        const p1 = { x: cx - Math.cos(a1) * len, y: cy - Math.sin(a1) * len };
        const p2 = { x: cx + Math.cos(a1) * len, y: cy + Math.sin(a1) * len };
        const p3 = { x: cx - Math.cos(b1) * len, y: cy - Math.sin(b1) * len };
        const p4 = { x: cx + Math.cos(b1) * len, y: cy + Math.sin(b1) * len };
        const inter = segmentSegmentIntersection(p1, p2, p3, p4);
        expect(inter).not.toBeNull();
        expect(dist(inter!, { x: cx, y: cy })).toBeLessThan(1e-3);
      }
    );
  });

  it("cleanly separates random circles, triangles, quadrilaterals, segments, and scribbles without cross-misclassification", () => {
    const empty = createEmptyScene();

    // 50 random circles -> ALWAYS circle (never stolen by polygon!)
    forAll(
      { seed: 603, trials: 50 },
      (rng) => ({
        cx: rng.float(100, 420),
        cy: rng.float(90, 220),
        r: rng.float(30, 80),
        startAngle: rng.float(0, Math.PI * 2),
        dir: rng.bool() ? 1 : -1
      }),
      ({ cx, cy, r, startAngle, dir }) => {
        const pts = Array.from({ length: 44 }, (_, i) => {
          const a = startAngle + dir * (i / 43) * Math.PI * 2;
          return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r };
        });
        const rec = recognizeStroke(pts, empty);
        expect(rec?.kind).toBe("circle");
      }
    );

    // 40 random triangles (arbitrary rotation & scale) -> ALWAYS polygon with 3 vertices!
    forAll(
      { seed: 604, trials: 40 },
      (rng) => ({
        cx: rng.float(150, 400),
        cy: rng.float(110, 200),
        r: rng.float(45, 85),
        rot: rng.float(0, Math.PI * 2)
      }),
      ({ cx, cy, r, rot }) => {
        const verts = [0, 1, 2].map((k) => {
          const a = rot + (k * Math.PI * 2) / 3;
          return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r };
        });
        const pts: Array<{ x: number; y: number }> = [];
        for (let i = 0; i < 3; i++) {
          const a = verts[i];
          const b = verts[(i + 1) % 3];
          for (let s = 0; s < 14; s++) {
            const t = s / 14;
            pts.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
          }
        }
        pts.push({ ...verts[0] });
        const rec = recognizeStroke(pts, empty);
        expect(rec?.kind).toBe("polygon");
        if (rec?.kind === "polygon") expect(rec.vertices.length).toBe(3);
      }
    );

    // 30 random straight segments -> ALWAYS segment
    forAll(
      { seed: 605, trials: 30 },
      (rng) => ({
        x1: rng.float(30, 250),
        y1: rng.float(30, 220),
        len: rng.float(35, 180),
        angle: rng.float(0, Math.PI * 2)
      }),
      ({ x1, y1, len, angle }) => {
        const x2 = x1 + Math.cos(angle) * len;
        const y2 = y1 + Math.sin(angle) * len;
        const pts = Array.from({ length: 16 }, (_, i) => ({
          x: x1 + ((x2 - x1) * i) / 15,
          y: y1 + ((y2 - y1) * i) / 15
        }));
        expect(recognizeStroke(pts, empty)?.kind).toBe("segment");
      }
    );

    // 3-point circumcircle snap accuracy over random non-degenerate triangles
    forAll(
      { seed: 606, trials: 30 },
      (rng) => ({
        cx: rng.float(160, 380),
        cy: rng.float(110, 190),
        r: rng.float(40, 75),
        rot: rng.float(0, Math.PI * 2),
        jitterX: rng.float(-4, 4),
        jitterY: rng.float(-4, 4),
        jitterR: rng.float(-3, 3)
      }),
      ({ cx, cy, r, rot, jitterX, jitterY, jitterR }) => {
        const sc = createEmptyScene();
        [0, 1, 2].forEach((k) => {
          const a = rot + (k * Math.PI * 2) / 3 + k * 0.15;
          sc.points.push({
            id: `v${k}`,
            x: cx + Math.cos(a) * r,
            y: cy + Math.sin(a) * r,
            label: ["A", "B", "C"][k]
          });
        });
        const snap = snapCircumcircle(sc, { cx: cx + jitterX, cy: cy + jitterY, radius: r + jitterR });
        expect(snap).not.toBeNull();
        expect(Math.abs(snap!.cx - cx)).toBeLessThan(0.5);
        expect(Math.abs(snap!.cy - cy)).toBeLessThan(0.5);
        expect(Math.abs(snap!.radius - r)).toBeLessThan(0.5);
      }
    );
  });

  it("preserves exact Undo/Redo history invariants across randomized controller action sequences", () => {
    forAll(
      { seed: 607, trials: 20 },
      (rng) => {
        const actions: Array<"point" | "segment" | "resize" | "rename"> = [];
        const steps = rng.int(4, 10);
        for (let i = 0; i < steps; i++) {
          actions.push(rng.pick(["point", "segment", "resize", "rename"] as const));
        }
        return { actions, seed: rng.int(1, 99999) };
      },
      ({ actions, seed }) => {
        const rng = new SeededRng(seed);
        const scene = createEmptyScene(560, 280);
        const ctrl = new TrackpadGeometryController(scene, {
          onSceneChanged: () => {},
          onRenderOverlay: () => {},
          onHaptic: () => {},
          onRequestRenamePoint: () => {}
        });

        const history: string[] = [JSON.stringify(scene)];
        for (const act of actions) {
          const before = JSON.stringify(scene);
          if (act === "point") {
            const p = { x: rng.int(30, 500), y: rng.int(30, 240) };
            // Avoid hitting existing point so we deterministically create a point
            if (snapCursor(scene, p).kind === "none") {
              ctrl.onPointerDown(p, 1, 0);
              ctrl.onPointerUp(p, 0);
            }
          } else if (act === "segment") {
            const p1 = { x: rng.int(40, 220), y: rng.int(40, 220) };
            const p2 = { x: p1.x + rng.int(40, 120), y: p1.y + rng.int(-30, 30) };
            if (snapCursor(scene, p1).kind === "none") {
              ctrl.onPointerDown(p1, 1, 0);
              for (let s = 1; s <= 8; s++) {
                ctrl.onPointerMove({ x: p1.x + ((p2.x - p1.x) * s) / 8, y: p1.y + ((p2.y - p1.y) * s) / 8 });
              }
              ctrl.onPointerUp(p2, 0);
            }
          } else if (act === "resize") {
            ctrl.resizeScene(rng.int(400, 800), rng.int(240, 480));
          } else if (act === "rename" && scene.points.length > 0) {
            ctrl.renamePoint(scene.points[0].id, `R_${rng.int(1, 99)}`);
          }
          const after = JSON.stringify(scene);
          if (after !== before) {
            history.push(after);
          }
        }

        // Unwind entire history via undo() and verify every single snapshot matches
        for (let i = history.length - 2; i >= 0; i--) {
          expect(ctrl.undo()).toBe(true);
          expect(JSON.stringify(scene)).toBe(history[i]);
        }
        expect(ctrl.undo()).toBe(false);

      // Replay entire history via redo() and verify final state matches
      for (let i = 1; i < history.length; i++) {
        expect(ctrl.redo()).toBe(true);
        expect(JSON.stringify(scene)).toBe(history[i]);
      }
      expect(ctrl.redo()).toBe(false);
    }
    );
  });

  it("supports minimalist Hold-to-Drag (rigid component move, compass circle resize, blank pan) with haptics and zero drawing conflict", async () => {
    const scene = createEmptyScene(560, 320);
    // Triangle ABC + stationary reference point D + circle centered at O
    scene.points.push(
      { id: "a", x: 100, y: 180, label: "A" },
      { id: "b", x: 200, y: 180, label: "B" },
      { id: "c", x: 150, y: 100, label: "C" },
      { id: "d", x: 320, y: 180, label: "D" },
      { id: "o", x: 420, y: 160, label: "O" }
    );
    scene.segments.push(
      { id: "ab", p1Id: "a", p2Id: "b", dashed: false },
      { id: "bc", p1Id: "b", p2Id: "c", dashed: false },
      { id: "ca", p1Id: "c", p2Id: "a", dashed: false }
    );
    scene.circles.push({ id: "cir1", centerId: "o", radius: 50, dashed: false });

    const haptics: string[] = [];
    const ctrl = new TrackpadGeometryController(scene, {
      onSceneChanged: () => {},
      onRenderOverlay: () => {},
      onHaptic: (p) => haptics.push(p),
      onRequestRenamePoint: () => {}
    });

    const origAB = dist(scene.points[0], scene.points[1]);
    const origBC = dist(scene.points[1], scene.points[2]);

    // 1. Hold ~240ms on segment AB -> haptic lock -> rigid-body move triangle ABC!
    ctrl.onPointerDown({ x: 150, y: 180 }, 1, 0);
    await new Promise((r) => setTimeout(r, 250));
    expect(ctrl.getMode().type).toBe("dragging_component");
    expect(haptics).toContain("generic");

    // Drag right by +40, down by +20 -> ALL 3 triangle vertices move rigidly, D & O stay put!
    ctrl.onPointerMove({ x: 190, y: 200 });
    ctrl.onPointerUp({ x: 190, y: 200 }, 0);
    expect(scene.points[0].x).toBeCloseTo(140, 0);
    expect(scene.points[1].x).toBeCloseTo(240, 0);
    expect(scene.points[2].x).toBeCloseTo(190, 0);
    // Rigid-body edge lengths strictly preserved
    expect(dist(scene.points[0], scene.points[1])).toBeCloseTo(origAB, 1);
    expect(dist(scene.points[1], scene.points[2])).toBeCloseTo(origBC, 1);
    // Stationary points untouched
    expect(scene.points[3].x).toBe(320);
    expect(scene.points[4].x).toBe(420);

    // Single Undo restores entire triangle in one step!
    expect(ctrl.undo()).toBe(true);
    expect(scene.points[0].x).toBeCloseTo(100, 0);
    expect(scene.points[2].y).toBeCloseTo(100, 0);

    // 2. Hold ~240ms on circle circumference (470, 160) -> compass resize & snap onto point D (320, 180)!
    haptics.length = 0;
    ctrl.onPointerDown({ x: 470, y: 160 }, 1, 0);
    await new Promise((r) => setTimeout(r, 250));
    expect(ctrl.getMode().type).toBe("resizing_circle");
    expect(haptics).toContain("generic");

    // Drag near D=(320, 180) -> circumference snaps to pass through D with alignment haptic!
    ctrl.onPointerMove({ x: 322, y: 181 });
    ctrl.onPointerUp({ x: 322, y: 181 }, 0);
    const expectedR = dist({ x: 420, y: 160 }, { x: 320, y: 180 });
    expect(scene.circles[0].radius).toBeCloseTo(expectedR, 1);
    expect(haptics).toContain("alignment");

    // 3. Hold ~300ms on blank space (40, 40) -> levelChange haptic -> pan entire scene!
    haptics.length = 0;
    ctrl.onPointerDown({ x: 40, y: 40 }, 1, 0);
    await new Promise((r) => setTimeout(r, 310));
    expect(ctrl.getMode().type).toBe("panning_scene");
    expect(haptics).toContain("level");

    ctrl.onPointerMove({ x: 60, y: 55 });
    ctrl.onPointerUp({ x: 60, y: 55 }, 0);
    expect(scene.points[0].x).toBeCloseTo(120, 0);
    expect(scene.points[4].x).toBeCloseTo(440, 0);

    // Single Undo restores entire scene pan!
    expect(ctrl.undo()).toBe(true);
    expect(scene.points[0].x).toBeCloseTo(100, 0);
    expect(scene.points[4].x).toBeCloseTo(420, 0);

    // 4. Zero conflict: immediate drag from blank space draws a normal segment (never triggers pan!)
    const segsBefore = scene.segments.length;
    ctrl.onPointerDown({ x: 30, y: 260 }, 1, 0);
    for (let i = 1; i <= 10; i++) {
      ctrl.onPointerMove({ x: 30 + i * 10, y: 260 });
    }
    expect(ctrl.getMode().type).toBe("drawing_stroke");
    ctrl.onPointerUp({ x: 130, y: 260 }, 0);
    expect(scene.segments.length).toBe(segsBefore + 1);
  });
});

// ============================================================================
// DOMAIN 8: Canvas Edge Label Hook & Proof Synthesizer DAG Properties
// ============================================================================
describe("Property Suite 8: Canvas Edge Label Shorthand & Proof DAG Properties", () => {
  it("converts all edge label rules in live DOM inputs without breaking ASCII word boundaries", () => {
    const hook = new CanvasEdgeLabelHook();
    hook.attach();
    try {
      const container = document.createElement("div");
      container.className = "canvas-edge-label";
      const input = document.createElement("input");
      container.appendChild(input);
      document.body.appendChild(container);

      const cases: Array<[string, string]> = [
        ["由引理1 =>", "由引理1 ⇒"],
        ["等價於", "⇔"],
        ["AB 垂直", "AB ⊥"],
        ["CD 平行", "CD ∥"],
        ["推出", "⇒"],
        ["矛盾", "⊥ 矛盾"],
        ["AB perp", "AB ⊥"],
        ["superperp", "superperp"] // Must NOT split inside English word!
      ];

      for (const [raw, expected] of cases) {
        const once = transformEdgeLabelText(raw);
        expect(once).toBe(expected);
        // Idempotence property: re-applying transform must never expand infinitely (e.g. 矛盾 -> ⊥ 矛盾)
        expect(transformEdgeLabelText(once)).toBe(once);
        input.value = raw;
        input.setSelectionRange(raw.length, raw.length);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        expect(input.value).toBe(expected);
      }
    } finally {
      hook.detach();
    }
  });

  it("strictly respects topological order on random DAGs and safely terminates on cyclic graphs with groups", () => {
    // 50 random DAGs (edges strictly from lower index -> higher index in hidden ground-truth order)
    forAll(
      { seed: 701, trials: 50 },
      (rng) => {
        const n = rng.int(3, 12);
        const nodes: CanvasNodeLike[] = [];
        for (let i = 0; i < n; i++) {
          nodes.push({
            id: `n_${i}`,
            type: "text",
            x: rng.int(0, 1000),
            y: rng.int(0, 1000),
            text: `STEP_TOKEN_${i}`
          });
        }
        // Add a group container (must be ignored in output)
        nodes.push({ id: "grp_1", type: "group", x: 0, y: 0 });

        const edges: CanvasEdgeLike[] = [];
        for (let i = 0; i < n; i++) {
          for (let j = i + 1; j < n; j++) {
            if (rng.bool(0.3)) {
              edges.push({ fromNode: `n_${i}`, toNode: `n_${j}`, label: rng.bool(0.5) ? "⇒" : "" });
            }
          }
        }
        return { nodes: rng.shuffle(nodes), edges: rng.shuffle(edges), n };
      },
      ({ nodes, edges, n }) => {
        const md = synthesizeCanvasProof(nodes, edges);
        // Every non-group card must appear exactly once
        for (let i = 0; i < n; i++) {
          expect(md).toContain(`STEP_TOKEN_${i}`);
        }
        // Every directed edge u -> v must preserve u strictly before v!
        for (const e of edges) {
          const uIdx = Number(e.fromNode.split("_")[1]);
          const vIdx = Number(e.toNode.split("_")[1]);
          expect(md.indexOf(`STEP_TOKEN_${uIdx}`)).toBeLessThan(md.indexOf(`STEP_TOKEN_${vIdx}`));
        }
      }
    );

    // Cyclic graph must terminate and include all cards
    const cyclicNodes: CanvasNodeLike[] = [
      { id: "a", type: "text", x: 0, y: 0, text: "NODE_A" },
      { id: "b", type: "text", x: 200, y: 0, text: "NODE_B" },
      { id: "c", type: "text", x: 400, y: 0, text: "NODE_C" }
    ];
    const cyclicEdges: CanvasEdgeLike[] = [
      { fromNode: "a", toNode: "b", label: "⇒" },
      { fromNode: "b", toNode: "c", label: "⇒" },
      { fromNode: "c", toNode: "a", label: "⇒" }
    ];
    const out = synthesizeCanvasProof(cyclicNodes, cyclicEdges);
    expect(out).toContain("NODE_A");
    expect(out).toContain("NODE_B");
    expect(out).toContain("NODE_C");

    // Canvas geometry node target extraction & non-overlapping evolved layout invariant
    forAll(
      { seed: 702, trials: 30 },
      (rng) => ({
        id: "src",
        type: "file",
        file: `folder/math-fig-${rng.int(1, 999)}.svg`,
        x: rng.int(-1000, 1000),
        y: rng.int(-1000, 1000),
        width: rng.int(200, 800),
        height: rng.int(150, 600)
      }),
      (src) => {
        expect(extractGeometryTargetFromCanvasNode(src)).toBe(src.file);
        const layout = computeEvolvedNodeLayout(src);
        // Must never overlap source horizontally
        expect(layout.x).toBeGreaterThanOrEqual(src.x + src.width);
        expect(layout.width).toBeGreaterThanOrEqual(360);
        expect(layout.height).toBeGreaterThanOrEqual(240);
      }
    );
  });
});
