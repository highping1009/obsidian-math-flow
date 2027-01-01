import * as fs from "fs";
import * as path from "path";
import { EditorView } from "@codemirror/view";
import { Editor, FileSystemAdapter, MarkdownFileInfo, MarkdownView, Notice, Plugin, TFile, finishRenderMath, normalizePath, renderMath } from "obsidian";
import { DEFAULT_SETTINGS, MathFlowSettings } from "./settings-types";
import { MathFlowSettingTab } from "./settings";
import { AdaptiveMemoryData, AdaptiveRanker, EMPTY_ADAPTIVE_MEMORY } from "./math/ranker";
import { createLiveSpanExtension, dispatchConvertOrCycle } from "./math/live-span-extension";
import { createInlineCalcExtension } from "./math/inline-calc";
import { createEmptyScene, resolveHiddenVaultRelativePath, serializeSceneToSvg } from "./geometry/model";
import { InlineSvgEmbedUpgrader } from "./geometry/inline-svg-widget";
import { HapticBridge } from "./native/haptic-bridge";
import { CanvasEdgeLabelHook } from "./canvas/edge-label-hook";
import { CanvasEdgeLike, CanvasNodeLike, synthesizeCanvasProof } from "./canvas/proof-synthesizer";
import {
  CanvasNodeWithSize,
  computeEvolvedNodeLayout,
  extractGeometryTargetFromCanvasNode
} from "./canvas/canvas-geometry";

interface PersistedPluginData {
  settings: MathFlowSettings;
  adaptive: AdaptiveMemoryData;
}

interface CanvasNodeInternal {
  id?: string;
  getData?: () => CanvasNodeWithSize;
}

interface CanvasInternal {
  x?: number;
  y?: number;
  tx?: number;
  ty?: number;
  posCenter?: () => { x: number; y: number };
  selection?: Set<CanvasNodeInternal>;
  nodes?: Map<string, CanvasNodeInternal>;
  edges?: Map<string, { getData?: () => CanvasEdgeLike }>;
  createFileNode?: (opts: {
    file: TFile;
    pos: { x: number; y: number };
    size?: { width: number; height: number };
    save?: boolean;
    focus?: boolean;
  }) => CanvasNodeInternal;
  createTextNode?: (opts: {
    text: string;
    pos: { x: number; y: number };
    size?: { width: number; height: number };
    save?: boolean;
    focus?: boolean;
  }) => CanvasNodeInternal;
  getData?: () => { nodes: CanvasNodeWithSize[]; edges: CanvasEdgeLike[] };
  importData?: (data: { nodes: CanvasNodeWithSize[]; edges: CanvasEdgeLike[] }) => void;
  selectOnly?: (node: CanvasNodeInternal) => void;
  requestFrame?: () => void;
  requestSave?: () => void;
}

export default class MathFlowPlugin extends Plugin {
  settings: MathFlowSettings = { ...DEFAULT_SETTINGS };
  ranker!: AdaptiveRanker;
  haptic!: HapticBridge;
  private edgeLabelHook!: CanvasEdgeLabelHook;
  private svgUpgrader!: InlineSvgEmbedUpgrader;

  async onload(): Promise<void> {
    const raw = (await this.loadData()) as Partial<PersistedPluginData> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(raw?.settings ?? {}) };

    this.ranker = new AdaptiveRanker(raw?.adaptive ?? EMPTY_ADAPTIVE_MEMORY, () => {
      void this.saveSettings();
    });

    const pluginDir = this.resolvePluginDir();
    this.haptic = new HapticBridge(pluginDir, () => this.settings.enableHaptics);

    // Register CodeMirror 6 Extensions (automatically applies to Markdown notes AND Canvas Text Cards!)
    this.registerEditorExtension([
      createLiveSpanExtension({
        getSettings: () => this.settings,
        ranker: this.ranker,
        renderMathFn: (latex, container) => {
          try {
            const rendered = renderMath(latex, false);
            container.appendChild(rendered);
            void finishRenderMath();
          } catch {
            container.textContent = latex;
          }
        }
      }),
      createInlineCalcExtension(() => this.settings)
    ]);

