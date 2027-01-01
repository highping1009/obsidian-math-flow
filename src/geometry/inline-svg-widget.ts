import * as fs from "fs";
import * as path from "path";
import { App, Notice, TFile } from "obsidian";
import { MathFlowSettings } from "../settings-types";
import {
  GeometryScene,
  Vec2,
  createEmptyScene,
  getPointById,
  normalizeSceneToFitBounds,
  parseSceneFromSvg,
  removeGeometryEmbedFromMarkdown,
  resolveHiddenVaultRelativePath,
  serializeSceneToSvg
} from "./model";
import { OverlayState, TrackpadGeometryController, ViewportBounds } from "./trackpad-controller";
import { HapticBridge } from "../native/haptic-bridge";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface ViewBoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Pure aspect-ratio-preserving coordinate mapper matching SVG `preserveAspectRatio="xMidYMid meet"`.
 * Guarantees 100% pixel-accurate pointer alignment even inside letterboxed or resized containers.
 */
export function mapClientToViewBox(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  viewBox: ViewBoxRect
): Vec2 {
  const safeW = Math.max(1, rect.width);
  const safeH = Math.max(1, rect.height);
  const vbW = Math.max(1, viewBox.width);
  const vbH = Math.max(1, viewBox.height);
  const scale = Math.min(safeW / vbW, safeH / vbH);
  const renderedW = vbW * scale;
  const renderedH = vbH * scale;
  const offsetX = rect.left + (safeW - renderedW) / 2;
  const offsetY = rect.top + (safeH - renderedH) / 2;
  return {
    x: viewBox.x + (clientX - offsetX) / scale,
    y: viewBox.y + (clientY - offsetY) / scale
  };
}

export interface InlineSvgDeps {
  app: App;
  haptic: HapticBridge;
  getSettings: () => MathFlowSettings;
}

export interface InteractiveMountOptions {
  inCanvasCard?: boolean;
  autoActivate?: boolean;
  canvasNodeEl?: HTMLElement | null;
}

class InteractiveSvgMount {
  private controller: TrackpadGeometryController | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private deleteArmTimer: ReturnType<typeof setTimeout> | null = null;
  private deleted = false;
  private deleteArmed = false;
  private baseLayer: SVGGElement | null = null;
  private overlayLayer: SVGGElement | null = null;
  private svg: SVGSVGElement;
  private hintEl: HTMLDivElement;
  private editToggleBtn: HTMLButtonElement | null = null;
  private deleteBtns: HTMLButtonElement[] = [];
  private canvasActive = false;
  private readonly inCanvasCard: boolean;
  private readonly canvasNodeEl: HTMLElement | null;
  private canvasNodeDblClickHandler: ((e: MouseEvent) => void) | null = null;
  private canvasNodeKeyHandler: ((e: KeyboardEvent) => void) | null = null;
  private outsidePointerHandler: ((e: PointerEvent) => void) | null = null;
  private focusBackdrop: HTMLDivElement | null = null;
  private focusStageEl: HTMLDivElement | null = null;
  private focusResizeObserver: ResizeObserver | null = null;
  private focusViewBox: ViewBoxRect | null = null;
  private focusKeyHandler: ((e: KeyboardEvent) => void) | null = null;
  private resizeState: { startX: number; startY: number; startW: number; startH: number } | null = null;
  readonly wrapper: HTMLDivElement;

  constructor(
    private readonly linkTarget: string,
    private readonly sourcePath: string,
    private readonly deps: InlineSvgDeps,
    options?: InteractiveMountOptions
  ) {
    this.inCanvasCard = Boolean(options?.inCanvasCard);
    this.canvasNodeEl = options?.canvasNodeEl ?? null;

    const wrapper = document.createElement("div");
    wrapper.className = "mf-geo-inline-wrapper";
    if (this.inCanvasCard) {
      wrapper.classList.add("mf-geo-in-canvas");
    }
    wrapper.tabIndex = 0;
    this.wrapper = wrapper;

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "mf-geo-canvas");
    svg.setAttribute("viewBox", "0 0 560 280");
    svg.setAttribute("width", "560");
    svg.setAttribute("height", "280");
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    this.svg = svg;

    const baseLayer = document.createElementNS(SVG_NS, "g");
    baseLayer.setAttribute("class", "mf-geo-base-layer");
    const overlayLayer = document.createElementNS(SVG_NS, "g");
    overlayLayer.setAttribute("class", "mf-geo-overlay-layer");
    this.baseLayer = baseLayer;
    this.overlayLayer = overlayLayer;

    svg.appendChild(baseLayer);
    svg.appendChild(overlayLayer);
    wrapper.appendChild(svg);

    // Minimal hover-only top-right action pill (zero clutter at rest)
    const actions = document.createElement("div");
    actions.className = "mf-geo-actions";

