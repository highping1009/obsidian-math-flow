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

    const el = document.createElement("div");
    el.className = "mf-candidate-popover";
    el.setAttribute("role", "listbox");
    el.setAttribute("aria-label", "數學轉換候選");

    // Left: Math Candidates Group
    const mathGroup = document.createElement("div");
    mathGroup.className = "mf-candidate-group";

    candidates.forEach((cand, idx) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "mf-candidate-chip" + (idx === activeIndex ? " is-active" : "");
      chip.setAttribute("role", "option");
      chip.setAttribute("aria-selected", idx === activeIndex ? "true" : "false");
      chip.dataset.index = String(idx);

      const mathBox = document.createElement("span");
      mathBox.className = "mf-candidate-math";
      this.renderMathFn(cand.latex, mathBox);
      chip.appendChild(mathBox);

      if (cand.label) {
        const tag = document.createElement("span");
        tag.className = "mf-candidate-label";
        tag.textContent = cand.label;
        chip.appendChild(tag);
      }

      chip.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        callbacks.onSelectCandidate(idx);
      });

      mathGroup.appendChild(chip);
    });

    el.appendChild(mathGroup);

    // 1px vertical separator
    const divider = document.createElement("div");
    divider.className = "mf-candidate-divider";
    divider.setAttribute("aria-hidden", "true");
    el.appendChild(divider);

    // Right: Visually Distinct Revert-to-Raw Area
    const revertBtn = document.createElement("button");
    revertBtn.type = "button";
    revertBtn.className = "mf-revert-chip";
    revertBtn.title = "還原為原始純文字 (Backspace)";
    revertBtn.setAttribute("aria-label", `還原為原文 ${rawBuffer}`);

    const icon = document.createElement("span");
    icon.className = "mf-revert-icon";
    icon.textContent = "↩";

    const rawSpan = document.createElement("span");
    rawSpan.className = "mf-revert-raw";
    rawSpan.textContent = rawBuffer;

    const kbd = document.createElement("kbd");
    kbd.className = "mf-revert-kbd";
    kbd.textContent = "⌫";

    revertBtn.appendChild(icon);
    revertBtn.appendChild(rawSpan);
    revertBtn.appendChild(kbd);

    revertBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      callbacks.onRevert();
    });

    el.appendChild(revertBtn);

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
