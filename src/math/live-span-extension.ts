import { Extension, Prec, StateEffect, StateField, Transaction } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, ViewUpdate, keymap } from "@codemirror/view";
import { MathFlowSettings } from "../settings-types";
import { MathConcept, buildConceptRegistry } from "./concepts";
import {
  CandidateOption,
  findLatexCandidatesForExisting,
  findMathCandidateAroundCursor,
  findMathCandidateAtCursor,
  parseMathFragment
} from "./parser";
import { AdaptiveRanker } from "./ranker";
import { findExistingDollarSpan, isExemptPosition, isStandaloneLine } from "./segmenter";
import { CandidatePopover, MathRendererFn } from "./candidate-popover";

export type LiveSpanStatus = "converted" | "convertible";

export interface LiveSpanState {
  spanId: number;
  from: number;
  to: number;
  rawBuffer: string;
  candidates: CandidateOption[];
  activeIndex: number;
  status: LiveSpanStatus;
  popoverOpen: boolean;
  wasAutoTriggered: boolean;
  /** True only on initial creation (drives 260ms left-to-right enter animation; false during live resize) */
  isFreshEnter: boolean;
}

export const setLiveSpanEffect = StateEffect.define<LiveSpanState | null>();
export const internalMathTx = StateEffect.define<boolean>();
export const triggerConvertCommandEffect = StateEffect.define<{ reverse: boolean }>();

let nextSpanId = 1;

/**
 * Triggers conversion / candidate cycling on the given CodeMirror EditorView.
 * Invoked by Obsidian's native HotkeyManager commands (`math-flow:convert-or-cycle` & `math-flow:cycle-prev`).
 */
export function dispatchConvertOrCycle(view: EditorView, reverse = false): void {
  view.dispatch({
    effects: triggerConvertCommandEffect.of({ reverse })
  });
}

export interface LiveSpanDeps {
  getSettings: () => MathFlowSettings;
  ranker: AdaptiveRanker;
  renderMathFn?: MathRendererFn;
}

function getConcepts(settings: MathFlowSettings): MathConcept[] {
  return buildConceptRegistry(settings.customAliases);
}

/**
 * Checks whether newly inserted text can legally extend a live math span buffer
 * (e.g., "三角形" + "ABC", "<=" + ">", "x^2" + "n").
 */
function canExtendLiveBuffer(inserted: string): boolean {
  if (!inserted || inserted.length > 16) return false;
  if (/[\n\r\t，。；：？！,.?!;{}\[\]]/.test(inserted)) return false;
  return true;
}

