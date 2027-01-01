import { Extension, Prec, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap } from "@codemirror/view";
import { CalcFormat, MathFlowSettings } from "../settings-types";
import { isExemptPosition } from "./segmenter";

export interface EvalResult {
  exact: string;
  decimal: string;
  isExactFraction: boolean;
}

class Rational {
  readonly num: bigint;
  readonly den: bigint;

  constructor(num: bigint, den = 1n) {
    if (den === 0n) throw new Error("Division by zero");
    if (den < 0n) {
      num = -num;
      den = -den;
    }
    const g = bigGcd(num < 0n ? -num : num, den);
    this.num = num / g;
    this.den = den / g;
  }

  static fromDecimalString(s: string): Rational {
    const dot = s.indexOf(".");
    if (dot === -1) return new Rational(BigInt(s), 1n);
    const fracLen = s.length - dot - 1;
    const digits = s.slice(0, dot) + s.slice(dot + 1);
    return new Rational(BigInt(digits), 10n ** BigInt(fracLen));
  }

  add(o: Rational): Rational {
    return new Rational(this.num * o.den + o.num * this.den, this.den * o.den);
  }
  sub(o: Rational): Rational {
    return new Rational(this.num * o.den - o.num * this.den, this.den * o.den);
  }
  mul(o: Rational): Rational {
    return new Rational(this.num * o.num, this.den * o.den);
  }
  div(o: Rational): Rational {
    if (o.num === 0n) throw new Error("Division by zero");
    return new Rational(this.num * o.den, this.den * o.num);
  }
  pow(exp: Rational): Rational | null {
    if (exp.den !== 1n) return null;
    const n = Number(exp.num);
    if (!Number.isSafeInteger(n) || Math.abs(n) > 200) return null;
    if (n === 0) return new Rational(1n, 1n);
    if (n > 0) {
      return new Rational(this.num ** BigInt(n), this.den ** BigInt(n));
    }
    if (this.num === 0n) throw new Error("Division by zero");
    const pos = BigInt(-n);
    return new Rational(this.den ** pos, this.num ** pos);
  }
  neg(): Rational {
    return new Rational(-this.num, this.den);
  }
  toNumber(): number {
    return Number(this.num) / Number(this.den);
  }
  formatExact(): string {
    return this.den === 1n ? this.num.toString() : `${this.num}/${this.den}`;
  }
}

function bigGcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a === 0n ? 1n : a;
}

type CalcVal = { kind: "rational"; r: Rational } | { kind: "float"; f: number };

function toFloat(v: CalcVal): number {
  return v.kind === "rational" ? v.r.toNumber() : v.f;
}

function formatFloat(n: number): string {
  if (!Number.isFinite(n)) throw new Error("Non-finite");
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  return Number(n.toPrecision(10)).toString();
}

/**
 * Evaluates a pure numeric arithmetic expression (+ - * / ^ parens, numbers, pi).
 * Returns null if the expression contains non-numeric variables or has no operator.
 */