    // Seamless in-place upgrade of math-fig-*.svg embeds across Live Preview, Reading View, and Canvas
    this.svgUpgrader = new InlineSvgEmbedUpgrader({
      app: this.app,
      haptic: this.haptic,
      getSettings: () => this.settings
    });
    this.svgUpgrader.attach();

    // Native Canvas Edge Label shorthand hook (always-on native enhancement)
    this.edgeLabelHook = new CanvasEdgeLabelHook();
    this.edgeLabelHook.attach();

    // Command 1: Convert / Cycle math candidate (configurable in Obsidian Settings -> Hotkeys)
    this.addCommand({
      id: "convert-or-cycle",
      name: "轉換／輪換數學候選",
      editorCallback: (editor: Editor) => {
        const cm = (editor as unknown as { cm?: EditorView }).cm;
        if (cm) dispatchConvertOrCycle(cm, false);
      }
    });

    // Command 2: Cycle previous math candidate
    this.addCommand({
      id: "cycle-prev",
      name: "輪換上一個數學候選",
      editorCallback: (editor: Editor) => {
        const cm = (editor as unknown as { cm?: EditorView }).cm;
        if (cm) dispatchConvertOrCycle(cm, true);
      }
    });

    // Command 3: Insert borderless inline geometry SVG in note OR create geometry card in Canvas
    this.addCommand({
      id: "insert-inline-geometry",
      name: "在游標處原地插入幾何畫區（白板中建立幾何卡片）",
      checkCallback: (checking: boolean) => {
        const canvas = this.getActiveCanvasInternal();
        const activeEditor = this.app.workspace.activeEditor;
        // When inside a Canvas tab, only insert inline text if a Canvas text card editor is actively focused
        const hasEditingCanvasNode = Boolean(
          canvas?.selection &&
            Array.from(canvas.selection).some((n) => (n as { isEditing?: boolean }).isEditing)
        );
        const isEditingCanvasText =
          Boolean(canvas && activeEditor?.editor) &&
          (hasEditingCanvasNode || Boolean(document.activeElement?.closest(".canvas-node .cm-editor")));

        if (canvas && !isEditingCanvasText) {
          if (!checking) {
            void this.insertCanvasGeometryCard(canvas);
          }
          return true;
        }
        if (activeEditor?.editor) {
          if (!checking) {
            void this.insertInlineGeometry(activeEditor.editor, activeEditor);
          }
          return true;
        }
        return false;
      }
    });

    // Command 4: Duplicate selected Canvas geometry card and connect with an auxiliary-line arrow
    this.addCommand({
      id: "evolve-canvas-geometry",
      name: "從白板選取幾何卡片派生輔助線步驟圖",
      checkCallback: (checking: boolean) => {
        const canvas = this.getActiveCanvasInternal();
        if (!canvas) return false;
        const selected = this.getSelectedCanvasGeometryNode(canvas);
        if (!selected) return false;
        if (!checking) {
          void this.evolveCanvasGeometryCard(canvas, selected.data, selected.target);
        }
        return true;
      }
    });

    // Command 5: Synthesize selected Canvas proof cards into linear Markdown
    this.addCommand({
      id: "synthesize-canvas-proof",
      name: "從白板選取卡片匯出線性證明（Markdown）",
      checkCallback: (checking: boolean) => {
        const canvas = this.getActiveCanvasInternal();
        if (!canvas) return false;
        if (!checking) {
          void this.exportCanvasProof(canvas);
        }
        return true;
      }
    });

