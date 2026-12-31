import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, MathFlowSettings } from "../src/settings-types";
import { AdaptiveRanker } from "../src/math/ranker";
import { createLiveSpanExtension, dispatchConvertOrCycle } from "../src/math/live-span-extension";
import {
  createInlineCalcExtension,
  evaluateArithmetic,
  extractArithmeticBeforeEquals
} from "../src/math/inline-calc";
import { CandidatePopover } from "../src/math/candidate-popover";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

function createEditor(doc: string, settingsOverride?: Partial<MathFlowSettings>) {
  const settings: MathFlowSettings = { ...DEFAULT_SETTINGS, ...settingsOverride };
  const ranker = new AdaptiveRanker();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const state = EditorState.create({
    doc,
    selection: { anchor: doc.length },
    extensions: [
      createLiveSpanExtension({
        getSettings: () => settings,
        ranker
      }),
      createInlineCalcExtension(() => settings)
    ]
  });
  const view = new EditorView({ state, parent: host });
  return {
    view,
    settings,
    ranker,
    cleanup: () => {
      view.destroy();
      host.remove();
    }
  };
}

function typeText(view: EditorView, text: string): void {
  const pos = view.state.selection.main.head;
  view.dispatch({
    changes: { from: pos, to: pos, insert: text },
    selection: { anchor: pos + text.length },
    annotations: Transaction.userEvent.of("input.type")
  });
}

describe("Live Composition Span (Zero-$ IME Conversion + Live Extension)", () => {
  it("auto-converts without typing $ and seamlessly extends 三角形 -> 三角形ABC", async () => {
    const { view, cleanup } = createEditor("");
    try {
      typeText(view, "三角形");
      await flushMicrotasks();
      expect(view.state.doc.toString()).toBe("$\\triangle$");

      // Continue typing ABC at the tail of live span -> merges & reparses cleanly!
      typeText(view, "ABC");
      await flushMicrotasks();
      expect(view.state.doc.toString()).toBe("$\\triangle ABC$");
    } finally {
      cleanup();
    }
  });

  it("extends <= into <=> -> \\iff without premature lock-in", async () => {
    const { view, cleanup } = createEditor("");
    try {
      typeText(view, "<=");
      await flushMicrotasks();
      expect(view.state.doc.toString()).toBe("$\\le$");

      typeText(view, ">");
      await flushMicrotasks();
      expect(view.state.doc.toString()).toBe("$\\iff$");
    } finally {
      cleanup();
    }
  });

  it("respects off / auto / aggressive modes and keeps convertible hint in auto mode", async () => {
    // In 'off' mode, typing => should NOT auto-convert
    const offCtx = createEditor("", { conversionMode: "off" });
    try {
      typeText(offCtx.view, "=>");
      await flushMicrotasks();
      expect(offCtx.view.state.doc.toString()).toBe("=>");
    } finally {
      offCtx.cleanup();
    }

    // In 'auto' mode, 'a/b' (aggressive_only) stays raw with convertible underline
    const autoCtx = createEditor("", { conversionMode: "auto" });
    try {
      typeText(autoCtx.view, "a/b");
      await flushMicrotasks();
      expect(autoCtx.view.state.doc.toString()).toBe("a/b");
      expect(autoCtx.view.dom.querySelector(".mf-span-convertible")).not.toBeNull();
    } finally {
      autoCtx.cleanup();
    }

    // In 'aggressive' mode, 'a/b' auto-converts immediately
    const aggCtx = createEditor("", { conversionMode: "aggressive" });
    try {
      typeText(aggCtx.view, "a/b");
      await flushMicrotasks();
      expect(aggCtx.view.state.doc.toString()).toBe("$\\frac{a}{b}$");
    } finally {
      aggCtx.cleanup();
    }
  });

  it("renders CandidatePopover with distinct right-side Revert chip and monospace raw text", () => {
    const pop = new CandidatePopover();
    let selected = -1;
    let reverted = false;
    pop.show({
      anchorRect: { left: 20, top: 10, bottom: 30 },
      candidates: [
        { latex: "\\angle ABC", wrapped: "$\\angle ABC$", conceptKeys: ["angle::\\angle $1"] },
        { latex: "\\measuredangle ABC", wrapped: "$\\measuredangle ABC$", label: "有向角", conceptKeys: ["angle::\\measuredangle $1"] }
      ],
      activeIndex: 0,
      rawBuffer: "角ABC",
      callbacks: {
        onSelectCandidate: (i) => (selected = i),
        onRevert: () => (reverted = true)
      }
    });

    const el = pop.getElement()!;
    expect(el.querySelectorAll(".mf-candidate-chip").length).toBe(2);
    expect(el.querySelector(".mf-candidate-divider")).not.toBeNull();
    const revertBtn = el.querySelector<HTMLButtonElement>(".mf-revert-chip")!;
    expect(revertBtn).not.toBeNull();
    expect(revertBtn.querySelector(".mf-revert-raw")?.textContent).toBe("角ABC");
    expect(revertBtn.querySelector(".mf-revert-kbd")?.textContent).toBe("⌫");

    // Click second math chip
    const secondChip = el.querySelectorAll<HTMLButtonElement>(".mf-candidate-chip")[1];
    secondChip.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(selected).toBe(1);

    // Click revert chip
    revertBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(reverted).toBe(true);
    pop.hide();
  });

  it("cycles candidates via command, supports mid-word/selection/committed LaTeX, never steals digits, and reverts with Backspace", async () => {
    const { view, cleanup } = createEditor("");
    try {
      typeText(view, "角ABC");
      await flushMicrotasks();
      expect(view.state.doc.toString()).toBe("$\\angle ABC$");

      // Trigger convert-or-cycle command -> cycles to directed angle \measuredangle ABC and opens popover
      dispatchConvertOrCycle(view, false);
      await new Promise((r) => setTimeout(r, 30));
      expect(view.state.doc.toString()).toBe("$\\measuredangle ABC$");
      expect(document.querySelector(".mf-candidate-popover")).not.toBeNull();
      expect(document.querySelector(".mf-revert-chip .mf-revert-raw")?.textContent).toBe("角ABC");

      // Press Backspace while popover is open -> immediately reverts to raw text!
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Backspace",
          code: "Backspace",
          bubbles: true,
          cancelable: true
        })
      );
      expect(view.state.doc.toString()).toBe("角ABC");
      expect(document.querySelector(".mf-candidate-popover")).toBeNull();

      // Digit keys are never hijacked: typing 1 after 角 stays live & produces \angle 1
      const { view: v2, cleanup: c2 } = createEditor("");
      try {
        typeText(v2, "角");
        await flushMicrotasks();
        typeText(v2, "1");
        await flushMicrotasks();
        expect(v2.state.doc.toString()).toBe("$\\angle 1$");
      } finally {
        c2();
      }

      // Mid-word cursor: cursor in the middle of "a/b" (pos 1) converts entire "a/b"
      const { view: v3, cleanup: c3 } = createEditor("a/b");
      try {
        v3.dispatch({ selection: { anchor: 1 } });
        dispatchConvertOrCycle(v3, false);
        await new Promise((r) => setTimeout(r, 30));
        expect(v3.state.doc.toString()).toBe("$\\frac{a}{b}$");
      } finally {
        c3();
      }

      // Already-committed formula: clicking back onto "$\angle ABC$" and triggering command cycles to \measuredangle ABC!
      const { view: v4, cleanup: c4 } = createEditor("$\\angle ABC$");
      try {
        v4.dispatch({ selection: { anchor: 5 } });
        dispatchConvertOrCycle(v4, false);
        await new Promise((r) => setTimeout(r, 30));
        expect(v4.state.doc.toString()).toBe("$\\measuredangle ABC$");
      } finally {
        c4();
      }
    } finally {
      cleanup();
    }
  });
});