export function evaluateArithmetic(expr: string): EvalResult | null {
  const cleaned = expr.trim();
  if (!cleaned) return null;
  // Must contain at least one arithmetic operator so bare numbers like "5=" don't fire
  if (!/[+\-*/^]/.test(cleaned)) return null;
  // Reject anything other than digits, whitespace, parens, dot, operators, and "pi"
  const strippedPi = cleaned.replace(/\bpi\b/gi, "1");
  if (!/^[0-9.\s+\-*/^()]+$/.test(strippedPi)) return null;

  type CTok = { type: "num" | "pi" | "op" | "lp" | "rp"; text: string };
  const tokens: CTok[] = [];
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const start = i;
      let dotCount = 0;
      while (i < cleaned.length && /[0-9.]/.test(cleaned[i])) {
        if (cleaned[i] === ".") dotCount++;
        i++;
      }
      if (dotCount > 1) return null;
      tokens.push({ type: "num", text: cleaned.slice(start, i) });
      continue;
    }
    if (cleaned.slice(i, i + 2).toLowerCase() === "pi" && !/[A-Za-z]/.test(cleaned[i + 2] ?? "")) {
      tokens.push({ type: "pi", text: "pi" });
      i += 2;
      continue;
    }
    if ("+-*/^".includes(ch)) {
      tokens.push({ type: "op", text: ch });
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lp", text: ch });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rp", text: ch });
      i++;
      continue;
    }
    return null;
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseAdd(): CalcVal {
    let left = parseMul();
    let next = peek();
    while (next && next.type === "op" && (next.text === "+" || next.text === "-")) {
      const op = consume().text;
      const right = parseMul();
      if (left.kind === "rational" && right.kind === "rational") {
        left = { kind: "rational", r: op === "+" ? left.r.add(right.r) : left.r.sub(right.r) };
      } else {
        left = { kind: "float", f: op === "+" ? toFloat(left) + toFloat(right) : toFloat(left) - toFloat(right) };
      }
      next = peek();
    }
    return left;
  }

  function parseMul(): CalcVal {
    let left = parsePow();
    let next = peek();
    while (next && next.type === "op" && (next.text === "*" || next.text === "/")) {
      const op = consume().text;
      const right = parsePow();
      if (left.kind === "rational" && right.kind === "rational") {
        left = { kind: "rational", r: op === "*" ? left.r.mul(right.r) : left.r.div(right.r) };
      } else {
        const rv = toFloat(right);
        if (op === "/" && rv === 0) throw new Error("Division by zero");
        left = { kind: "float", f: op === "*" ? toFloat(left) * rv : toFloat(left) / rv };
      }
      next = peek();
    }
    return left;
  }

  function parsePow(): CalcVal {
    let left = parseUnary();
    const next = peek();
    if (next && next.type === "op" && next.text === "^") {
      consume();
      const right = parsePow(); // right-associative
      if (left.kind === "rational" && right.kind === "rational") {
        const res = left.r.pow(right.r);
        if (res) return { kind: "rational", r: res };
      }
      return { kind: "float", f: Math.pow(toFloat(left), toFloat(right)) };
    }
    return left;
  }

  function parseUnary(): CalcVal {
    const next = peek();
    if (next && next.type === "op" && (next.text === "+" || next.text === "-")) {
      const op = consume().text;
      const v = parseUnary();
      if (op === "+") return v;
      return v.kind === "rational" ? { kind: "rational", r: v.r.neg() } : { kind: "float", f: -v.f };
    }
    return parsePrimary();
  }

  function parsePrimary(): CalcVal {
    const t = peek();
    if (!t) throw new Error("Unexpected end");
    if (t.type === "num") {
      consume();
      return { kind: "rational", r: Rational.fromDecimalString(t.text) };
    }
    if (t.type === "pi") {
      consume();
      return { kind: "float", f: Math.PI };
    }
    if (t.type === "lp") {
      consume();
      const inner = parseAdd();
      if (peek()?.type !== "rp") throw new Error("Unclosed paren");
      consume();
      return inner;
    }
    throw new Error("Unexpected token");
  }

  try {
    const val = parseAdd();
    if (pos !== tokens.length) return null;
    if (val.kind === "rational") {
      const exact = val.r.formatExact();
      const decimal = formatFloat(val.r.toNumber());
      return { exact, decimal, isExactFraction: val.r.den !== 1n };
    }
    const dec = formatFloat(val.f);
    return { exact: dec, decimal: dec, isExactFraction: false };
  } catch {
    return null;
  }
}

/**
 * Extracts a pure arithmetic expression immediately before a trailing '=' at `cursorCol`.
 */
export function extractArithmeticBeforeEquals(line: string, cursorCol: number): string | null {
  if (cursorCol < 2 || line[cursorCol - 1] !== "=") return null;
  // Exclude <=, >=, !=, ==, =>
  const prevChar = line[cursorCol - 2];
  if (prevChar && "<>=!:".includes(prevChar)) return null;
  if (line[cursorCol] === "=" || line[cursorCol] === ">") return null;

  const beforeEq = line.slice(0, cursorCol - 1).trimEnd();
  if (!beforeEq) return null;

  // Walk backward over valid pure-arithmetic characters
  let start = beforeEq.length;
  while (start > 0) {
    const ch = beforeEq[start - 1];
    if (/[0-9.\s+\-*/^()pPiI]/.test(ch)) {
      start--;
    } else {
      break;
    }
  }
  const candidate = beforeEq.slice(start).trim();
  if (!candidate) return null;
  // Do not match if preceded directly by an identifier letter (e.g. "x + 1 =")
  if (start > 0 && /[A-Za-z_]/.test(beforeEq[start - 1])) return null;
  // Reject calendar date fragments like 2026/12/31
  if (/^\d{4}[/-]\d{1,2}[/-]\d{1,2}$/.test(candidate)) return null;
  return candidate;
}