    if (this.inCanvasCard) {
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "mf-geo-action-btn";
      editBtn.textContent = "繪圖";
      editBtn.title = "雙擊卡片或點擊進入幾何作圖（Esc 退出）";
      editBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
      editBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.setCanvasActive(!this.canvasActive);
      });
      this.editToggleBtn = editBtn;
      actions.appendChild(editBtn);
    }

    const expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.className = "mf-geo-action-btn";
    expandBtn.textContent = "⤢";
    expandBtn.title = "展開全空間專注畫布 (⌘+Enter)";
    expandBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    expandBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openFocusOverlay();
    });
    actions.appendChild(expandBtn);

    const inlineDeleteBtn = this.createDeleteButton();
    actions.appendChild(inlineDeleteBtn);
    wrapper.appendChild(actions);

    // Subtle bottom-right resize grip for non-canvas inline diagrams
    if (!this.inCanvasCard) {
      const resizeHandle = document.createElement("div");
      resizeHandle.className = "mf-geo-resize-handle";
      resizeHandle.title = "拖曳調整畫布大小";
      resizeHandle.addEventListener("pointerdown", (e) => this.startInlineResize(e));
      wrapper.appendChild(resizeHandle);
    }

    const hint = document.createElement("div");
    hint.className = "mf-geo-hint";
    this.hintEl = hint;
    this.updateHintText();
    wrapper.appendChild(hint);

    if (this.inCanvasCard) {
      this.markPureCanvasGeoCard();

      const dblTarget = this.canvasNodeEl ?? wrapper;
      this.canvasNodeDblClickHandler = (e: MouseEvent) => {
        if (this.canvasActive) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest(".canvas-node-label")) return;
        if (this.canvasNodeEl && !this.canvasNodeEl.classList.contains("mf-canvas-geo-card")) {
          if (!target?.closest(".mf-geo-inline-wrapper")) return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.setCanvasActive(true);
      };
      dblTarget.addEventListener("dblclick", this.canvasNodeDblClickHandler, true);

      this.canvasNodeKeyHandler = (e: KeyboardEvent) => {
        if (this.canvasActive) return;
        if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey) return;
        if (!this.canvasNodeEl?.classList.contains("is-focused")) return;
        if (document.activeElement?.closest(".cm-editor, input, textarea")) return;
        e.preventDefault();
        e.stopPropagation();
        this.setCanvasActive(true);
      };
      window.addEventListener("keydown", this.canvasNodeKeyHandler, true);

      this.outsidePointerHandler = (e: PointerEvent) => {
        if (!this.canvasActive) return;
        const target = e.target as Node | null;
        if (!target) return;
        if (this.wrapper.contains(target)) return;
        if (this.focusBackdrop?.contains(target)) return;
        this.resetDeleteArm();
        this.setCanvasActive(false);
      };
      document.addEventListener("pointerdown", this.outsidePointerHandler, true);
    }

    if (this.inCanvasCard && options?.autoActivate) {
      this.setCanvasActive(true);
    }

    void this.loadAndBind(wrapper, svg).then(() => {
      if (this.inCanvasCard && options?.autoActivate) {
        this.setCanvasActive(true);
      }
    });
  }

  private createDeleteButton(): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mf-geo-action-btn mf-geo-delete-btn";
    btn.textContent = "刪除";
    btn.title = "刪除幾何畫布（點擊兩次確認，或 ⌘+⌫）";
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.handleDeleteRequest();
    });
    this.deleteBtns.push(btn);
    return btn;
  }

  private resetDeleteArm(): void {
    if (this.deleteArmTimer) {
      clearTimeout(this.deleteArmTimer);
      this.deleteArmTimer = null;
    }
    this.deleteArmed = false;
    for (const btn of this.deleteBtns) {
      btn.classList.remove("is-delete-armed");
      btn.textContent = "刪除";
    }
  }

  private handleDeleteRequest(): void {
    if (this.deleted) return;
    if (!this.deleteArmed) {
      this.deleteArmed = true;
      for (const btn of this.deleteBtns) {
        btn.classList.add("is-delete-armed");
        btn.textContent = "確認刪除？";
      }
      this.deps.haptic.pulse("generic");
      this.deleteArmTimer = setTimeout(() => this.resetDeleteArm(), 2600);
      return;
    }
    this.resetDeleteArm();
    void this.performDeleteCanvas();
  }

  private async performDeleteCanvas(): Promise<void> {
    if (this.deleted) return;
    this.deleted = true;
    this.deps.haptic.pulse("level");

    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.closeFocusOverlay(true);

    // 1. Delete backing SVG file cleanly
    try {
      for (const hiddenPath of this.resolveHiddenAdapterCandidates()) {
        if (await this.deps.app.vault.adapter.exists(hiddenPath)) {
          await this.deps.app.vault.adapter.remove(hiddenPath);
        }
      }
      const vaultFile = this.resolveSvgFile();
      if (vaultFile) {
        if (typeof this.deps.app.vault.trash === "function") {
          await this.deps.app.vault.trash(vaultFile, true);
        } else {
          await this.deps.app.vault.delete(vaultFile);
        }
      }
      const diskPath = this.resolveExternalDiskPath();
      if (diskPath && fs.existsSync(diskPath)) {
        fs.unlinkSync(diskPath);
      }
    } catch {
      // Continue removing host reference even if backing file was already gone
    }

    // 2. Remove host reference (Canvas node OR Markdown embed line)
    const baseName = path.basename(this.linkTarget);
    let removedHost = false;

    if (this.inCanvasCard && this.canvasNodeEl) {
      removedHost = this.tryRemoveCanvasHost(baseName);
    }

    if (!removedHost && this.sourcePath) {
      await this.tryRemoveMarkdownEmbed(baseName);
    }

    // 3. Tear down DOM mount cleanly
    const hostEl = this.wrapper.closest<HTMLElement>(".mf-geo-embed-host");
    this.destroy();
    if (hostEl) {
      hostEl.remove();
    } else {
      this.wrapper.remove();
    }

    new Notice("已刪除幾何畫布");
  }

  private tryRemoveCanvasHost(baseName: string): boolean {
    const leaf = this.deps.app.workspace.getMostRecentLeaf?.();
    const view = leaf?.view as unknown as {
      getViewType?: () => string;
      canvas?: {
        nodes?: Map<
          string,
          {
            nodeEl?: HTMLElement;
            getData?: () => { type?: string; file?: string; text?: string };
            setText?: (next: string) => void;
          }
        >;
        removeNode?: (node: unknown) => void;
        requestSave?: () => void;
      };
    };
    if (view?.getViewType?.() !== "canvas" || !view.canvas?.nodes) return false;

    const isPureGeoCard = Boolean(this.canvasNodeEl?.classList.contains("mf-canvas-geo-card"));
    for (const node of view.canvas.nodes.values()) {
      const data = node.getData?.();
      const matchesDom = Boolean(this.canvasNodeEl && node.nodeEl === this.canvasNodeEl);
      const matchesTarget = Boolean(
        (data?.file && data.file.includes(baseName)) || (data?.text && data.text.includes(baseName))
      );
      if (!matchesDom && !matchesTarget) continue;

      if (isPureGeoCard || data?.type === "file") {
        view.canvas.removeNode?.(node);
        view.canvas.requestSave?.();
        return true;
      }
      if (data?.type === "text" && data.text && typeof node.setText === "function") {
        const cleaned = removeGeometryEmbedFromMarkdown(data.text, baseName).trim();
        if (!cleaned) {
          view.canvas.removeNode?.(node);
        } else {
          node.setText(cleaned);
        }
        view.canvas.requestSave?.();
        return true;
      }
    }
    return false;
  }

  private async tryRemoveMarkdownEmbed(baseName: string): Promise<void> {
    if (this.sourcePath.startsWith("file:")) {
      const realNotePath = this.sourcePath.replace(/^file:(\/\/)?/, "");
      if (fs.existsSync(realNotePath)) {
        const raw = fs.readFileSync(realNotePath, "utf8");
        const next = removeGeometryEmbedFromMarkdown(raw, baseName);
        if (next !== raw) fs.writeFileSync(realNotePath, next, "utf8");
      }
      return;
    }

    const ownerFile =
      this.deps.app.vault.getAbstractFileByPath(this.sourcePath) ??
      this.deps.app.workspace.getActiveFile?.();
    if (!(ownerFile instanceof TFile) || ownerFile.extension !== "md") return;

    if (typeof this.deps.app.vault.process === "function") {
      await this.deps.app.vault.process(ownerFile, (raw) =>
        removeGeometryEmbedFromMarkdown(raw, baseName)
      );
    } else {
      const raw = await this.deps.app.vault.read(ownerFile);
      const next = removeGeometryEmbedFromMarkdown(raw, baseName);
      if (next !== raw) {
        await this.deps.app.vault.modify(ownerFile, next);
      }
    }
  }

  private markPureCanvasGeoCard(): void {
    const nodeEl = this.canvasNodeEl;
    if (!nodeEl) return;
    if (nodeEl.querySelector(".canvas-node-content.media-embed")) {
      nodeEl.classList.add("mf-canvas-geo-card");
      return;
    }
    const preview = nodeEl.querySelector<HTMLElement>(".markdown-preview-section");
    if (!preview) {
      nodeEl.classList.add("mf-canvas-geo-card");
      return;
    }
    const clone = preview.cloneNode(true) as HTMLElement;
    clone
      .querySelectorAll(".mf-geo-inline-wrapper, img[src*='math-fig-'], .internal-embed[src*='math-fig-']")
      .forEach((el) => el.remove());
    if ((clone.textContent ?? "").trim().length === 0) {
      nodeEl.classList.add("mf-canvas-geo-card");
    }
  }

  private isDrawingInteractive(): boolean {
    if (this.focusBackdrop) return true;
    if (!this.inCanvasCard) return true;
    return this.canvasActive;
  }

  private updateHintText(): void {
    if (this.inCanvasCard && !this.canvasActive) {
      this.hintEl.textContent = "雙擊進入幾何作圖 · 拖曳移動卡片 · ⤢ 展開大畫布";
      return;
    }
    this.hintEl.textContent =
      "拖曳畫線/多邊形/圓 · 按住線/圓/空白微震拖移 · 輕點頂點連線 · 右鍵橡皮擦 · ⌘Z 撤銷";
  }

  setCanvasActive(active: boolean): void {
    if (!this.inCanvasCard) return;
    if (this.canvasActive === active) return;
    this.canvasActive = active;
    this.wrapper.classList.toggle("is-canvas-active", active);
    this.canvasNodeEl?.classList.toggle("mf-canvas-node-drawing", active);
    if (this.editToggleBtn) {
      this.editToggleBtn.textContent = active ? "完成" : "繪圖";
    }
    this.updateHintText();
    if (active) {
      this.wrapper.focus();
    } else {
      this.controller?.cancel();
    }
  }

  private startInlineResize(e: PointerEvent): void {
    if (e.button !== 0 || !this.controller) return;
    e.preventDefault();
    e.stopPropagation();

    const startW = this.controller.scene.width;
    const startH = this.controller.scene.height;
    this.resizeState = { startX: e.clientX, startY: e.clientY, startW, startH };

    const onMove = (ev: PointerEvent) => {
      if (!this.resizeState || !this.controller) return;
      const dx = ev.clientX - this.resizeState.startX;
      const dy = ev.clientY - this.resizeState.startY;
      const nextW = Math.round((this.resizeState.startW + dx) / 10) * 10;
      const nextH = Math.round((this.resizeState.startH + dy) / 10) * 10;
      this.controller.resizeScene(nextW, nextH);
    };

    const onUp = () => {
      this.resizeState = null;
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
    };

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
  }

  private getActiveViewBox(): ViewBoxRect {
    if (this.focusViewBox) return this.focusViewBox;
    const scene = this.controller?.scene;
    return {
      x: 0,
      y: 0,
      width: scene?.width ?? 560,
      height: scene?.height ?? 280
    };
  }

  private getActiveViewportBounds(): ViewportBounds {
    const vb = this.getActiveViewBox();
    return {
      minX: vb.x + 8,
      minY: vb.y + 8,
      maxX: Math.max(vb.x + 24, vb.x + vb.width - 8),
      maxY: Math.max(vb.y + 24, vb.y + vb.height - 8)
    };
  }

  private syncFocusViewport(): void {
    if (!this.focusStageEl || !this.controller) return;
    const rect = this.focusStageEl.getBoundingClientRect();
    const scene = this.controller.scene;
    const fallbackW = typeof window !== "undefined" ? Math.min(Math.round(window.innerWidth * 0.94), 1360) : 1080;
    const fallbackH = typeof window !== "undefined" ? Math.min(Math.round(window.innerHeight * 0.84), 820) : 700;
    const stageW = Math.max(scene.width, Math.round(rect.width > 40 ? rect.width : fallbackW));
    const stageH = Math.max(scene.height, Math.round(rect.height > 40 ? rect.height : fallbackH));

    // Preserve previous focus origin if already open so resizing window doesn't jump geometry
    const vx = this.focusViewBox
      ? this.focusViewBox.x
      : -Math.round((stageW - scene.width) / 2);
    const vy = this.focusViewBox
      ? this.focusViewBox.y
      : -Math.round((stageH - scene.height) / 2);

    this.focusViewBox = { x: vx, y: vy, width: stageW, height: stageH };
    this.svg.setAttribute("viewBox", `${vx} ${vy} ${stageW} ${stageH}`);
    this.svg.setAttribute("width", String(stageW));
    this.svg.setAttribute("height", String(stageH));
  }

  private openFocusOverlay(): void {
    if (this.focusBackdrop || !this.controller || this.deleted) return;
    const ctrl = this.controller;

    const backdrop = document.createElement("div");
    backdrop.className = "mf-geo-focus-backdrop";

    const modal = document.createElement("div");
    modal.className = "mf-geo-focus-modal";
    modal.tabIndex = 0;

    const header = document.createElement("div");
    header.className = "mf-geo-focus-header";

    const title = document.createElement("span");
    title.className = "mf-geo-focus-title";
    title.textContent = "幾何專注畫布 · 1:1 全空間跟手作圖 · 按住線/圓/空白微震拖移 · ⌘Z 撤銷 · Esc 收合";
    header.appendChild(title);

    const tools = document.createElement("div");
    tools.className = "mf-geo-focus-tools";

    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "mf-geo-action-btn";
    undoBtn.textContent = "↶";
    undoBtn.title = "撤銷 (⌘+Z)";
    undoBtn.addEventListener("click", () => ctrl.undo());

    const redoBtn = document.createElement("button");
    redoBtn.type = "button";
    redoBtn.className = "mf-geo-action-btn";
    redoBtn.textContent = "↷";
    redoBtn.title = "重做 (⌘+⇧+Z)";
    redoBtn.addEventListener("click", () => ctrl.redo());

    const focusDeleteBtn = this.createDeleteButton();

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "mf-geo-action-btn";
    closeBtn.textContent = "收合";
    closeBtn.title = "回到文件 (Esc)";
    closeBtn.addEventListener("click", () => this.closeFocusOverlay());

    tools.append(undoBtn, redoBtn, focusDeleteBtn, closeBtn);
    header.appendChild(tools);

    const stage = document.createElement("div");
    stage.className = "mf-geo-focus-stage";

    // Temporarily move live SVG into full-space 1:1 focus stage (zero duplicate state!)
    stage.appendChild(this.svg);

    modal.append(header, stage);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);
    this.focusBackdrop = backdrop;
    this.focusStageEl = stage;

    // Expand SVG viewBox 1:1 to fill 100% of stage space (zero letterbox, razor-sharp strokes!)
    this.syncFocusViewport();
    if (typeof ResizeObserver !== "undefined") {
      this.focusResizeObserver = new ResizeObserver(() => this.syncFocusViewport());
      this.focusResizeObserver.observe(stage);
    }

    backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === backdrop) {
        this.closeFocusOverlay();
      }
    });

    this.focusKeyHandler = (e: KeyboardEvent) => {
      if (this.handleShortcutKey(e, true)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (this.deleteArmed) {
          this.resetDeleteArm();
        } else if (ctrl.getMode().type !== "idle") {
          ctrl.cancel();
        } else {
          this.closeFocusOverlay();
        }
      }
    };
    window.addEventListener("keydown", this.focusKeyHandler, true);
    modal.focus();
  }

  private closeFocusOverlay(skipNormalize = false): void {
    if (!this.focusBackdrop) return;
    if (this.focusResizeObserver) {
      this.focusResizeObserver.disconnect();
      this.focusResizeObserver = null;
    }
    if (this.focusKeyHandler) {
      window.removeEventListener("keydown", this.focusKeyHandler, true);
      this.focusKeyHandler = null;
    }
    // Remove modal delete button from tracking array
    this.deleteBtns = this.deleteBtns.filter((b) => !this.focusBackdrop?.contains(b));
    this.focusViewBox = null;
    this.focusStageEl = null;

    // Restore live SVG back into its original inline/card wrapper
    this.wrapper.insertBefore(this.svg, this.wrapper.firstChild);
    this.focusBackdrop.remove();
    this.focusBackdrop = null;

    // Auto-fit any geometry drawn across the expanded Focus Overlay cleanly into positive bounds
    if (!skipNormalize && this.controller) {
      const normalized = normalizeSceneToFitBounds(this.controller.scene);
      this.syncSvgViewport(this.controller.scene);
      this.renderScene(this.controller.scene);
      if (normalized) {
        this.scheduleSave(this.controller.scene);
      }
    }
    if (!this.deleted) {
      this.wrapper.focus();
    }
  }

  private handleShortcutKey(e: KeyboardEvent, inFocusModal: boolean): boolean {
    if (!this.controller) return false;
    const mod = e.metaKey || e.ctrlKey;
    if (!mod || e.altKey) return false;
    const key = e.key.toLowerCase();

    if (key === "z") {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) {
        this.controller.redo();
      } else {
        this.controller.undo();
      }
      return true;
    }
    if (key === "y") {
      e.preventDefault();
      e.stopPropagation();
      this.controller.redo();
      return true;
    }
    if (e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      this.handleDeleteRequest();
      return true;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if (inFocusModal) {
        this.closeFocusOverlay();
      } else {
        this.openFocusOverlay();
      }
      return true;
    }
    return false;
  }

  private toLocalCoords(e: PointerEvent): Vec2 {
    // Primary path (real Chromium / Electron): exact browser SVG CTM inverse
    // Automatically handles viewBox, preserveAspectRatio, CSS scale, and Canvas zoom with zero drift!
    if (typeof this.svg.getScreenCTM === "function") {
      try {
        const ctm = this.svg.getScreenCTM();
        if (ctm && ctm.a !== 0 && ctm.d !== 0) {
          const inv = ctm.inverse();
          return {
            x: e.clientX * inv.a + e.clientY * inv.c + inv.e,
            y: e.clientX * inv.b + e.clientY * inv.d + inv.f
          };
        }
      } catch {
        // Fall back to exact pure viewBox mapper
      }
    }
    return mapClientToViewBox(
      e.clientX,
      e.clientY,
      this.svg.getBoundingClientRect(),
      this.getActiveViewBox()
    );
  }

  private async loadAndBind(wrapper: HTMLDivElement, svg: SVGSVGElement): Promise<void> {
    let scene = createEmptyScene();
    try {
      const content = await this.readSvgContent();
      if (content) {
        const parsed = parseSceneFromSvg(content);
        if (parsed) scene = parsed;
      }
    } catch {
      // fallback to empty scene
    }

    this.syncSvgViewport(scene);

    const controller = new TrackpadGeometryController(scene, {
      onSceneChanged: (nextScene) => {
        this.syncSvgViewport(nextScene);
        this.renderScene(nextScene);
        this.scheduleSave(nextScene);
      },
      onRenderOverlay: (overlay) => {
        this.renderOverlay(overlay);
      },
      onHaptic: (pattern) => {
        const fired = this.deps.haptic.pulse(pattern);
        if (!fired) {
          wrapper.classList.remove("mf-geo-snap-pulse");
          void wrapper.offsetWidth;
          wrapper.classList.add("mf-geo-snap-pulse");
        }
      },
      onRequestRenamePoint: (pt) => {
        const host = this.focusStageEl ?? wrapper;
        this.openInlineRename(host, pt.id, pt.x, pt.y, pt.label);
      },
      isHoldToShapeEnabled: () => this.deps.getSettings().enableHoldToShape,
      getViewportBounds: () => this.getActiveViewportBounds()
    });
    this.controller = controller;
    this.renderScene(scene);

    // Suppress native context menu on right-click / Mac two-finger tap when actively drawing
    svg.addEventListener("contextmenu", (e) => {
      if (!this.isDrawingInteractive()) return;
      e.preventDefault();
      e.stopPropagation();
    });

    svg.addEventListener("pointerdown", (e) => {
      if (!this.isDrawingInteractive()) return;
      if (e.button !== 0 && e.button !== 2) return;
      e.preventDefault();
      e.stopPropagation();
      if (this.deleteArmed) this.resetDeleteArm();
      if (!this.focusBackdrop) wrapper.focus();
      try {
        svg.setPointerCapture?.(e.pointerId);
      } catch {
        // synthetic events in tests may not have an active pointerId
      }
      controller.onPointerDown(this.toLocalCoords(e), e.pointerId, e.button);
    });

    svg.addEventListener("pointermove", (e) => {
      if (!this.isDrawingInteractive()) return;
      if (controller.getMode().type !== "idle") {
        e.stopPropagation();
        controller.onPointerMove(this.toLocalCoords(e));
      }
    });

    svg.addEventListener("pointerup", (e) => {
      if (!this.isDrawingInteractive()) return;
      if (e.button !== 0 && e.button !== 2) return;
      e.stopPropagation();
      controller.onPointerUp(this.toLocalCoords(e), e.button);
    });

    // Zero Scroll Trap: never intercept wheel events!
    wrapper.addEventListener("keydown", (e) => {
      if (this.inCanvasCard && !this.canvasActive) {
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          this.setCanvasActive(true);
        }
        return;
      }
      if (this.handleShortcutKey(e, false)) return;
      if (e.key === "Escape") {
        if (this.deleteArmed) {
          e.preventDefault();
          e.stopPropagation();
          this.resetDeleteArm();
        } else if (controller.getMode().type !== "idle") {
          e.preventDefault();
          e.stopPropagation();
          controller.cancel();
        } else if (this.inCanvasCard && this.canvasActive) {
          e.preventDefault();
          e.stopPropagation();
          this.setCanvasActive(false);
        } else {
          wrapper.blur();
        }
      }
    });
  }

  private syncSvgViewport(scene: GeometryScene): void {
    // While Focus Overlay is open, preserve the expanded 1:1 full-stage viewBox!
    if (this.focusViewBox) return;
    this.svg.setAttribute("viewBox", `0 0 ${scene.width} ${scene.height}`);
    this.svg.setAttribute("width", String(scene.width));
    this.svg.setAttribute("height", String(scene.height));
  }

  private openInlineRename(
    host: HTMLDivElement,
    pointId: string,
    x: number,
    y: number,
    currentLabel: string
  ): void {
    host.querySelector(".mf-geo-rename-input")?.remove();

    const input = document.createElement("input");
    input.type = "text";
    input.className = "mf-geo-rename-input";
    input.value = currentLabel;

    // Map SVG scene coordinates to visual position inside host (respecting active focus viewBox)
    const svgRect = this.svg.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    const vb = this.getActiveViewBox();
    const scale = Math.min(
      Math.max(1, svgRect.width) / Math.max(1, vb.width),
      Math.max(1, svgRect.height) / Math.max(1, vb.height)
    );
    const renderedW = vb.width * scale;
    const renderedH = vb.height * scale;
    const offsetX = svgRect.left - hostRect.left + (svgRect.width - renderedW) / 2;
    const offsetY = svgRect.top - hostRect.top + (svgRect.height - renderedH) / 2;
    const visX = offsetX + (x - vb.x) * scale;
    const visY = offsetY + (y - vb.y) * scale;

    input.style.left = `${Math.max(4, visX + 8)}px`;
    input.style.top = `${Math.max(4, visY - 24)}px`;

    const finish = (commit: boolean) => {
      if (commit && this.controller) {
        this.controller.renamePoint(pointId, input.value);
      }
      input.remove();
      host.focus();
    };

    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));

    host.appendChild(input);
    input.focus();
    input.select();
  }

  private renderScene(scene: GeometryScene): void {
    const layer = this.baseLayer;
    if (!layer) return;
    layer.replaceChildren();

    for (const mark of scene.angles) {
      const v = getPointById(scene, mark.vertexId);
      const p1 = getPointById(scene, mark.p1Id);
      const p2 = getPointById(scene, mark.p2Id);
      if (!v || !p1 || !p2) continue;
      const a1 = Math.atan2(p1.y - v.y, p1.x - v.x);
      const a2 = Math.atan2(p2.y - v.y, p2.x - v.x);
      let diff = a2 - a1;
      while (diff <= -Math.PI) diff += Math.PI * 2;
      while (diff > Math.PI) diff -= Math.PI * 2;

      const pathEl = document.createElementNS(SVG_NS, "path");
      if (mark.isRightAngle) {
        const s = 12;
        const u1x = Math.cos(a1) * s;
        const u1y = Math.sin(a1) * s;
        const u2x = Math.cos(a2) * s;
        const u2y = Math.sin(a2) * s;
        pathEl.setAttribute(
          "d",
          `M ${v.x + u1x} ${v.y + u1y} L ${v.x + u1x + u2x} ${v.y + u1y + u2y} L ${v.x + u2x} ${v.y + u2y}`
        );
      } else {
        const r = 18;
        const sweep = diff >= 0 ? 1 : 0;
        pathEl.setAttribute(
          "d",
          `M ${v.x + Math.cos(a1) * r} ${v.y + Math.sin(a1) * r} A ${r} ${r} 0 0 ${sweep} ${v.x + Math.cos(a1 + diff) * r} ${v.y + Math.sin(a1 + diff) * r}`
        );
      }
      pathEl.setAttribute("fill", "none");
      pathEl.setAttribute("stroke", "currentColor");
      pathEl.setAttribute("stroke-width", "1.35");
      pathEl.setAttribute("opacity", "0.85");
      layer.appendChild(pathEl);
    }

    for (const c of scene.circles) {
      const center = getPointById(scene, c.centerId);
      if (!center) continue;
      const el = document.createElementNS(SVG_NS, "circle");
      el.setAttribute("cx", String(center.x));
      el.setAttribute("cy", String(center.y));
      el.setAttribute("r", String(c.radius));
      el.setAttribute("fill", "none");
      el.setAttribute("stroke", "currentColor");
      el.setAttribute("stroke-width", "1.75");
      if (c.dashed) {
        el.setAttribute("stroke-dasharray", "5 4");
        el.setAttribute("opacity", "0.72");
      }
      layer.appendChild(el);
    }

    for (const seg of scene.segments) {
      const p1 = getPointById(scene, seg.p1Id);
      const p2 = getPointById(scene, seg.p2Id);
      if (!p1 || !p2) continue;
      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", String(p1.x));
      line.setAttribute("y1", String(p1.y));
      line.setAttribute("x2", String(p2.x));
      line.setAttribute("y2", String(p2.y));
      line.setAttribute("stroke", "currentColor");
      line.setAttribute("stroke-width", "1.75");
      line.setAttribute("stroke-linecap", "round");
      if (seg.dashed) {
        line.setAttribute("stroke-dasharray", "5 4");
        line.setAttribute("opacity", "0.72");
      }
      layer.appendChild(line);
    }

    for (const pt of scene.points) {
      const dot = document.createElementNS(SVG_NS, "circle");
      dot.setAttribute("cx", String(pt.x));
      dot.setAttribute("cy", String(pt.y));
      dot.setAttribute("r", "3.4");
      dot.setAttribute("fill", "currentColor");
      dot.setAttribute("class", "mf-geo-point");
      layer.appendChild(dot);

      if (pt.label) {
        const text = document.createElementNS(SVG_NS, "text");
        text.setAttribute("x", String(pt.x + 8));
        text.setAttribute("y", String(pt.y - 8));
        text.setAttribute("fill", "currentColor");
        text.setAttribute("class", "mf-geo-label");
        const m = pt.label.match(/^([^_]+)_(.+)$/);
        if (m) {
          text.textContent = m[1];
          const tspan = document.createElementNS(SVG_NS, "tspan");
          tspan.setAttribute("dy", "3");
          tspan.setAttribute("font-size", "10");
          tspan.textContent = m[2];
          text.appendChild(tspan);
        } else {
          text.textContent = pt.label;
        }
        layer.appendChild(text);
      }
    }
  }

  private renderOverlay(overlay: OverlayState): void {
    const layer = this.overlayLayer;
    if (!layer) return;
    layer.replaceChildren();
    this.wrapper.classList.toggle("is-grabbing", Boolean(overlay.grabHighlight));
    this.focusStageEl?.classList.toggle("is-grabbing", Boolean(overlay.grabHighlight));

    // Hold-to-Grab visual highlight (rigid-body component, circle radius resize, or scene pan)
    if (overlay.grabHighlight && this.controller) {
      const scene = this.controller.scene;
      const vb = this.getActiveViewBox();
      if (overlay.grabHighlight.segmentIds) {
        const segSet = new Set(overlay.grabHighlight.segmentIds);
        for (const seg of scene.segments) {
          if (!segSet.has(seg.id)) continue;
          const p1 = getPointById(scene, seg.p1Id);
          const p2 = getPointById(scene, seg.p2Id);
          if (!p1 || !p2) continue;
          const line = document.createElementNS(SVG_NS, "line");
          line.setAttribute("x1", String(p1.x));
          line.setAttribute("y1", String(p1.y));
          line.setAttribute("x2", String(p2.x));
          line.setAttribute("y2", String(p2.y));
          line.setAttribute("stroke", "var(--interactive-accent)");
          line.setAttribute("stroke-width", "2.6");
          line.setAttribute("stroke-linecap", "round");
          line.setAttribute("opacity", "0.9");
          layer.appendChild(line);
        }
      }
      if (overlay.grabHighlight.circleId) {
        const c = scene.circles.find((x) => x.id === overlay.grabHighlight!.circleId);
        const center = c ? getPointById(scene, c.centerId) : undefined;
        if (c && center) {
          const el = document.createElementNS(SVG_NS, "circle");
          el.setAttribute("cx", String(center.x));
          el.setAttribute("cy", String(center.y));
          el.setAttribute("r", String(c.radius));
          el.setAttribute("fill", "none");
          el.setAttribute("stroke", "var(--interactive-accent)");
          el.setAttribute("stroke-width", "2.6");
          el.setAttribute("opacity", "0.9");
          layer.appendChild(el);
        }
      }
      if (overlay.grabHighlight.badge) {
        const { x, y, text } = overlay.grabHighlight.badge;
        const badge = document.createElementNS(SVG_NS, "text");
        badge.setAttribute("x", String(Math.min(vb.x + vb.width - 70, Math.max(vb.x + 8, x + 12))));
        badge.setAttribute("y", String(Math.max(vb.y + 18, y - 12)));
        badge.setAttribute("fill", "var(--interactive-accent)");
        badge.setAttribute("font-size", "11");
        badge.setAttribute("class", "mf-geo-snap-label");
        badge.textContent = text;
        layer.appendChild(badge);
      }
    }

    // Freehand stroke preview
    if (overlay.strokePreview && overlay.strokePreview.length > 1) {
      const pathEl = document.createElementNS(SVG_NS, "path");
      const d = overlay.strokePreview
        .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
        .join(" ");
      pathEl.setAttribute("d", d);
      pathEl.setAttribute("fill", "none");
      pathEl.setAttribute("stroke", "var(--interactive-accent)");
      pathEl.setAttribute("stroke-width", "1.6");
      pathEl.setAttribute("stroke-linecap", "round");
      pathEl.setAttribute("opacity", "0.75");
      layer.appendChild(pathEl);
    }

    // GoodNotes Hold-to-Shape live adjusting preview
    if (overlay.adjustingShape) {
      const shape = overlay.adjustingShape;
      if (shape.kind === "segment") {
        const line = document.createElementNS(SVG_NS, "line");
        line.setAttribute("x1", String(shape.start.x));
        line.setAttribute("y1", String(shape.start.y));
        line.setAttribute("x2", String(shape.end.x));
        line.setAttribute("y2", String(shape.end.y));
        line.setAttribute("stroke", "var(--interactive-accent)");
        line.setAttribute("stroke-width", "2");
        line.setAttribute("stroke-linecap", "round");
        layer.appendChild(line);

        for (const p of [shape.start, shape.end]) {
          const dot = document.createElementNS(SVG_NS, "circle");
          dot.setAttribute("cx", String(p.x));
          dot.setAttribute("cy", String(p.y));
          dot.setAttribute("r", "3.5");
          dot.setAttribute("fill", "var(--interactive-accent)");
          layer.appendChild(dot);
        }
      } else {
        const circle = document.createElementNS(SVG_NS, "circle");
        circle.setAttribute("cx", String(shape.center.x));
        circle.setAttribute("cy", String(shape.center.y));
        circle.setAttribute("r", String(shape.radius));
        circle.setAttribute("fill", "none");
        circle.setAttribute("stroke", "var(--interactive-accent)");
        circle.setAttribute("stroke-width", "2");
        layer.appendChild(circle);

        const centerDot = document.createElementNS(SVG_NS, "circle");
        centerDot.setAttribute("cx", String(shape.center.x));
        centerDot.setAttribute("cy", String(shape.center.y));
        centerDot.setAttribute("r", "3.5");
        centerDot.setAttribute("fill", "var(--interactive-accent)");
        layer.appendChild(centerDot);
      }
    }

    // Zero-pressure rubber band preview
    if (overlay.rubberBand) {
      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", String(overlay.rubberBand.from.x));
      line.setAttribute("y1", String(overlay.rubberBand.from.y));
      line.setAttribute("x2", String(overlay.rubberBand.to.x));
      line.setAttribute("y2", String(overlay.rubberBand.to.y));
      line.setAttribute("stroke", "var(--interactive-accent)");
      line.setAttribute("stroke-width", "1.5");
      line.setAttribute("stroke-dasharray", "4 4");
      layer.appendChild(line);
    }

    // Right-click / Two-finger-tap Eraser cursor ring
    if (overlay.eraserCursor) {
      const ring = document.createElementNS(SVG_NS, "circle");
      ring.setAttribute("cx", String(overlay.eraserCursor.x));
      ring.setAttribute("cy", String(overlay.eraserCursor.y));
      ring.setAttribute("r", "9");
      ring.setAttribute("fill", "color-mix(in srgb, var(--color-red, #e5534b) 14%, transparent)");
      ring.setAttribute("stroke", "var(--color-red, #e5534b)");
      ring.setAttribute("stroke-width", "1.5");
      ring.setAttribute("stroke-dasharray", "3 2");
      layer.appendChild(ring);
    }

    // Active snap ring & micro-label
    if (overlay.activeSnap && overlay.activeSnap.kind !== "none") {
      const ring = document.createElementNS(SVG_NS, "circle");
      ring.setAttribute("cx", String(overlay.activeSnap.x));
      ring.setAttribute("cy", String(overlay.activeSnap.y));
      ring.setAttribute("r", "6");
      ring.setAttribute("fill", "none");
      ring.setAttribute("stroke", "var(--interactive-accent)");
      ring.setAttribute("stroke-width", "1.75");
      layer.appendChild(ring);

      if (overlay.activeSnap.label) {
        const badge = document.createElementNS(SVG_NS, "text");
        badge.setAttribute("x", String(overlay.activeSnap.x + 10));
        badge.setAttribute("y", String(overlay.activeSnap.y - 10));
        badge.setAttribute("fill", "var(--interactive-accent)");
        badge.setAttribute("font-size", "11");
        badge.setAttribute("class", "mf-geo-snap-label");
        badge.textContent = overlay.activeSnap.label;
        layer.appendChild(badge);
      }
    }
  }

  private resolveSvgFile(): TFile | null {
    const dest = this.deps.app.metadataCache.getFirstLinkpathDest(
      this.linkTarget,
      this.sourcePath
    );
    if (dest instanceof TFile) return dest;

    const direct = this.deps.app.vault.getAbstractFileByPath(this.linkTarget);
    if (direct instanceof TFile) return direct;

    const base = path.basename(this.linkTarget);
    const byName = this.deps.app.vault.getFiles().find((f) => f.name === base);
    return byName ?? null;
  }

  private resolveHiddenAdapterCandidates(): string[] {
    if (this.sourcePath.startsWith("file:")) return [];
    if (!this.linkTarget.includes(".math-flow/")) return [];
    const primary = resolveHiddenVaultRelativePath(this.linkTarget, this.sourcePath);
    const fallbackRoot = resolveHiddenVaultRelativePath(this.linkTarget, "");
    return primary === fallbackRoot ? [primary] : [primary, fallbackRoot];
  }

  private resolveExternalDiskPath(): string | null {
    if (!this.sourcePath.startsWith("file:")) return null;
    let decoded = this.linkTarget;
    try {
      decoded = decodeURIComponent(this.linkTarget);
    } catch {
      // ignore
    }
    const realNotePath = this.sourcePath.replace(/^file:(\/\/)?/, "");
    const candidate = path.resolve(path.dirname(realNotePath), decoded);
    return fs.existsSync(candidate) ? candidate : null;
  }

  private async readSvgContent(): Promise<string | null> {
    for (const hiddenPath of this.resolveHiddenAdapterCandidates()) {
      if (await this.deps.app.vault.adapter.exists(hiddenPath)) {
        return await this.deps.app.vault.adapter.read(hiddenPath);
      }
    }
    const file = this.resolveSvgFile();
    if (file) return await this.deps.app.vault.read(file);
    const diskPath = this.resolveExternalDiskPath();
    if (diskPath) return fs.readFileSync(diskPath, "utf8");
    return null;
  }

  private scheduleSave(scene: GeometryScene): void {
    if (this.deleted) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(async () => {
      if (this.deleted) return;
      const svgText = serializeSceneToSvg(scene);
      const hiddenCandidates = this.resolveHiddenAdapterCandidates();
      if (hiddenCandidates.length > 0) {
        let targetHidden = hiddenCandidates[0];
        for (const cand of hiddenCandidates) {
          if (await this.deps.app.vault.adapter.exists(cand)) {
            targetHidden = cand;
            break;
          }
        }
        const dir = targetHidden.slice(0, targetHidden.lastIndexOf("/"));
        if (dir && !(await this.deps.app.vault.adapter.exists(dir))) {
          await this.deps.app.vault.adapter.mkdir(dir);
        }
        await this.deps.app.vault.adapter.write(targetHidden, svgText);
        return;
      }
      const file = this.resolveSvgFile();
      if (file) {
        await this.deps.app.vault.modify(file, svgText);
        return;
      }
      const diskPath = this.resolveExternalDiskPath();
      if (diskPath) {
        fs.writeFileSync(diskPath, svgText, "utf8");
      }
    }, 180);
  }

  destroy(): void {
    this.resetDeleteArm();
    this.closeFocusOverlay(true);
    this.canvasNodeEl?.classList.remove("mf-canvas-node-drawing", "mf-canvas-geo-card");
    if (this.canvasNodeDblClickHandler) {
      const dblTarget = this.canvasNodeEl ?? this.wrapper;
      dblTarget.removeEventListener("dblclick", this.canvasNodeDblClickHandler, true);
      this.canvasNodeDblClickHandler = null;
    }
    if (this.canvasNodeKeyHandler) {
      window.removeEventListener("keydown", this.canvasNodeKeyHandler, true);
      this.canvasNodeKeyHandler = null;
    }
    if (this.outsidePointerHandler) {
      document.removeEventListener("pointerdown", this.outsidePointerHandler, true);
      this.outsidePointerHandler = null;
    }
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.controller?.cancel();
  }
}