describe("Inline Exact Arithmetic Calculator", () => {
  it("evaluates exact integers, BigInt powers, and simplified fractions", () => {
    expect(evaluateArithmetic("17 * 24")).toEqual({
      exact: "408",
      decimal: "408",
      isExactFraction: false
    });
    expect(evaluateArithmetic("3/7 + 5/14")).toEqual({
      exact: "11/14",
      decimal: "0.7857142857",
      isExactFraction: true
    });
    expect(evaluateArithmetic("2^20 - 1")?.exact).toBe("1048575");
    expect(evaluateArithmetic("(12 + 8) / 4 * 3")?.exact).toBe("15");
  });

  it("never triggers on algebraic variables, relations, or dates", () => {
    expect(extractArithmeticBeforeEquals("x + 1 =", 7)).toBeNull();
    expect(extractArithmeticBeforeEquals("a <= ", 4)).toBeNull();
    expect(extractArithmeticBeforeEquals("2026/12/31=", 11)).toBeNull();
    expect(evaluateArithmetic("x + 1")).toBeNull();
  });

  it("shows ghost widget in CM6 after typing =, toggles format with Alt+=, and accepts with Tab", () => {
    const { view, cleanup } = createEditor("");
    try {
      typeText(view, "3/7 + 5/14 =");
      const ghost = view.dom.querySelector(".mf-calc-ghost");
      expect(ghost).not.toBeNull();
      expect(ghost?.textContent?.trim()).toBe("11/14");

      // Toggle to decimal with Alt+=
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "=",
          code: "Equal",
          altKey: true,
          bubbles: true,
          cancelable: true
        })
      );
      expect(view.dom.querySelector(".mf-calc-ghost")?.textContent?.trim()).toBe("0.7857142857");

      // Toggle back to exact fraction and accept with Tab
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "=",
          code: "Equal",
          altKey: true,
          bubbles: true,
          cancelable: true
        })
      );
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          code: "Tab",
          bubbles: true,
          cancelable: true
        })
      );
      expect(view.state.doc.toString()).toBe("3/7 + 5/14 = 11/14");
    } finally {
      cleanup();
    }
  });
});
