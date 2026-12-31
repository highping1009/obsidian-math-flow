import * as fs from "fs";
import * as path from "path";
import { EditorView } from "@codemirror/view";
import { Editor, FileSystemAdapter, MarkdownFileInfo, MarkdownView, Notice, Plugin, finishRenderMath, renderMath } from "obsidian";
import { DEFAULT_SETTINGS, MathFlowSettings } from "./settings-types";
import { MathFlowSettingTab } from "./settings";
import { AdaptiveMemoryData, AdaptiveRanker, EMPTY_ADAPTIVE_MEMORY } from "./math/ranker";
import { createLiveSpanExtension, dispatchConvertOrCycle } from "./math/live-span-extension";
import { createInlineCalcExtension } from "./math/inline-calc";
import { createEmptyScene, serializeSceneToSvg } from "./geometry/model";
import { InlineSvgEmbedUpgrader } from "./geometry/inline-svg-widget";
import { HapticBridge } from "./native/haptic-bridge";
import { CanvasEdgeLabelHook } from "./canvas/edge-label-hook";
import { CanvasEdgeLike, CanvasNodeLike, synthesizeCanvasProof } from "./canvas/proof-synthesizer";

interface PersistedPluginData {
  settings: MathFlowSettings;
  adaptive: AdaptiveMemoryData;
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

    // Command 1: ⌥+Space — Convert / Cycle math candidate (native Obsidian Hotkey!)
    this.addCommand({
      id: "convert-or-cycle",
      name: "轉換／輪換數學候選",
      hotkeys: [{ modifiers: ["Alt"], key: " " }],
      editorCallback: (editor: Editor) => {
        const cm = (editor as unknown as { cm?: EditorView }).cm;
        if (cm) dispatchConvertOrCycle(cm, false);
      }
    });

    // Command 2: ⇧+⌥+Space — Cycle previous math candidate (native Obsidian Hotkey!)
    this.addCommand({
      id: "cycle-prev",
      name: "輪換上一個數學候選",
      hotkeys: [{ modifiers: ["Alt", "Shift"], key: " " }],
      editorCallback: (editor: Editor) => {
        const cm = (editor as unknown as { cm?: EditorView }).cm;
        if (cm) dispatchConvertOrCycle(cm, true);
      }
    });

    // Command 3: ⌘+D — Insert borderless inline geometry SVG right in the document (native Obsidian Hotkey!)
    this.addCommand({
      id: "insert-inline-geometry",
      name: "在游標處原地插入幾何畫區",
      hotkeys: [{ modifiers: ["Mod"], key: "d" }],
      editorCallback: async (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => {
        await this.insertInlineGeometry(editor, ctx);
      }
    });

    // Command 2: Synthesize selected Canvas proof cards into linear Markdown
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
    if (adapter instanceof FileSystemAdapter) {
      return path.join(adapter.getBasePath(), this.manifest.dir ?? ".obsidian/plugins/math-flow");
    }
    return this.manifest.dir ?? "";
  }

  private async insertInlineGeometry(editor: Editor, ctx: MarkdownView | MarkdownFileInfo): Promise<void> {
    const filename = `math-fig-${Date.now().toString(36)}.svg`;
    const svgContent = serializeSceneToSvg(createEmptyScene(560, 280));
    const sourcePath = ctx.file?.path ?? "";
    const noteBase = (ctx.file?.basename || "untitled").replace(/[\\/:*?"<>|]/g, "_");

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
      // Case 2 (Default): Hidden dot-folder directly under the owning note's directory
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
      let targetPath = filename;
      if (this.settings.svgFolderMode === "custom") {
        const folder = this.settings.svgCustomFolder.replace(/^\/+|\/+$/g, "");
        if (folder) {
          if (!this.app.vault.getAbstractFileByPath(folder)) {
            await this.app.vault.createFolder(folder);
          }
          targetPath = `${folder}/${filename}`;
        }
      } else if (typeof this.app.fileManager.getAvailablePathForAttachment === "function") {
        targetPath = await this.app.fileManager.getAvailablePathForAttachment(filename, sourcePath);
      }

      const created = await this.app.vault.create(targetPath, svgContent);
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

  private getActiveCanvasInternal(): {
    selection?: Set<{ getData?: () => CanvasNodeLike }>;
    nodes?: Map<string, { getData?: () => CanvasNodeLike }>;
    edges?: Map<string, { getData?: () => CanvasEdgeLike }>;
  } | null {
    const leaf = this.app.workspace.getMostRecentLeaf();
    if (!leaf) return null;
    const view = leaf.view as unknown as { getViewType?: () => string; canvas?: unknown };
    if (view?.getViewType?.() !== "canvas" || !view.canvas) return null;
    return view.canvas as {
      selection?: Set<{ getData?: () => CanvasNodeLike }>;
      nodes?: Map<string, { getData?: () => CanvasNodeLike }>;
      edges?: Map<string, { getData?: () => CanvasEdgeLike }>;
    };
  }

  private async exportCanvasProof(canvas: {
    selection?: Set<{ getData?: () => CanvasNodeLike }>;
    nodes?: Map<string, { getData?: () => CanvasNodeLike }>;
    edges?: Map<string, { getData?: () => CanvasEdgeLike }>;
  }): Promise<void> {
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
