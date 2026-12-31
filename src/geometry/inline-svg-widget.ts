import * as fs from "fs";
import * as path from "path";
import { App, TFile } from "obsidian";
import { MathFlowSettings } from "../settings-types";
import {
  GeometryScene,
  createEmptyScene,
  getPointById,
  parseSceneFromSvg,
  resolveHiddenVaultRelativePath,
  serializeSceneToSvg
} from "./model";
import { OverlayState, TrackpadGeometryController } from "./trackpad-controller";
import { HapticBridge } from "../native/haptic-bridge";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface InlineSvgDeps {
  app: App;
  haptic: HapticBridge;
  getSettings: () => MathFlowSettings;
}

class InteractiveSvgMount {
  private controller: TrackpadGeometryController | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private baseLayer: SVGGElement | null = null;
  private overlayLayer: SVGGElement | null = null;
  readonly wrapper: HTMLDivElement;

  constructor(
    private readonly linkTarget: string,
    private readonly sourcePath: string,
    private readonly deps: InlineSvgDeps
  ) {
    const wrapper = document.createElement("div");
    wrapper.className = "mf-geo-inline-wrapper";
    wrapper.tabIndex = 0;
    this.wrapper = wrapper;

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "mf-geo-canvas");
    svg.setAttribute("viewBox", "0 0 560 280");
    svg.setAttribute("width", "560");
    svg.setAttribute("height", "280");

    const baseLayer = document.createElementNS(SVG_NS, "g");
    baseLayer.setAttribute("class", "mf-geo-base-layer");
    const overlayLayer = document.createElementNS(SVG_NS, "g");
    overlayLayer.setAttribute("class", "mf-geo-overlay-layer");
    this.baseLayer = baseLayer;
    this.overlayLayer = overlayLayer;

    svg.appendChild(baseLayer);
    svg.appendChild(overlayLayer);
    wrapper.appendChild(svg);

    const hint = document.createElement("div");
    hint.className = "mf-geo-hint";
    hint.textContent = "拖曳畫線/圓（停頓成形微調）· 輕點頂點鬆手連線 · 右鍵/雙指輕點橡皮擦 · 雙擊線切虛線";
    wrapper.appendChild(hint);

    void this.loadAndBind(wrapper, svg);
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

    svg.setAttribute("viewBox", `0 0 ${scene.width} ${scene.height}`);
    svg.setAttribute("width", String(scene.width));
    svg.setAttribute("height", String(scene.height));

    const controller = new TrackpadGeometryController(scene, {
      onSceneChanged: (nextScene) => {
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
        this.openInlineRename(wrapper, pt.id, pt.x, pt.y, pt.label);
      },
      isHoldToShapeEnabled: () => this.deps.getSettings().enableHoldToShape
    });
    this.controller = controller;
    this.renderScene(scene);

    const toLocal = (e: PointerEvent) => {
      const rect = svg.getBoundingClientRect();
      const scaleX = controller.scene.width / Math.max(1, rect.width);
      const scaleY = controller.scene.height / Math.max(1, rect.height);
      return {
        x: (e.clientX - rect.left) * scaleX,
        y: (e.clientY - rect.top) * scaleY
      };
    };