    this.addSettingTab(new MathFlowSettingTab(this.app, this));
  }

  onunload(): void {
    this.svgUpgrader?.detach();
    this.edgeLabelHook?.detach();
    this.haptic?.dispose();
  }

  async saveSettings(): Promise<void> {
    const payload: PersistedPluginData = {
      settings: this.settings,
      adaptive: this.ranker.exportData()
    };
    await this.saveData(payload);
  }

  private resolvePluginDir(): string {
    const adapter = this.app.vault.adapter;
    const defaultDir = `${this.app.vault.configDir}/plugins/math-flow`;
    if (adapter instanceof FileSystemAdapter) {
      return path.join(adapter.getBasePath(), this.manifest.dir ?? defaultDir);
    }
    return this.manifest.dir ?? "";
  }

  private getActiveCanvasFile(): TFile | null {
    const leaf = this.app.workspace.getMostRecentLeaf();
    const view = leaf?.view as unknown as { getViewType?: () => string; file?: TFile } | undefined;
    if (view?.getViewType?.() === "canvas" && view.file instanceof TFile) {
      return view.file;
    }
    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile?.extension === "canvas") return activeFile;
    return null;
  }

  private async createVaultSvgFile(
    filename: string,
    svgContent: string,
    sourcePath: string
  ): Promise<TFile> {
    let targetPath = filename;
    if (this.settings.svgFolderMode === "custom") {
      const folder = normalizePath(this.settings.svgCustomFolder.replace(/^\/+|\/+$/g, ""));
      if (folder && folder !== ".") {
        if (!this.app.vault.getAbstractFileByPath(folder)) {
          await this.app.vault.createFolder(folder);
        }
        targetPath = normalizePath(`${folder}/${filename}`);
      }
    } else if (typeof this.app.fileManager.getAvailablePathForAttachment === "function") {
      targetPath = normalizePath(await this.app.fileManager.getAvailablePathForAttachment(filename, sourcePath));
    }
    const dir = targetPath.lastIndexOf("/") > 0 ? targetPath.slice(0, targetPath.lastIndexOf("/")) : "";
    if (dir && !this.app.vault.getAbstractFileByPath(dir)) {
      try {
        await this.app.vault.createFolder(dir);
      } catch {
        // Folder may already exist on adapter
      }
    }
    return await this.app.vault.create(targetPath, svgContent);
  }

  private async insertInlineGeometry(editor: Editor, ctx: MarkdownView | MarkdownFileInfo): Promise<void> {
    const filename = `math-fig-${Date.now().toString(36)}.svg`;
    const svgContent = serializeSceneToSvg(createEmptyScene(560, 280));
    const ownerFile = ctx.file ?? this.getActiveCanvasFile();
    const sourcePath = ownerFile?.path ?? "";
    const noteBase = (ownerFile?.basename || "untitled").replace(/[\\/:*?"<>|]/g, "_");

    let embedSyntax: string;

    // Case 1: External Markdown file opened outside the vault (path starts with "file:")
    if (sourcePath.startsWith("file:")) {
      const realNotePath = sourcePath.replace(/^file:(\/\/)?/, "");
      const noteDir = path.dirname(realNotePath);
      const hiddenDir = path.join(noteDir, ".math-flow", noteBase);
      fs.mkdirSync(hiddenDir, { recursive: true });
      fs.writeFileSync(path.join(hiddenDir, filename), svgContent, "utf8");
      const relUrl = `.math-flow/${encodeURIComponent(noteBase)}/${filename}`;
      embedSyntax = `![](${relUrl})`;
    } else if (this.settings.svgFolderMode === "hidden-beside-note") {
      // Case 2 (Default): Hidden dot-folder directly under the owning note/canvas directory
      // Obsidian automatically hides dot-folders from File Explorer, Quick Switcher, and Graph View!
      const slash = sourcePath.lastIndexOf("/");
      const noteDir = slash === -1 ? "" : sourcePath.slice(0, slash);
      const hiddenRelDir = `.math-flow/${noteBase}`;
      const vaultHiddenDir = noteDir ? `${noteDir}/${hiddenRelDir}` : hiddenRelDir;
      const vaultSvgPath = `${vaultHiddenDir}/${filename}`;

      if (!(await this.app.vault.adapter.exists(vaultHiddenDir))) {
        await this.app.vault.adapter.mkdir(vaultHiddenDir);
      }
      await this.app.vault.adapter.write(vaultSvgPath, svgContent);

      const relUrl = `.math-flow/${encodeURIComponent(noteBase)}/${filename}`;
      embedSyntax = `![](${relUrl})`;
    } else {
      // Case 3: Visible Obsidian attachment or custom vault folder
      const created = await this.createVaultSvgFile(filename, svgContent, sourcePath);
      const link = this.app.fileManager.generateMarkdownLink(created, sourcePath);
      embedSyntax = link.startsWith("!") ? link : `!${link}`;
    }

    const cursor = editor.getCursor();
    const currentLine = editor.getLine(cursor.line);
    const prefix = currentLine.trim().length > 0 ? "\n" : "";
    const embed = `${prefix}${embedSyntax}\n`;
    editor.replaceRange(embed, cursor);

    // Move cursor to the empty line below the embed so Live Preview immediately renders the interactive SVG
    const nextLine = cursor.line + (prefix ? 2 : 1);
    editor.setCursor({ line: nextLine, ch: 0 });
  }

  private async writeHiddenSvgBesideSource(
    filename: string,
    svgContent: string,
    sourcePath: string,
    ownerBase: string
  ): Promise<string> {
    const safeBase = (ownerBase || "untitled").replace(/[\\/:*?"<>|]/g, "_");
    const slash = sourcePath.lastIndexOf("/");
    const noteDir = slash === -1 ? "" : sourcePath.slice(0, slash);
    const hiddenRelDir = `.math-flow/${safeBase}`;
    const vaultHiddenDir = noteDir ? `${noteDir}/${hiddenRelDir}` : hiddenRelDir;
    const vaultSvgPath = `${vaultHiddenDir}/${filename}`;

    if (!(await this.app.vault.adapter.exists(vaultHiddenDir))) {
      await this.app.vault.adapter.mkdir(vaultHiddenDir);
    }
    await this.app.vault.adapter.write(vaultSvgPath, svgContent);
    return `.math-flow/${encodeURIComponent(safeBase)}/${filename}`;
  }

  private async insertCanvasGeometryCard(canvas: CanvasInternal): Promise<void> {
    const filename = `math-fig-${Date.now().toString(36)}.svg`;
    const svgContent = serializeSceneToSvg(createEmptyScene(560, 320));
    const canvasFile = this.getActiveCanvasFile();
    const canvasPath = canvasFile?.path ?? "";
    const canvasBase = canvasFile?.basename || "canvas";

    const center = canvas.posCenter?.() ?? {
      x: canvas.x ?? canvas.tx ?? 0,
      y: canvas.y ?? canvas.ty ?? 0
    };
    const pos = { x: Math.round(center.x - 280), y: Math.round(center.y - 160) };
    const size = { width: 560, height: 320 };

    let node: CanvasNodeInternal | undefined;
    if (this.settings.svgFolderMode === "hidden-beside-note" && typeof canvas.createTextNode === "function") {
      // Keep SVG hidden inside `.math-flow/<canvas>/` so it never clutters File Explorer or Graph View!
      const relUrl = await this.writeHiddenSvgBesideSource(filename, svgContent, canvasPath, canvasBase);
      this.svgUpgrader.markPendingAutoActivate(filename);
      node = canvas.createTextNode({
        text: `![](${relUrl})`,
        pos,
        size,
        save: true,
        focus: false
      });
    } else if (typeof canvas.createFileNode === "function") {
      const created = await this.createVaultSvgFile(filename, svgContent, canvasPath);
      this.svgUpgrader.markPendingAutoActivate(created.name);
      node = canvas.createFileNode({
        file: created,
        pos,
        size,
        save: true,
        focus: false
      });
    } else {
      new Notice("目前版本的白板不支援自動建立幾何卡片");
      return;
    }

    if (node) {
      canvas.selectOnly?.(node);
    }
    canvas.requestFrame?.();
    canvas.requestSave?.();
    new Notice("已在白板建立互動幾何卡片（直接作圖；按 Esc 切回移動卡片）");
  }

  private getSelectedCanvasGeometryNode(
    canvas: CanvasInternal
  ): { data: CanvasNodeWithSize; target: string } | null {
    if (!canvas.selection || canvas.selection.size === 0) return null;
    for (const item of canvas.selection) {
      const data = item.getData?.();
      if (!data) continue;
      const target = extractGeometryTargetFromCanvasNode(data);
      if (target) return { data, target };
    }
    return null;
  }

  private async readSvgByTarget(target: string, sourcePath: string): Promise<string | null> {
    if (target.includes(".math-flow/")) {
      const primary = resolveHiddenVaultRelativePath(target, sourcePath);
      const fallback = resolveHiddenVaultRelativePath(target, "");
      for (const p of [primary, fallback]) {
        if (await this.app.vault.adapter.exists(p)) {
          return await this.app.vault.adapter.read(p);
        }
      }
    }
    const dest = this.app.metadataCache.getFirstLinkpathDest(target, sourcePath);
    if (dest instanceof TFile) return await this.app.vault.read(dest);
    const direct = this.app.vault.getAbstractFileByPath(target);
    if (direct instanceof TFile) return await this.app.vault.read(direct);
    const base = path.basename(target);
    const byName = this.app.vault.getFiles().find((f) => f.name === base);
    return byName ? await this.app.vault.read(byName) : null;
  }

  private async evolveCanvasGeometryCard(
    canvas: CanvasInternal,
    sourceData: CanvasNodeWithSize,
    sourceTarget: string
  ): Promise<void> {
    const canvasFile = this.getActiveCanvasFile();
    const canvasPath = canvasFile?.path ?? "";
    const canvasBase = canvasFile?.basename || "canvas";
    const existingSvg =
      (await this.readSvgByTarget(sourceTarget, canvasPath)) ??
      serializeSceneToSvg(createEmptyScene(560, 320));

    const filename = `math-fig-${Date.now().toString(36)}.svg`;
    const layout = computeEvolvedNodeLayout(sourceData);

    let newNode: CanvasNodeInternal | undefined;
    if (this.settings.svgFolderMode === "hidden-beside-note" && typeof canvas.createTextNode === "function") {
      const relUrl = await this.writeHiddenSvgBesideSource(filename, existingSvg, canvasPath, canvasBase);
      this.svgUpgrader.markPendingAutoActivate(filename);
      newNode = canvas.createTextNode({
        text: `![](${relUrl})`,
        pos: { x: layout.x, y: layout.y },
        size: { width: layout.width, height: layout.height },
        save: true,
        focus: false
      });
    } else if (typeof canvas.createFileNode === "function") {
      const created = await this.createVaultSvgFile(filename, existingSvg, canvasPath);
      this.svgUpgrader.markPendingAutoActivate(created.name);
      newNode = canvas.createFileNode({
        file: created,
        pos: { x: layout.x, y: layout.y },
        size: { width: layout.width, height: layout.height },
        save: true,
        focus: false
      });
    } else {
      new Notice("目前版本的白板不支援派生幾何卡片");
      return;
    }

    const newNodeId = newNode?.id ?? newNode?.getData?.()?.id;
    if (newNodeId && canvas.getData && canvas.importData) {
      try {
        const data = canvas.getData();
        const edgeId = Array.from({ length: 16 }, () =>
          Math.floor(Math.random() * 16).toString(16)
        ).join("");
        data.edges.push({
          id: edgeId,
          fromNode: sourceData.id,
          toNode: newNodeId,
          fromSide: "right",
          toSide: "left",
          label: "作輔助線"
        });
        canvas.importData(data);
      } catch {
        // Keep the created card even if internal edge injection is unavailable
      }
    }

    canvas.requestSave?.();
    new Notice("已派生輔助線幾何步驟圖並自動連線");
  }

  private getActiveCanvasInternal(): CanvasInternal | null {
    const leaf = this.app.workspace.getMostRecentLeaf();
    if (!leaf) return null;
    const view = leaf.view as unknown as { getViewType?: () => string; canvas?: unknown };
    if (view?.getViewType?.() !== "canvas" || !view.canvas) return null;
    return view.canvas as CanvasInternal;
  }

  private async exportCanvasProof(canvas: CanvasInternal): Promise<void> {
    const selectedNodes: CanvasNodeLike[] = [];
    if (canvas.selection && canvas.selection.size > 0) {
      for (const item of canvas.selection) {
        const data = item.getData?.();
        if (data && typeof data.x === "number") selectedNodes.push(data);
      }
    }
    const nodes =
      selectedNodes.length > 0
        ? selectedNodes
        : Array.from(canvas.nodes?.values() ?? [])
            .map((n) => n.getData?.())
            .filter((d): d is CanvasNodeLike => Boolean(d));

    const edges = Array.from(canvas.edges?.values() ?? [])
      .map((e) => e.getData?.())
      .filter((d): d is CanvasEdgeLike => Boolean(d));

    const markdown = synthesizeCanvasProof(nodes, edges);
    if (!markdown) {
      new Notice("白板中沒有可匯出的文字或幾何卡片");
      return;
    }

    await navigator.clipboard.writeText(markdown);
    new Notice(`已依推導順序複製 ${nodes.length} 張卡片的 Markdown 證明草稿`);
  }
}
