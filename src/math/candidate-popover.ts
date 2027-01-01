import { CandidateOption } from "./parser";

export type MathRendererFn = (latex: string, container: HTMLElement) => void;

export interface CandidatePopoverCallbacks {
  onSelectCandidate: (index: number) => void;
  onRevert: () => void;
}

/**
 * Single-row floating capsule UI positioned 6px beneath the active rounded underline.
 * - Left section: Rendered math candidates (accent highlight on active item)
 * - 1px vertical divider
 * - Right section: Visually distinct Revert-to-Raw chip (↩ + monospace raw text + ⌫ badge + dashed neutral frame)
 */
export class CandidatePopover {
  private el: HTMLDivElement | null = null;
  private readonly renderMathFn: MathRendererFn;

  constructor(renderMathFn?: MathRendererFn) {
    this.renderMathFn = renderMathFn ?? defaultFallbackRenderer;
  }

  show(params: {
    anchorRect: { left: number; bottom: number; top: number };
    candidates: CandidateOption[];
    activeIndex: number;
    rawBuffer: string;
    callbacks: CandidatePopoverCallbacks;
    mountContainer?: HTMLElement;
  }): void {
    this.hide();
    const { anchorRect, candidates, activeIndex, rawBuffer, callbacks } = params;
    const mount = params.mountContainer ?? document.body;

    const el = createDiv({
      cls: "mf-candidate-popover",
      attr: { role: "listbox", "aria-label": "數學轉換候選" }
    });

    // Left: Math Candidates Group
    const mathGroup = el.createDiv({ cls: "mf-candidate-group" });

    candidates.forEach((cand, idx) => {
      const chip = mathGroup.createEl("button", {
        cls: "mf-candidate-chip" + (idx === activeIndex ? " is-active" : ""),
        attr: {
          type: "button",
          role: "option",
          "aria-selected": idx === activeIndex ? "true" : "false"
        }
      });
      chip.dataset.index = String(idx);

      const mathBox = chip.createSpan({ cls: "mf-candidate-math" });
      this.renderMathFn(cand.latex, mathBox);

      if (cand.label) {
        chip.createSpan({ cls: "mf-candidate-label", text: cand.label });
      }

      chip.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        callbacks.onSelectCandidate(idx);
      });
    });

    // 1px vertical separator
    el.createDiv({ cls: "mf-candidate-divider", attr: { "aria-hidden": "true" } });

    // Right: Visually Distinct Revert-to-Raw Area
    const revertBtn = el.createEl("button", {
      cls: "mf-revert-chip",
      attr: {
        type: "button",
        title: "還原為原始純文字 (Backspace)",
        "aria-label": `還原為原文 ${rawBuffer}`
      }
    });

    revertBtn.createSpan({ cls: "mf-revert-icon", text: "↩" });
    revertBtn.createSpan({ cls: "mf-revert-raw", text: rawBuffer });
    revertBtn.createEl("kbd", { cls: "mf-revert-kbd", text: "⌫" });

    revertBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      callbacks.onRevert();
    });

    mount.appendChild(el);
    this.el = el;

    // Position 6px below underline, clamped inside viewport
    const top = anchorRect.bottom + 6;
    const left = Math.max(8, anchorRect.left);
    el.style.top = `${Math.round(top)}px`;
    el.style.left = `${Math.round(left)}px`;

    // Keep within right edge if layout measurements exist
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && typeof window !== "undefined" && window.innerWidth > 0) {
      if (rect.right > window.innerWidth - 12) {
        const shifted = Math.max(8, window.innerWidth - rect.width - 12);
        el.style.left = `${Math.round(shifted)}px`;
      }
      if (rect.bottom > window.innerHeight - 12 && anchorRect.top > rect.height + 16) {
        el.style.top = `${Math.round(anchorRect.top - rect.height - 8)}px`;
      }
    }
  }

  updateActive(activeIndex: number): void {
    if (!this.el) return;
    const chips = this.el.querySelectorAll<HTMLElement>(".mf-candidate-chip");
    chips.forEach((chip, idx) => {
      const active = idx === activeIndex;
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  hide(): void {
    if (this.el) {
      this.el.remove();
      this.el = null;
    }
  }

  isOpen(): boolean {
    return this.el !== null;
  }

  getElement(): HTMLDivElement | null {
    return this.el;
  }
}

function defaultFallbackRenderer(latex: string, container: HTMLElement): void {
  container.textContent = latex;
}
