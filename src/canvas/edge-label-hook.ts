export interface EdgeSymbolRule {
  trigger: string;
  symbol: string;
}

const EDGE_SYMBOL_RULES: EdgeSymbolRule[] = [
  { trigger: "<=>", symbol: "⇔" },
  { trigger: "等價於", symbol: "⇔" },
  { trigger: "等价于", symbol: "⇔" },
  { trigger: "|->", symbol: "↦" },
  { trigger: "=>", symbol: "⇒" },
  { trigger: "推出", symbol: "⇒" },
  { trigger: "->", symbol: "→" },
  { trigger: "<=", symbol: "≤" },
  { trigger: ">=", symbol: "≥" },
  { trigger: "!=", symbol: "≠" },
  { trigger: "===", symbol: "≡" },
  { trigger: "~=", symbol: "≅" },
  { trigger: "全等", symbol: "≅" },
  { trigger: "同構", symbol: "≅" },
  { trigger: "相似", symbol: "∼" },
  { trigger: "垂直", symbol: "⊥" },
  { trigger: "perp", symbol: "⊥" },
  { trigger: "矛盾", symbol: "⊥ 矛盾" },
  { trigger: "平行", symbol: "∥" },
  { trigger: "para", symbol: "∥" }
];

/**
 * Pure helper converting trailing logic/math shorthand in a Canvas edge label into Unicode math symbols.
 */
export function transformEdgeLabelText(text: string): string {
  for (const rule of EDGE_SYMBOL_RULES) {
    if (text.endsWith(rule.symbol)) {
      // Idempotence guard: e.g. "⊥ 矛盾" already ends with "矛盾" — never re-expand!
      return text;
    }
    if (text.endsWith(rule.trigger)) {
      // Avoid splitting ASCII letters on ASCII triggers like "perp"
      if (/^[a-z]+$/i.test(rule.trigger)) {
        const beforeIdx = text.length - rule.trigger.length - 1;
        if (beforeIdx >= 0 && /[A-Za-z]/.test(text[beforeIdx])) continue;
      }
      return text.slice(0, text.length - rule.trigger.length) + rule.symbol;
    }
  }
  return text;
}

/**
 * Lightweight native Canvas edge-label listener.
 * Hooks into Obsidian Canvas edge label inputs without altering `.canvas` JSON format.
 */
export class CanvasEdgeLabelHook {
  private readonly handler: (e: Event) => void;
  private isDispatching = false;

  constructor() {
    this.handler = (e: Event) => {
      if (this.isDispatching) return;
      const target = e.target as HTMLInputElement | HTMLTextAreaElement | null;
      if (!target) return;
      if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
      if ((e as InputEvent).isComposing) return;

      const isCanvasEdgeInput = Boolean(
        target.closest(".canvas-edge-label, .canvas-path-label, .canvas-edge-label-wrapper")
      );
      if (!isCanvasEdgeInput) return;

      const pos = target.selectionStart ?? target.value.length;
      const before = target.value.slice(0, pos);
      const after = target.value.slice(pos);
      const transformed = transformEdgeLabelText(before);
      if (transformed !== before) {
        target.value = transformed + after;
        const newPos = transformed.length;
        target.setSelectionRange?.(newPos, newPos);
        this.isDispatching = true;
        try {
          target.dispatchEvent(new Event("input", { bubbles: true }));
        } finally {
          this.isDispatching = false;
        }
      }
    };
  }

  attach(): void {
    document.addEventListener("input", this.handler, true);
  }

  detach(): void {
    document.removeEventListener("input", this.handler, true);
  }
}