export function createLiveSpanExtension(deps: LiveSpanDeps): Extension {
  const popover = new CandidatePopover(deps.renderMathFn);

  const liveSpanField = StateField.define<LiveSpanState | null>({
    create: () => null,
    update(value, tr) {
      for (const eff of tr.effects) {
        if (eff.is(setLiveSpanEffect)) {
          return eff.value;
        }
      }
      if (!value) return null;

      // Map span positions through external document changes
      let from = tr.changes.mapPos(value.from, 1);
      let to = tr.changes.mapPos(value.to, -1);
      if (to < from) return null;

      // If cursor moved completely outside [from, to], commit and clear the span
      const sel = tr.state.selection.main;
      if (!sel.empty || sel.head < from || sel.head > to) {
        return null;
      }

      if (tr.docChanged) {
        // An internal transaction already updated the field via effect; otherwise keep mapped bounds
        return { ...value, from, to, isFreshEnter: false };
      }

      return { ...value, from, to };
    }
  });

  // Render the MathLens-ported 2.25px rounded underline using CSS ::after on a mark decoration
  const underlineDeco = EditorView.decorations.compute([liveSpanField], (state) => {
    const span = state.field(liveSpanField);
    if (!span || span.from >= span.to) return Decoration.none;
    const settings = deps.getSettings();
    if (span.status === "convertible" && !settings.showConvertibleUnderline) {
      return Decoration.none;
    }

    const classes = [
      "mf-span",
      span.status === "converted" ? "mf-span-converted" : "mf-span-convertible",
      span.isFreshEnter ? "mf-span-enter" : "mf-span-steady"
    ].join(" ");

    return Decoration.set([
      Decoration.mark({
        class: classes,
        attributes: {
          "data-mf-span-id": String(span.spanId)
        }
      }).range(span.from, span.to)
    ]);
  });

  function applyCandidateAtIndex(
    view: EditorView,
    span: LiveSpanState,
    nextIdx: number,
    openPopover: boolean
  ): void {
    const clampedIdx = ((nextIdx % span.candidates.length) + span.candidates.length) % span.candidates.length;
    const chosen = span.candidates[clampedIdx];
    const replacement = chosen.wrapped;
    const newTo = span.from + replacement.length;

    const nextSpan: LiveSpanState = {
      ...span,
      to: newTo,
      activeIndex: clampedIdx,
      status: "converted",
      popoverOpen: openPopover,
      isFreshEnter: span.status === "convertible"
    };

    view.dispatch({
      changes: { from: span.from, to: span.to, insert: replacement },
      selection: { anchor: newTo },
      effects: [internalMathTx.of(true), setLiveSpanEffect.of(nextSpan)]
    });
  }

  function revertSpanToRaw(view: EditorView, span: LiveSpanState): void {
    const settings = deps.getSettings();
    if (span.wasAutoTriggered) {
      deps.ranker.recordRevert(span.rawBuffer, settings.enableAdaptiveLearning);
    }
    const raw = span.rawBuffer;
    const newTo = span.from + raw.length;
    popover.hide();

    // After reverting, leave a passive convertible hint span (not auto-triggered) so user can re-convert with Alt+Space if desired
    const hintSpan: LiveSpanState | null =
      span.candidates.length > 0
        ? {
            spanId: nextSpanId++,
            from: span.from,
            to: newTo,
            rawBuffer: raw,
            candidates: span.candidates,
            activeIndex: 0,
            status: "convertible",
            popoverOpen: false,
            wasAutoTriggered: false,
            isFreshEnter: true
          }
        : null;

    view.dispatch({
      changes: { from: span.from, to: span.to, insert: raw },
      selection: { anchor: newTo },
      effects: [internalMathTx.of(true), setLiveSpanEffect.of(hintSpan)]
    });
  }

  function commitSpan(view: EditorView, span: LiveSpanState): void {
    const settings = deps.getSettings();
    if (span.status === "converted" && span.popoverOpen) {
      const chosen = span.candidates[span.activeIndex];
      if (chosen) {
        deps.ranker.recordSelection(chosen, span.candidates, settings.enableAdaptiveLearning);
      }
    }
    popover.hide();
    view.dispatch({
      effects: [internalMathTx.of(true), setLiveSpanEffect.of(null)]
    });
  }

  function syncPopover(view: EditorView): void {
    const span = view.state.field(liveSpanField);
    if (!span || !span.popoverOpen || span.candidates.length === 0) {
      popover.hide();
      return;
    }

    // Idiomatic CM6 layout read: never call coordsAtPos synchronously inside ViewPlugin.update!
    view.requestMeasure({
      read(v) {
        const current = v.state.field(liveSpanField);
        if (!current || !current.popoverOpen) return null;
        let coords = v.coordsAtPos(current.from);
        if (!coords) {
          const mark = v.dom.querySelector<HTMLElement>(".mf-span");
          const rect = mark?.getBoundingClientRect() ?? v.dom.getBoundingClientRect();
          coords = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        }
        return { coords, span: current };
      },
      write(measured, v) {
        if (!measured) {
          popover.hide();
          return;
        }
        const { coords, span: current } = measured;
        popover.show({
          anchorRect: { left: coords.left, bottom: coords.bottom, top: coords.top },
          candidates: current.candidates,
          activeIndex: current.activeIndex,
          rawBuffer: current.rawBuffer,
          callbacks: {
            onSelectCandidate: (idx) => {
              const latest = v.state.field(liveSpanField);
              if (!latest) return;
              applyCandidateAtIndex(v, latest, idx, false);
              const chosen = latest.candidates[idx];
              if (chosen) {
                deps.ranker.recordSelection(
                  chosen,
                  latest.candidates,
                  deps.getSettings().enableAdaptiveLearning
                );
              }
              popover.hide();
              v.focus();
            },
            onRevert: () => {
              const latest = v.state.field(liveSpanField);
              if (!latest) return;
              revertSpanToRaw(v, latest);
              v.focus();
            }
          }
        });
      }
    });
  }

  /**
   * Triggers conversion / candidate cycling at the current cursor or selection.
   * Supports:
   * - Active live span (convertible -> convert & open popover; converted -> cycle & open popover)
   * - Non-empty text selection (e.g. user highlighted `a+b/c`)
   * - Existing committed `$...$` or `$$...$$` formula (reverse-matches sibling LaTeX candidates!)
   * - Plain text anywhere around cursor (start, middle, or end of word, even in `off` mode!)
   */
  function triggerConvertOrCycle(view: EditorView, reverse = false): boolean {
    if (view.composing) return false;
    const settings = deps.getSettings();
    const sel = view.state.selection.main;
    const concepts = getConcepts(settings);

    // Case 0: Non-empty selection -> parse selected text directly!
    if (!sel.empty) {
      const selected = view.state.sliceDoc(sel.from, sel.to);
      const line = view.state.doc.lineAt(sel.from);
      const standalone =
        sel.to <= line.to && isStandaloneLine(line.text, sel.from - line.from, sel.to - line.from);
      const parsed = parseMathFragment(selected, concepts, { standaloneLine: standalone });
      if (!parsed) return false;
      const ranked = deps.ranker.rankCandidates(parsed.candidates, settings.enableAdaptiveLearning);
      const span: LiveSpanState = {
        spanId: nextSpanId++,
        from: sel.from,
        to: sel.to,
        rawBuffer: parsed.raw,
        candidates: ranked,
        activeIndex: 0,
        status: "convertible",
        popoverOpen: false,
        wasAutoTriggered: false,
        isFreshEnter: true
      };
      applyCandidateAtIndex(view, span, 0, true);
      return true;
    }

    const existing = view.state.field(liveSpanField);
    if (existing && sel.head >= existing.from && sel.head <= existing.to) {
      if (existing.status === "convertible") {
        applyCandidateAtIndex(view, existing, 0, true);
        return true;
      }
      const step = reverse ? -1 : 1;
      const nextIdx = existing.popoverOpen
        ? existing.activeIndex + step
        : existing.candidates.length > 1
          ? existing.activeIndex + step
          : existing.activeIndex;
      applyCandidateAtIndex(view, existing, nextIdx, true);
      return true;
    }

    // No live span yet: inspect cursor position (supports both plain text and existing $...$)
    const pos = sel.head;
    const docText = view.state.doc.toString();
    if (isExemptPosition(docText, pos)) return false;

    const line = view.state.doc.lineAt(pos);
    const col = pos - line.from;

    // Case A: Cursor is inside or adjacent to an existing $...$ or $$...$$ span
    const dollarSpan = findExistingDollarSpan(line.text, col);
    if (dollarSpan) {
      const standalone = isStandaloneLine(line.text, dollarSpan.from, dollarSpan.to);
      const rev = findLatexCandidatesForExisting(dollarSpan.inner, concepts, {
        standaloneLine: standalone,
        currentDisplay: dollarSpan.display
      });
      const step = reverse ? -1 : 1;
      const nextIdx =
        rev.candidates.length > 1
          ? ((rev.activeIndex + step) % rev.candidates.length + rev.candidates.length) %
            rev.candidates.length
          : 0;

      const span: LiveSpanState = {
        spanId: nextSpanId++,
        from: line.from + dollarSpan.from,
        to: line.from + dollarSpan.to,
        rawBuffer: rev.rawFallback,
        candidates: rev.candidates,
        activeIndex: rev.activeIndex,
        status: "converted",
        popoverOpen: true,
        wasAutoTriggered: false,
        isFreshEnter: true
      };
      applyCandidateAtIndex(view, span, nextIdx, true);
      return true;
    }

    // Case B: Plain text candidate around cursor (start, middle, or end — works even in "off" mode!)
    const match = findMathCandidateAroundCursor(line.text, col, concepts);
    if (!match) return false;
    const ranked = deps.ranker.rankCandidates(match.candidates, settings.enableAdaptiveLearning);
    const newSpan: LiveSpanState = {
      spanId: nextSpanId++,
      from: line.from + match.from,
      to: line.from + match.to,
      rawBuffer: match.raw,
      candidates: ranked,
      activeIndex: 0,
      status: "convertible",
      popoverOpen: false,
      wasAutoTriggered: false,
      isFreshEnter: true
    };
    applyCandidateAtIndex(view, newSpan, 0, true);
    return true;
  }

  /**
   * Main ViewPlugin observing user input to perform:
   * 1. Live Span Extension (re-parsing rawBuffer + new input when typing at end of converted span)
   * 2. Zero-$ Automatic Conversion (respecting off / auto / aggressive + suppression memory)
   * 3. Convertible Hint Underline (45% opacity cue for medium-confidence tokens)
   * 4. Popover DOM lifecycle synchronization
   */
  const liveSpanPlugin = ViewPlugin.fromClass(
    class {
      private pendingMicrotask = false;
      private activeBarEl: HTMLDivElement | null = null;
      private activeBarSpanId: number | null = null;
      private lastUnderlineRect: { left: number; top: number; width: number } | null = null;

      constructor(readonly view: EditorView) {}

      private spawnRightExitBar(rect: { left: number; top: number; width: number }): void {
        if (typeof document === "undefined" || rect.width < 2) return;
        const bar = document.createElement("div");
        bar.className = "mf-underline-exit-bar";
        bar.style.left = `${rect.left}px`;
        bar.style.top = `${rect.top}px`;
        bar.style.width = `${rect.width}px`;
        document.body.appendChild(bar);
        const cleanup = () => bar.remove();
        bar.addEventListener("animationend", cleanup, { once: true });
        setTimeout(cleanup, 360);
      }

      private removeActiveBar(playExit: boolean): void {
        if (this.activeBarEl) {
          this.activeBarEl.remove();
          this.activeBarEl = null;
        }
        if (playExit && this.lastUnderlineRect) {
          this.spawnRightExitBar(this.lastUnderlineRect);
        }
        this.activeBarSpanId = null;
        this.lastUnderlineRect = null;
      }

      /**
       * Renders the MathLens-ported 2.25px rounded underline as a viewport overlay bar.
       * Works identically beneath BOTH plain convertible text AND Obsidian Live Preview
       * MathJax widgets (which replace raw $...$ text and would otherwise swallow CM6 marks).
       */
      private syncUnderlineBar(view: EditorView, span: LiveSpanState | null): void {
        const settings = deps.getSettings();
        if (
          !span ||
          span.from >= span.to ||
          (span.status === "convertible" && !settings.showConvertibleUnderline)
        ) {
          this.removeActiveBar(true);
          return;
        }

        view.requestMeasure({
          read: (v) => {
            const current = v.state.field(liveSpanField);
            if (!current || current.spanId !== span.spanId) return null;
            const cFrom = v.coordsAtPos(current.from);
            const cTo = v.coordsAtPos(current.to);
            if (cFrom && cTo && cTo.right > cFrom.left) {
              return {
                left: cFrom.left,
                top: Math.max(cFrom.bottom, cTo.bottom) + 1.5,
                width: Math.max(6, cTo.right - cFrom.left),
                span: current
              };
            }
            const markEl = v.dom.querySelector<HTMLElement>(".mf-span");
            if (markEl) {
              const r = markEl.getBoundingClientRect();
              if (r.width >= 2) {
                return { left: r.left, top: r.bottom + 1.5, width: r.width, span: current };
              }
            }
            return null;
          },
          write: (measured) => {
            if (!measured) return;
            const { left, top, width, span: current } = measured;
            const isNewSpan = this.activeBarSpanId !== current.spanId;
            if (!this.activeBarEl || isNewSpan) {
              this.activeBarEl?.remove();
              const bar = document.createElement("div");
              bar.className =
                "mf-underline-bar " +
                (current.status === "converted"
                  ? "mf-underline-bar-converted"
                  : "mf-underline-bar-convertible") +
                (current.isFreshEnter ? " mf-underline-bar-enter" : "");
              bar.dataset.mfSpanId = String(current.spanId);
              document.body.appendChild(bar);
              this.activeBarEl = bar;
              this.activeBarSpanId = current.spanId;
            } else {
              // Live resize without replaying enter animation
              this.activeBarEl.classList.remove("mf-underline-bar-enter");
              this.activeBarEl.classList.toggle(
                "mf-underline-bar-converted",
                current.status === "converted"
              );
              this.activeBarEl.classList.toggle(
                "mf-underline-bar-convertible",
                current.status === "convertible"
              );
            }
            this.activeBarEl.style.left = `${left}px`;
            this.activeBarEl.style.top = `${top}px`;
            this.activeBarEl.style.width = `${width}px`;
            this.lastUnderlineRect = { left, top, width };
          }
        });
      }

      update(update: ViewUpdate): void {
        // Handle native Obsidian command trigger dispatched via StateEffect
        for (const tr of update.transactions) {
          for (const eff of tr.effects) {
            if (eff.is(triggerConvertCommandEffect)) {
              const { reverse } = eff.value;
              queueMicrotask(() => triggerConvertOrCycle(update.view, reverse));
              return;
            }
          }
        }

        const prevField = update.startState.field(liveSpanField);
        const nextField = update.state.field(liveSpanField);

        if (nextField !== prevField || update.geometryChanged || update.viewportChanged) {
          this.syncUnderlineBar(update.view, nextField);
        }

        // Keep popover synced whenever state changes
        if (nextField !== prevField) {
          syncPopover(update.view);
        }

        if (update.view.composing) return;
        const isInternal = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(internalMathTx))
        );
        if (isInternal) return;

        if (!update.docChanged) {
          // If cursor moved onto a convertible hint in auto/off mode, show passive underline
          if (update.selectionSet) {
            this.scheduleInspect(update.view, null, null);
          }
          return;
        }

        // Only inspect single-cursor user text insertions
        const isUserInsert = update.transactions.some(
          (tr) => tr.isUserEvent("input.type") || tr.isUserEvent("input.paste")
        );
        if (!isUserInsert) return;

        let insertedText = "";
        update.changes.iterChanges((_fA, _tA, _fB, _tB, inserted) => {
          insertedText += inserted.toString();
        });
        if (!insertedText) return;

        const prevSpan = update.startState.field(liveSpanField);
        this.scheduleInspect(update.view, prevSpan, insertedText);
      }

      private scheduleInspect(
        view: EditorView,
        prevSpan: LiveSpanState | null,
        insertedText: string | null
      ): void {
        if (this.pendingMicrotask) return;
        this.pendingMicrotask = true;
        queueMicrotask(() => {
          this.pendingMicrotask = false;
          this.inspect(view, prevSpan, insertedText);
        });
      }

      private inspect(
        view: EditorView,
        prevSpan: LiveSpanState | null,
        insertedText: string | null
      ): void {
        if (view.composing) return;
        const settings = deps.getSettings();
        const sel = view.state.selection.main;
        if (!sel.empty) return;

        const pos = sel.head;
        const docText = view.state.doc.toString();
        if (isExemptPosition(docText, pos)) return;

        const concepts = getConcepts(settings);

        // --- 1. Live Span Extension (solves Premature Commit!) ---
        // If user typed right at the tail of an active converted live span,
        // merge rawBuffer + insertedText and re-parse in place!
        if (
          insertedText &&
          prevSpan &&
          prevSpan.status === "converted" &&
          canExtendLiveBuffer(insertedText) &&
          pos === prevSpan.to + insertedText.length
        ) {
          // If popover was open and user started typing, commit preference first
          if (prevSpan.popoverOpen) {
            const chosen = prevSpan.candidates[prevSpan.activeIndex];
            if (chosen) {
              deps.ranker.recordSelection(chosen, prevSpan.candidates, settings.enableAdaptiveLearning);
            }
          }

          const combinedRaw = prevSpan.rawBuffer + insertedText;
          const line = view.state.doc.lineAt(pos);
          const standalone = isStandaloneLine(
            line.text,
            prevSpan.from - line.from,
            pos - line.from
          );
          const reparsed = parseMathFragment(combinedRaw, concepts, { standaloneLine: standalone });
          if (reparsed) {
            const ranked = deps.ranker.rankCandidates(
              reparsed.candidates,
              settings.enableAdaptiveLearning
            );
            const best = ranked[0];
            const newTo = prevSpan.from + best.wrapped.length;
            const extendedSpan: LiveSpanState = {
              spanId: prevSpan.spanId, // preserve spanId so enter animation does NOT replay!
              from: prevSpan.from,
              to: newTo,
              rawBuffer: combinedRaw,
              candidates: ranked,
              activeIndex: 0,
              status: "converted",
              popoverOpen: false,
              wasAutoTriggered: prevSpan.wasAutoTriggered,
              isFreshEnter: false
            };
            view.dispatch({
              changes: { from: prevSpan.from, to: pos, insert: best.wrapped },
              selection: { anchor: newTo },
              effects: [internalMathTx.of(true), setLiveSpanEffect.of(extendedSpan)]
            });
            return;
          } else {
            // Typed prose/non-math after converted span -> cleanly commit and leave
            view.dispatch({
              effects: [internalMathTx.of(true), setLiveSpanEffect.of(null)]
            });
            return;
          }
        }

        // --- 2. Fresh Math Candidate Detection at Cursor (Zero-$!) ---
        const line = view.state.doc.lineAt(pos);
        const col = pos - line.from;

        // Don't re-wrap if already inside an existing $...$ span
        if (findExistingDollarSpan(line.text, col)) return;

        const match = findMathCandidateAtCursor(line.text, col, concepts);
        if (!match) {
          if (view.state.field(liveSpanField)?.status === "convertible") {
            view.dispatch({ effects: [internalMathTx.of(true), setLiveSpanEffect.of(null)] });
          }
          return;
        }

        const ranked = deps.ranker.rankCandidates(match.candidates, settings.enableAdaptiveLearning);
        const suppressed = deps.ranker.isSuppressed(match.raw, settings.enableAdaptiveLearning);

        const shouldAutoConvert =
          insertedText !== null &&
          !suppressed &&
          ((settings.conversionMode === "auto" && match.triggerLevel === "auto") ||
            settings.conversionMode === "aggressive");

        const absFrom = line.from + match.from;
        const absTo = line.from + match.to;

        if (shouldAutoConvert) {
          const best = ranked[0];
          const newTo = absFrom + best.wrapped.length;
          const span: LiveSpanState = {
            spanId: nextSpanId++,
            from: absFrom,
            to: newTo,
            rawBuffer: match.raw,
            candidates: ranked,
            activeIndex: 0,
            status: "converted",
            popoverOpen: false,
            wasAutoTriggered: true,
            isFreshEnter: true
          };
          view.dispatch({
            changes: { from: absFrom, to: absTo, insert: best.wrapped },
            selection: { anchor: newTo },
            effects: [internalMathTx.of(true), setLiveSpanEffect.of(span)]
          });
        } else if (settings.showConvertibleUnderline) {
          // Medium-confidence or suppressed or Off mode: show subtle 45% convertible underline
          const current = view.state.field(liveSpanField);
          if (
            current &&
            current.status === "convertible" &&
            current.from === absFrom &&
            current.to === absTo
          ) {
            return;
          }
          const hintSpan: LiveSpanState = {
            spanId: nextSpanId++,
            from: absFrom,
            to: absTo,
            rawBuffer: match.raw,
            candidates: ranked,
            activeIndex: 0,
            status: "convertible",
            popoverOpen: false,
            wasAutoTriggered: false,
            isFreshEnter: true
          };
          view.dispatch({
            effects: [internalMathTx.of(true), setLiveSpanEffect.of(hintSpan)]
          });
        }
      }

      destroy(): void {
        this.removeActiveBar(false);
        popover.hide();
      }
    }
  );

  // Blur cleanup on tab switch (conversion shortcut itself is registered as a real Obsidian Hotkey Command)
  const domKeyHandler = EditorView.domEventHandlers({
    blur(_event, view) {
      const span = view.state.field(liveSpanField);
      if (span) {
        popover.hide();
        view.dispatch({
          effects: [internalMathTx.of(true), setLiveSpanEffect.of(null)]
        });
      }
      return false;
    }
  });

  const liveKeymap = Prec.highest(
    keymap.of([
      {
        key: "Backspace",
        run(view) {
          if (view.composing) return false;
          const span = view.state.field(liveSpanField);
          if (!span || span.status !== "converted") return false;
          const sel = view.state.selection.main;
          // Trigger instant revert if popover is open OR cursor is at tail of freshly converted live span
          if (span.popoverOpen || (sel.empty && sel.head === span.to && span.wasAutoTriggered)) {
            revertSpanToRaw(view, span);
            return true;
          }
          return false;
        }
      },
      {
        key: "ArrowRight",
        run(view) {
          const span = view.state.field(liveSpanField);
          if (!span || !span.popoverOpen) return false;
          applyCandidateAtIndex(view, span, span.activeIndex + 1, true);
          return true;
        }
      },
      {
        key: "ArrowLeft",
        run(view) {
          const span = view.state.field(liveSpanField);
          if (!span || !span.popoverOpen) return false;
          applyCandidateAtIndex(view, span, span.activeIndex - 1, true);
          return true;
        }
      },
      {
        key: "Enter",
        run(view) {
          const span = view.state.field(liveSpanField);
          if (!span || !span.popoverOpen) return false;
          commitSpan(view, span);
          return true;
        }
      },
      {
        key: "Escape",
        run(view) {
          const span = view.state.field(liveSpanField);
          if (!span || !span.popoverOpen) return false;
          commitSpan(view, span);
          return true;
        }
      }
    ])
  );

  return [liveSpanField, underlineDeco, liveSpanPlugin, domKeyHandler, liveKeymap];
}
