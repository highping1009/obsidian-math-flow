import { Extension, RangeSetBuilder } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";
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

const SVG_EMBED_RE = /^!\[\[([^\]]+\.svg)\]\]$/;
const SVG_NS = "http://www.w3.org/2000/svg";

export interface InlineSvgDeps {
  app: App;
  haptic: HapticBridge;
}

class InlineGeometryWidget extends WidgetType {
  private controller: TrackpadGeometryController | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private svgEl: SVGSVGElement | null = null;
  private baseLayer: SVGGElement | null = null;
  private overlayLayer: SVGGElement | null = null;
  private containerEl: HTMLDivElement | null = null;

  constructor(
    readonly linkTarget: string,
    readonly sourcePath: string,
    readonly deps: InlineSvgDeps
  ) {
    super();
  }

  eq(other: InlineGeometryWidget): boolean {
    return this.linkTarget === other.linkTarget && this.sourcePath === other.sourcePath;
  }

  toDOM(): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "mf-geo-inline-wrapper";
    wrapper.tabIndex = 0;
    this.containerEl = wrapper;

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "mf-geo-canvas");
    svg.setAttribute("viewBox", "0 0 560 280");
    svg.setAttribute("width", "560");
    svg.setAttribute("height", "280");
    this.svgEl = svg;

    const baseLayer = document.createElementNS(SVG_NS, "g");
    baseLayer.setAttribute("class", "mf-geo-base-layer");
    const overlayLayer = document.createElementNS(SVG_NS, "g");
    overlayLayer.setAttribute("class", "mf-geo-overlay-layer");
    this.baseLayer = baseLayer;
    this.overlayLayer = overlayLayer;

    svg.appendChild(baseLayer);
    svg.appendChild(overlayLayer);
    wrapper.appendChild(svg);

    // Subtle hover-only hint strip (zero toolbar clutter)
    const hint = document.createElement("div");
    hint.className = "mf-geo-hint";
    hint.textContent = "拖曳畫線/圓/塗抹擦除 · 輕點頂點鬆手連線 · 雙擊線切虛線 · Esc 離開";
    wrapper.appendChild(hint);

    this.loadAndBind(wrapper, svg);
    return wrapper;
  }

  private async loadAndBind(wrapper: HTMLDivElement, svg: SVGSVGElement): Promise<void> {
    const file = this.resolveSvgFile();
    let scene = createEmptyScene();
    if (file) {
      const content = await this.deps.app.vault.read(file);
      const parsed = parseSceneFromSvg(content);
      if (parsed) scene = parsed;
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
          // Visual fallback snap pulse on non-macOS or when helper is unavailable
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
      e.stopPropagation();
      wrapper.focus();
      svg.setPointerCapture?.(e.pointerId);
      controller.onPointerDown(toLocal(e), e.pointerId);
    });

    svg.addEventListener("pointermove", (e) => {
      if (
        controller.getMode().type !== "idle"
      ) {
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
    const existing = wrapper.querySelector(".mf-geo-rename-input");
    existing?.remove();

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

    // Render angle marks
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

    // Render circles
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

    // Render segments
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

    // Render points + labels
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
    const dest = this.deps.app.metadataCache.getFirstLinkpathDest(
      this.linkTarget,
      this.sourcePath
    );
    return dest instanceof TFile ? dest : null;
  }

  private scheduleSave(scene: GeometryScene): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(async () => {
      const file = this.resolveSvgFile();
      if (!file) return;
      const svgText = serializeSceneToSvg(scene);
      await this.deps.app.vault.modify(file, svgText);
    }, 180);
  }

  ignoreEvent(event: Event): boolean {
    // Allow wheel events to bubble naturally to Obsidian (Zero Scroll Trap!)
    if (event.type === "wheel") return false;
    return true;
  }

  destroy(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.controller?.cancel();
  }
}

/**
 * CodeMirror 6 Live Preview extension that turns `![[math-fig-*.svg]]` embeds
 * into interactive, borderless, transparent inline geometry canvases.
 */
export function createInlineSvgExtension(deps: InlineSvgDeps): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = this.buildDecorations(view);
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.viewportChanged || update.selectionSet) {
          this.decorations = this.buildDecorations(update.view);
        }
      }

      private buildDecorations(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        const activeFile = deps.app.workspace.getActiveFile();
        const sourcePath = activeFile?.path ?? "";
        const sel = view.state.selection.main;

        for (const { from, to } of view.visibleRanges) {
          let pos = from;
          while (pos <= to) {
            const line = view.state.doc.lineAt(pos);
            const trimmed = line.text.trim();
            const match = trimmed.match(SVG_EMBED_RE);
            if (match && match[1].includes("math-fig-")) {
              // If user explicitly places cursor inside the raw embed line, let them edit markdown source
              const cursorOnLine = sel.from >= line.from && sel.to <= line.to;
              if (!cursorOnLine) {
                builder.add(
                  line.from,
                  line.to,
                  Decoration.replace({
                    widget: new InlineGeometryWidget(match[1], sourcePath, deps)
                  })
                );
              }
            }
            pos = line.to + 1;
          }
        }
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations }
  );
}