interface CalcGhostState {
  pos: number;
  result: EvalResult;
  format: CalcFormat;
}

const setCalcGhostEffect = StateEffect.define<CalcGhostState | null>();

class CalcGhostWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly toggleable: boolean,
    readonly onToggle: () => void
  ) {
    super();
  }

  eq(other: CalcGhostWidget): boolean {
    return this.text === other.text && this.toggleable === other.toggleable;
  }

  toDOM(): HTMLElement {
    const span = createSpan({
      cls: "mf-calc-ghost",
      text: ` ${this.text}`,
      attr: {
        title: this.toggleable ? "按 Tab 寫入；點擊或按 ⌥+= 切換分數/小數" : "按 Tab 寫入結果"
      }
    });
    span.addEventListener("mousedown", (e) => {
      e.preventDefault();
      if (this.toggleable) this.onToggle();
    });
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

export function createInlineCalcExtension(getSettings: () => MathFlowSettings): Extension {
  const calcStateField = StateField.define<CalcGhostState | null>({
    create: () => null,
    update(value, tr) {
      for (const eff of tr.effects) {
        if (eff.is(setCalcGhostEffect)) return eff.value;
      }
      if (!tr.docChanged && !tr.selection) return value;

      const settings = getSettings();
      if (!settings.enableInlineCalc) return null;

      const sel = tr.state.selection.main;
      if (!sel.empty) return null;

      const pos = sel.head;
      const line = tr.state.doc.lineAt(pos);
      const col = pos - line.from;
      const docText = tr.state.doc.toString();
      if (isExemptPosition(docText, pos)) return null;

      const expr = extractArithmeticBeforeEquals(line.text, col);
      if (!expr) return null;

      const evalRes = evaluateArithmetic(expr);
      if (!evalRes) return null;

      return {
        pos,
        result: evalRes,
        format: value && value.pos === pos ? value.format : settings.defaultCalcFormat
      };
    }
  });

  const calcDeco = EditorView.decorations.compute([calcStateField], (state) => {
    const ghost = state.field(calcStateField);
    if (!ghost) return Decoration.none;
    const display = ghost.format === "fraction" ? ghost.result.exact : ghost.result.decimal;
    const widget = Decoration.widget({
      widget: new CalcGhostWidget(display, ghost.result.isExactFraction, () => {
        // Click toggle handled via DOM event dispatch below
      }),
      side: 1
    });
    return Decoration.set([widget.range(ghost.pos)]);
  });

  const toggleClickHandler = EditorView.domEventHandlers({
    mousedown(event, view) {
      const target = event.target as HTMLElement | null;
      if (!target?.classList?.contains("mf-calc-ghost")) return false;
      const ghost = view.state.field(calcStateField);
      if (!ghost || !ghost.result.isExactFraction) return false;
      event.preventDefault();
      view.dispatch({
        effects: setCalcGhostEffect.of({
          ...ghost,
          format: ghost.format === "fraction" ? "decimal" : "fraction"
        })
      });
      return true;
    }
  });

  const calcKeymap = Prec.highest(
    keymap.of([
      {
        key: "Tab",
        run(view) {
          if (view.composing) return false;
          const ghost = view.state.field(calcStateField);
          if (!ghost) return false;
          const text = ghost.format === "fraction" ? ghost.result.exact : ghost.result.decimal;
          const insert = ` ${text}`;
          view.dispatch({
            changes: { from: ghost.pos, to: ghost.pos, insert },
            selection: { anchor: ghost.pos + insert.length },
            effects: setCalcGhostEffect.of(null)
          });
          return true;
        }
      },
      {
        key: "Alt-=",
        run(view) {
          if (view.composing) return false;
          const ghost = view.state.field(calcStateField);
          if (!ghost || !ghost.result.isExactFraction) return false;
          view.dispatch({
            effects: setCalcGhostEffect.of({
              ...ghost,
              format: ghost.format === "fraction" ? "decimal" : "fraction"
            })
          });
          return true;
        }
      }
    ])
  );

  return [calcStateField, calcDeco, toggleClickHandler, calcKeymap];
}