/**
 * Seamlessly upgrades Obsidian's `math-fig-*.svg` embeds (both hidden `.math-flow/<note>/`
 * Markdown images, legacy `![[math-fig-*.svg]]` embeds, and native Canvas File/Text Cards)
 * across Live Preview, Reading View, and Canvas into interactive, borderless SVG canvases.
 */
export class InlineSvgEmbedUpgrader {
  private observer: MutationObserver | null = null;
  private mounts = new Map<HTMLElement, InteractiveSvgMount>();
  private pendingAutoActivate = new Set<string>();

  constructor(private readonly deps: InlineSvgDeps) {}

  markPendingAutoActivate(filename: string): void {
    const base = path.basename(filename);
    this.pendingAutoActivate.add(base);
    setTimeout(() => this.pendingAutoActivate.delete(base), 12000);
  }

  attach(): void {
    this.scanContainer(document.body);
    this.observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of Array.from(m.addedNodes)) {
          if (node instanceof HTMLElement) {
            this.scanContainer(node);
          }
        }
        for (const node of Array.from(m.removedNodes)) {
          if (node instanceof HTMLElement) {
            this.cleanupRemoved(node);
          }
        }
      }
    });
    this.observer.observe(document.body, { childList: true, subtree: true });
  }

  scanContainer(root: HTMLElement): void {
    const embedSelector = '.internal-embed[src*="math-fig-"]';
    if (root.matches?.(embedSelector)) {
      this.upgradeEmbed(root);
    }
    root.querySelectorAll<HTMLElement>(embedSelector).forEach((el) => this.upgradeEmbed(el));

    const imgSelector = [
      '.cm-content img[src*="math-fig-"]',
      '.markdown-preview-view img[src*="math-fig-"]',
      '.canvas-node-content img[src*="math-fig-"]'
    ].join(", ");
    if (root.matches?.(imgSelector)) {
      this.upgradeStandaloneImg(root as HTMLImageElement);
    }
    root
      .querySelectorAll<HTMLImageElement>(imgSelector)
      .forEach((img) => this.upgradeStandaloneImg(img));
  }

  private extractMathFigTarget(rawSrc: string): string | null {
    const hiddenMatch = rawSrc.match(/(\.math-flow\/[^?#"]+?math-fig-[^/?#"]+\.svg)/);
    if (hiddenMatch) return hiddenMatch[1];
    const simpleMatch = rawSrc.match(/(math-fig-[^/?#"]+\.svg)/);
    return simpleMatch ? simpleMatch[1] : null;
  }

  private isCanvasCardContainer(el: HTMLElement): boolean {
    const inCanvasNode = Boolean(el.closest(".canvas-node"));
    if (!inCanvasNode) return false;
    if (el.closest(".cm-editor")) return false;
    return true;
  }

  private consumeAutoActivate(target: string): boolean {
    const base = path.basename(target);
    if (this.pendingAutoActivate.has(base)) {
      this.pendingAutoActivate.delete(base);
      return true;
    }
    return false;
  }

  private upgradeEmbed(embedEl: HTMLElement): void {
    if (embedEl.dataset.mfUpgraded === "true") return;
    const rawSrc = embedEl.getAttribute("src") ?? embedEl.getAttribute("alt") ?? "";
    const target = this.extractMathFigTarget(rawSrc);
    if (!target) return;

    embedEl.dataset.mfUpgraded = "true";
    embedEl.classList.remove("mod-empty-attachment", "is-unresolved");
    embedEl.classList.add("mf-geo-embed-host");

    const sourcePath = this.deps.app.workspace.getActiveFile()?.path ?? "";
    const inCanvasCard = this.isCanvasCardContainer(embedEl);
    const canvasNodeEl = inCanvasCard ? embedEl.closest<HTMLElement>(".canvas-node") : null;
    const autoActivate = this.consumeAutoActivate(target);
    const mount = new InteractiveSvgMount(target, sourcePath, this.deps, {
      inCanvasCard,
      autoActivate,
      canvasNodeEl
    });
    this.mounts.set(embedEl, mount);

    embedEl.replaceChildren(mount.wrapper);
  }

  private upgradeStandaloneImg(imgEl: HTMLImageElement): void {
    if (imgEl.dataset.mfUpgraded === "true") return;
    if (imgEl.closest(".internal-embed") || imgEl.closest(".mf-geo-inline-wrapper")) return;
    const rawSrc = imgEl.getAttribute("src") ?? "";
    const target = this.extractMathFigTarget(rawSrc);
    if (!target) return;

    imgEl.dataset.mfUpgraded = "true";
    const sourcePath = this.deps.app.workspace.getActiveFile()?.path ?? "";
    const inCanvasCard = this.isCanvasCardContainer(imgEl);
    const canvasNodeEl = inCanvasCard ? imgEl.closest<HTMLElement>(".canvas-node") : null;
    const autoActivate = this.consumeAutoActivate(target);
    const mount = new InteractiveSvgMount(target, sourcePath, this.deps, {
      inCanvasCard,
      autoActivate,
      canvasNodeEl
    });
    this.mounts.set(mount.wrapper, mount);

    imgEl.replaceWith(mount.wrapper);
  }

  private cleanupRemoved(node: HTMLElement): void {
    for (const [host, mount] of Array.from(this.mounts.entries())) {
      if (host === node || node.contains(host) || !document.body.contains(host)) {
        mount.destroy();
        this.mounts.delete(host);
      }
    }
  }

  detach(): void {
    this.observer?.disconnect();
    this.observer = null;
    for (const mount of this.mounts.values()) {
      mount.destroy();
    }
    this.mounts.clear();
  }
}