    // Suppress native context menu on right-click / Mac two-finger tap so right-click opens Eraser!
    svg.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    svg.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.button !== 2) return;
      e.preventDefault();
      e.stopPropagation();
      wrapper.focus();
      try {
        svg.setPointerCapture?.(e.pointerId);
      } catch {
        // synthetic events in tests may not have an active pointerId
      }
      controller.onPointerDown(toLocal(e), e.pointerId, e.button);
    });

    svg.addEventListener("pointermove", (e) => {
      if (controller.getMode().type !== "idle") {
        e.stopPropagation();
        controller.onPointerMove(toLocal(e));
      }
    });

    svg.addEventListener("pointerup", (e) => {
      if (e.button !== 0 && e.button !== 2) return;
      e.stopPropagation();
      controller.onPointerUp(toLocal(e), e.button);
    });

    // Zero Scroll Trap: never intercept wheel events!
    wrapper.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (controller.getMode().type !== "idle") {
          e.preventDefault();
          e.stopPropagation();
          controller.cancel();
        } else {
          wrapper.blur();
        }
      }
    });
  }

  private openInlineRename(
    wrapper: HTMLDivElement,
    pointId: string,
    x: number,
    y: number,
    currentLabel: string
  ): void {
    wrapper.querySelector(".mf-geo-rename-input")?.remove();

    const input = document.createElement("input");
    input.type = "text";
    input.className = "mf-geo-rename-input";
    input.value = currentLabel;
    input.style.left = `${Math.max(4, x + 8)}px`;
    input.style.top = `${Math.max(4, y - 24)}px`;

    const finish = (commit: boolean) => {
      if (commit && this.controller) {
        this.controller.renamePoint(pointId, input.value);
      }
      input.remove();
      wrapper.focus();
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

    wrapper.appendChild(input);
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

  private resolveHiddenAdapterPath(): string | null {
    if (this.sourcePath.startsWith("file:")) return null;
    if (!this.linkTarget.includes(".math-flow/")) return null;
    return resolveHiddenVaultRelativePath(this.linkTarget, this.sourcePath);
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
    const hiddenPath = this.resolveHiddenAdapterPath();
    if (hiddenPath && (await this.deps.app.vault.adapter.exists(hiddenPath))) {
      return await this.deps.app.vault.adapter.read(hiddenPath);
    }
    const file = this.resolveSvgFile();
    if (file) return await this.deps.app.vault.read(file);
    const diskPath = this.resolveExternalDiskPath();
    if (diskPath) return fs.readFileSync(diskPath, "utf8");
    return null;
  }

  private scheduleSave(scene: GeometryScene): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(async () => {
      const svgText = serializeSceneToSvg(scene);
      const hiddenPath = this.resolveHiddenAdapterPath();
      if (hiddenPath) {
        const dir = hiddenPath.slice(0, hiddenPath.lastIndexOf("/"));
        if (dir && !(await this.deps.app.vault.adapter.exists(dir))) {
          await this.deps.app.vault.adapter.mkdir(dir);
        }
        await this.deps.app.vault.adapter.write(hiddenPath, svgText);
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
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.controller?.cancel();
  }
}

/**
 * Seamlessly upgrades Obsidian's `math-fig-*.svg` embeds (both hidden `.math-flow/<note>/`
 * Markdown images and legacy `![[math-fig-*.svg]]` embeds) across Live Preview, Reading View,
 * and Canvas into interactive, borderless SVG canvases.
 */
export class InlineSvgEmbedUpgrader {
  private observer: MutationObserver | null = null;
  private mounts = new Map<HTMLElement, InteractiveSvgMount>();

  constructor(private readonly deps: InlineSvgDeps) {}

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

    const imgSelector =
      '.cm-content img[src*="math-fig-"], .markdown-preview-view img[src*="math-fig-"]';
    if (root.matches?.(imgSelector)) {
      this.upgradeStandaloneImg(root as HTMLImageElement);
    }
    root
      .querySelectorAll<HTMLImageElement>(imgSelector)
      .forEach((img) => this.upgradeStandaloneImg(img));
  }

  private extractMathFigTarget(rawSrc: string): string | null {
    // Prefer full `.math-flow/<note>/math-fig-*.svg` relative path if present
    const hiddenMatch = rawSrc.match(/(\.math-flow\/[^?#"]+?math-fig-[^/?#"]+\.svg)/);
    if (hiddenMatch) return hiddenMatch[1];
    const simpleMatch = rawSrc.match(/(math-fig-[^/?#"]+\.svg)/);
    return simpleMatch ? simpleMatch[1] : null;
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
    const mount = new InteractiveSvgMount(target, sourcePath, this.deps);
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
    const mount = new InteractiveSvgMount(target, sourcePath, this.deps);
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
