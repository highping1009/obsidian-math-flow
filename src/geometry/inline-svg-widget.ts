import * as fs from "fs";
import * as path from "path";
import { App, TFile } from "obsidian";
import {
  GeometryScene,
  createEmptyScene,
  getPointById,
  parseSceneFromSvg,
  serializeSceneToSvg
} from "./model";
import { OverlayState, TrackpadGeometryController } from "./trackpad-controller";
import { HapticBridge } from "../native/haptic-bridge";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface InlineSvgDeps {
  app: App;
  haptic: HapticBridge;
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
    hint.textContent = "拖曳畫線/圓/塗抹擦除 · 輕點頂點鬆手連線 · 雙擊線切虛線 · Esc 離開";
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
      }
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

    svg.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      wrapper.focus();
      try {
        svg.setPointerCapture?.(e.pointerId);
      } catch {
        // synthetic events in tests may not have an active pointerId
      }
      controller.onPointerDown(toLocal(e), e.pointerId);
    });

    svg.addEventListener("pointermove", (e) => {
      if (controller.getMode().type !== "idle") {
        e.stopPropagation();
        controller.onPointerMove(toLocal(e));
      }
    });

    svg.addEventListener("pointerup", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      controller.onPointerUp(toLocal(e));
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

      const path = document.createElementNS(SVG_NS, "path");
      if (mark.isRightAngle) {
        const s = 12;
        const u1x = Math.cos(a1) * s;
        const u1y = Math.sin(a1) * s;
        const u2x = Math.cos(a2) * s;
        const u2y = Math.sin(a2) * s;
        path.setAttribute(
          "d",
          `M ${v.x + u1x} ${v.y + u1y} L ${v.x + u1x + u2x} ${v.y + u1y + u2y} L ${v.x + u2x} ${v.y + u2y}`
        );
      } else {
        const r = 18;
        const sweep = diff >= 0 ? 1 : 0;
        path.setAttribute(
          "d",
          `M ${v.x + Math.cos(a1) * r} ${v.y + Math.sin(a1) * r} A ${r} ${r} 0 0 ${sweep} ${v.x + Math.cos(a1 + diff) * r} ${v.y + Math.sin(a1 + diff) * r}`
        );
      }
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", "currentColor");
      path.setAttribute("stroke-width", "1.35");
      path.setAttribute("opacity", "0.85");
      layer.appendChild(path);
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

    if (overlay.strokePreview && overlay.strokePreview.length > 1) {
      const path = document.createElementNS(SVG_NS, "path");
      const d = overlay.strokePreview
        .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
        .join(" ");
      path.setAttribute("d", d);
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", "var(--interactive-accent)");
      path.setAttribute("stroke-width", "1.6");
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("opacity", "0.75");
      layer.appendChild(path);
    }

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
    // 1. Standard Obsidian metadataCache resolution
    const dest = this.deps.app.metadataCache.getFirstLinkpathDest(
      this.linkTarget,
      this.sourcePath
    );
    if (dest instanceof TFile) return dest;

    // 2. Direct vault path or basename lookup (handles external `file:` notes referencing vault SVGs)
    const direct = this.deps.app.vault.getAbstractFileByPath(this.linkTarget);
    if (direct instanceof TFile) return direct;

    const base = path.basename(this.linkTarget);
    const byName = this.deps.app.vault.getFiles().find((f) => f.name === base);
    return byName ?? null;
  }

  private resolveExternalDiskPath(): string | null {
    if (!this.sourcePath.startsWith("file:")) return null;
    const realNotePath = this.sourcePath.replace(/^file:(\/\/)?/, "");
    const candidate = path.resolve(path.dirname(realNotePath), this.linkTarget);
    return fs.existsSync(candidate) ? candidate : null;
  }

  private async readSvgContent(): Promise<string | null> {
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
 * Seamlessly upgrades Obsidian's native `.internal-embed.image-embed[src*="math-fig-"]` elements
 * across Live Preview, Reading View, and Canvas cards into interactive, borderless SVG canvases.
 * Zero CodeMirror decoration collision with Obsidian's built-in embed engine!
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
    // Match both resolved image-embed AND unresolved file-embed (e.g. external `file:` notes)
    const embedSelector = '.internal-embed[src*="math-fig-"]';
    if (root.matches?.(embedSelector)) {
      this.upgradeEmbed(root);
    }
    root.querySelectorAll<HTMLElement>(embedSelector).forEach((el) => this.upgradeEmbed(el));

    // Also match standard Markdown image embeds `![](math-fig-*.svg)` used in external `file:` notes
    const imgSelector = '.cm-content img[src*="math-fig-"], .markdown-preview-view img[src*="math-fig-"]';
    if (root.matches?.(imgSelector)) {
      this.upgradeStandaloneImg(root as HTMLImageElement);
    }
    root
      .querySelectorAll<HTMLImageElement>(imgSelector)
      .forEach((img) => this.upgradeStandaloneImg(img));
  }

  private upgradeEmbed(embedEl: HTMLElement): void {
    if (embedEl.dataset.mfUpgraded === "true") return;
    const src = embedEl.getAttribute("src") ?? embedEl.getAttribute("alt") ?? "";
    if (!src.includes("math-fig-") || !src.endsWith(".svg")) return;

    embedEl.dataset.mfUpgraded = "true";
    embedEl.classList.remove("mod-empty-attachment", "is-unresolved");
    embedEl.classList.add("mf-geo-embed-host");

    const sourcePath = this.deps.app.workspace.getActiveFile()?.path ?? "";
    const mount = new InteractiveSvgMount(src, sourcePath, this.deps);
    this.mounts.set(embedEl, mount);

    embedEl.replaceChildren(mount.wrapper);
  }

  private upgradeStandaloneImg(imgEl: HTMLImageElement): void {
    if (imgEl.closest(".internal-embed") || imgEl.closest(".mf-geo-inline-wrapper")) return;
    const parent = imgEl.parentElement;
    if (!parent || parent.dataset.mfUpgraded === "true") return;
    const rawSrc = imgEl.getAttribute("src") ?? "";
    const match = rawSrc.match(/(math-fig-[^/?#"]+\.svg)/);
    if (!match) return;

    parent.dataset.mfUpgraded = "true";
    parent.classList.add("mf-geo-embed-host");

    const sourcePath = this.deps.app.workspace.getActiveFile()?.path ?? "";
    const mount = new InteractiveSvgMount(match[1], sourcePath, this.deps);
    this.mounts.set(parent, mount);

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
