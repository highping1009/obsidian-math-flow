import {
  BUILTIN_CONCEPTS,
  ConceptAlias,
  MathConcept,
  TriggerLevel
} from "./concepts";

export interface CandidateOption {
  /** Raw LaTeX expression without surrounding $...$ */
  latex: string;
  /** Full Markdown replacement ($...$ or $$...$$) */
  wrapped: string;
  /** Short 2-3 char micro-label shown only when disambiguating */
  label?: string;
  /** Keys used by Layer 3 adaptive ranker */
  conceptKeys: string[];
  display?: boolean;
}

export interface MathParseResult {
  raw: string;
  from: number;
  to: number;
  candidates: CandidateOption[];
  triggerLevel: TriggerLevel;
}

interface MatchedAlias {
  concept: MathConcept;
  alias: ConceptAlias;
  from: number;
  to: number;
}

type TokenKind =
  | "concept"
  | "ident"
  | "number"
  | "op"
  | "lparen"
  | "rparen"
  | "comma"
  | "space";

interface Token {
  kind: TokenKind;
  text: string;
  from: number;
  to: number;
  concept?: MathConcept;
  alias?: ConceptAlias;
}

const ASCII_LETTER = /[A-Za-z]/;
const GEOM_IDENT_RE = /^([A-Z](?:_[0-9A-Za-z]+|')*|[0-9]+)+/;
const PROSE_BREAK_RE = /[，。；：？！、,.?!;\n\r\t\[\]{}「」『』（）]/;

function isAsciiLetter(ch: string | undefined): boolean {
  return ch !== undefined && ASCII_LETTER.test(ch);
}

/**
 * Finds the longest matching concept alias at `index` in `text`,
 * respecting word boundaries for ASCII aliases so "sin" never splits into "s" + "in".
 */
function matchAliasAt(
  text: string,
  index: number,
  concepts: MathConcept[]
): MatchedAlias | null {
  let best: MatchedAlias | null = null;
  for (const concept of concepts) {
    for (const al of concept.aliases) {
      const len = al.text.length;
      if (index + len > text.length) continue;
      if (!text.startsWith(al.text, index)) continue;

      if (al.wordBoundary) {
        const prev = index > 0 ? text[index - 1] : undefined;
        const next = index + len < text.length ? text[index + len] : undefined;
        if (isAsciiLetter(prev) || isAsciiLetter(next)) continue;
      }

      if (!best || len > best.to - best.from) {
        best = { concept, alias: al, from: index, to: index + len };
      }
    }
  }
  return best;
}

/**
 * Tokenizes a math candidate substring using Maximal Munch.
 */
function tokenizeMath(input: string, concepts: MathConcept[]): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === " ") {
      const start = i;
      while (i < input.length && input[i] === " ") i++;
      tokens.push({ kind: "space", text: input.slice(start, i), from: start, to: i });
      continue;
    }

    const matched = matchAliasAt(input, i, concepts);
    if (matched) {
      tokens.push({
        kind: "concept",
        text: matched.alias.text,
        from: matched.from,
        to: matched.to,
        concept: matched.concept,
        alias: matched.alias
      });
      i = matched.to;
      continue;
    }

    if (ch === "(") {
      tokens.push({ kind: "lparen", text: ch, from: i, to: i + 1 });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", text: ch, from: i, to: i + 1 });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", text: ch, from: i, to: i + 1 });
      i++;
      continue;
    }
    if ("+-/^_=<>|'".includes(ch)) {
      tokens.push({ kind: "op", text: ch, from: i, to: i + 1 });
      i++;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < input.length && /[0-9.]/.test(input[i])) i++;
      tokens.push({ kind: "number", text: input.slice(start, i), from: start, to: i });
      continue;
    }

    if (/[A-Za-z]/.test(ch)) {
      const start = i;
      // Match single lowercase variable or uppercase geometry point sequence (e.g., ABC)
      // Stop if a registered concept alias starts ahead (e.g., x^2 or f(x)).
      if (/[A-Z]/.test(ch)) {
        while (i < input.length && /[A-Z]/.test(input[i])) {
          if (i > start && matchAliasAt(input, i, concepts)) break;
          i++;
        }
      } else {
        // Check if this is an ordinary multi-letter English prose word (>= 2 lowercase letters)
        let end = i;
        while (end < input.length && /[a-z]/.test(input[end])) end++;
        const wordLen = end - i;
        if (wordLen >= 2) {
          // If it's a lowercase word not matched as a concept/function, check if it's a short
          // math product like "dx" / "xy" only when adjacent to math operators; otherwise reject prose.
          return null;
        }
        i++;
      }
      tokens.push({ kind: "ident", text: input.slice(start, i), from: start, to: i });
      continue;
    }

    // Any unrecognized CJK / prose character breaks math tokenization
    return null;
  }
  return tokens;
}

interface RenderVariant {
  latex: string;
  label?: string;
  conceptKeys: string[];
}

function stripOuterParens(latex: string): string {
  const trimmed = latex.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return trimmed;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "(") depth++;
    else if (trimmed[i] === ")") depth--;
    if (depth === 0 && i < trimmed.length - 1) return trimmed;
  }
  return trimmed.slice(1, -1).trim();
}

function combineVariants(
  left: RenderVariant[],
  right: RenderVariant[],
  combiner: (l: string, r: string) => { latex: string; label?: string }[],
  maxVariants = 6
): RenderVariant[] {
  const out: RenderVariant[] = [];
  const seen = new Set<string>();
  for (const lv of left) {
    for (const rv of right) {
      for (const piece of combiner(lv.latex, rv.latex)) {
        const key = piece.latex.trim();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          latex: key,
          label: piece.label ?? lv.label ?? rv.label,
          conceptKeys: [...lv.conceptKeys, ...rv.conceptKeys]
        });
        if (out.length >= maxVariants) return out;
      }
    }
  }
  return out;
}

/**
 * Layer 2: Lightweight Recursive-Descent / Precedence Parser (Mini-AST -> Top-K LaTeX Variants)
 */
class MiniMathParser {
  private pos = 0;
  private readonly tokens: Token[];
  public hasMathSignal = false;
  public autoTriggered = false;

  constructor(tokens: Token[]) {
    this.tokens = tokens.filter((t) => t.kind !== "space");
  }

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  private consume(): Token {
    return this.tokens[this.pos++];
  }

  parseAll(): RenderVariant[] | null {
    if (this.tokens.length === 0) return null;
    const res = this.parseRelation();
    if (!res || this.pos < this.tokens.length) return null;
    return res;
  }

  // Relations: =, <, >, <=, >=, !=, =>, <=>, ->, |->, 屬於, 垂直, 平行, 全等, 相似, 子集, 整除
  private parseRelation(): RenderVariant[] | null {
    let left = this.parseAdditive();
    if (!left) return null;

    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (tok.kind === "op" && (tok.text === "=" || tok.text === "<" || tok.text === ">" || tok.text === "|")) {
        this.consume();
        const right = this.parseAdditive();
        if (!right) return null;
        this.hasMathSignal = true;
        if (tok.text === "|") {
          left = combineVariants(left, right, (l, r) => [
            { latex: `${l} \\mid ${r}` },
            { latex: `${l} | ${r}`, label: "豎線" }
          ]);
        } else {
          left = combineVariants(left, right, (l, r) => [{ latex: `${l} ${tok.text} ${r}` }]);
        }
        continue;
      }

      if (tok.kind === "concept" && tok.concept?.role === "infix" && (tok.concept.precedence ?? 10) <= 15) {
        this.consume();
        this.hasMathSignal = true;
        if (tok.alias?.trigger === "auto") this.autoTriggered = true;
        const right = this.parseAdditive();
        if (!right) {
          // Allow standalone trailing relation symbol (e.g. just typing "<=" or "=>")
          return combineVariants(left, [{ latex: "", conceptKeys: [] }], (l) =>
            tok.concept!.templates.map((tpl) => ({
              latex: `${l} ${tpl.latex}`.trim(),
              label: tpl.label
            }))
          );
        }
        const concept = tok.concept;
        left = this.combineInfixConcept(left, right, concept);
        continue;
      }
      break;
    }

    return left;
  }

  private combineInfixConcept(
    left: RenderVariant[],
    right: RenderVariant[],
    concept: MathConcept
  ): RenderVariant[] {
    const out: RenderVariant[] = [];
    const seen = new Set<string>();
    for (const tpl of concept.templates) {
      const ck = `${concept.id}::${tpl.latex}`;
      for (const lv of left) {
        for (const rv of right) {
          const latex = `${lv.latex} ${tpl.latex} ${rv.latex}`.trim();
          if (seen.has(latex)) continue;
          seen.add(latex);
          out.push({
            latex,
            label: tpl.label ?? lv.label ?? rv.label,
            conceptKeys: [...lv.conceptKeys, ...rv.conceptKeys, ck]
          });
          if (out.length >= 6) return out;
        }
      }
    }
    return out;
  }

  // Additive: +, -, +-, 聯集, 交集, 直和
  private parseAdditive(): RenderVariant[] | null {
    let left = this.parseMultiplicative();
    if (!left) return null;

    // Track whether the expression had an additive term followed by a fraction
    // so we can offer the whole-numerator fraction as a secondary candidate (a+b/c -> \frac{a+b}{c}).
    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (tok.kind === "op" && (tok.text === "+" || tok.text === "-")) {
        const op = this.consume().text;
        const rightStart = this.pos;
        const right = this.parseMultiplicative();
        if (!right) return null;
        this.hasMathSignal = true;

        // Check if `right` was a top-level fraction b/c to offer secondary \frac{a+b}{c}
        const rightSlice = this.tokens.slice(rightStart, this.pos);
        const slashIdx = rightSlice.findIndex((t) => t.kind === "op" && t.text === "/");

        if (slashIdx > 0 && right[0]?.latex.startsWith("\\frac{")) {
          const numMatch = right[0].latex.match(/^\\frac\{(.+)\}\{(.+)\}$/);
          left = combineVariants(left, right, (l, r) => {
            const list: { latex: string; label?: string }[] = [{ latex: `${l} ${op} ${r}` }];
            if (numMatch && r === right[0].latex) {
              list.push({
                latex: `\\frac{${l} ${op} ${numMatch[1]}}{${numMatch[2]}}`,
                label: "整式分子"
              });
            }
            return list;
          });
        } else {
          left = combineVariants(left, right, (l, r) => [{ latex: `${l} ${op} ${r}` }]);
        }
        continue;
      }

      if (
        tok.kind === "concept" &&
        tok.concept?.role === "infix" &&
        (tok.concept.precedence ?? 0) >= 20 &&
        (tok.concept.precedence ?? 0) <= 25
      ) {
        this.consume();
        this.hasMathSignal = true;
        if (tok.alias?.trigger === "auto") this.autoTriggered = true;
        const right = this.parseMultiplicative();
        if (!right) return null;
        left = this.combineInfixConcept(left, right, tok.concept);
        continue;
      }
      break;
    }

    return left;
  }

  // Multiplicative & Fractions: /, *, otimes, implicit multiplication
  private parseMultiplicative(): RenderVariant[] | null {
    let left = this.parsePower();
    if (!left) return null;

    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (tok.kind === "op" && tok.text === "/") {
        this.consume();
        const right = this.parsePower();
        if (!right) return null;
        this.hasMathSignal = true;
        // High confidence auto-trigger if wrapped in parens or contains variables/powers,
        // medium (aggressive_only) for bare single-letter a/b unless parens/complex.
        const isComplex =
          left[0].latex.includes("(") ||
          right[0].latex.includes("(") ||
          left[0].latex.length > 1 ||
          right[0].latex.length > 1;
        if (isComplex) this.autoTriggered = true;

        left = combineVariants(left, right, (l, r) => {
          const num = stripOuterParens(l);
          const den = stripOuterParens(r);
          return [
            { latex: `\\frac{${num}}{${den}}` },
            { latex: `${l}/${r}`, label: "行內商" }
          ];
        });
        continue;
      }

      if (tok.kind === "concept" && tok.concept?.role === "infix" && (tok.concept.precedence ?? 0) >= 30) {
        this.consume();
        this.hasMathSignal = true;
        if (tok.alias?.trigger === "auto") this.autoTriggered = true;
        const right = this.parsePower();
        if (!right) return null;
        left = this.combineInfixConcept(left, right, tok.concept);
        continue;
      }

      // Implicit multiplication: e.g. 2x, 2\pi, f(x), \sin 2x
      if (this.canStartImplicitFactor(tok)) {
        const right = this.parsePower();
        if (!right) return null;
        left = combineVariants(left, right, (l, r) => {
          const needsSpace = /\\[A-Za-z]+$/.test(l) && /^[A-Za-z0-9]/.test(r);
          return [{ latex: needsSpace ? `${l} ${r}` : `${l}${r}` }];
        });
        continue;
      }
      break;
    }

    return left;
  }

  private canStartImplicitFactor(tok: Token): boolean {
    if (tok.kind === "ident" || tok.kind === "lparen" || tok.kind === "number") return true;
    if (
      tok.kind === "concept" &&
      (tok.concept?.role === "symbol" ||
        tok.concept?.role === "prefix_geom" ||
        tok.concept?.role === "prefix_unary" ||
        tok.concept?.role === "func")
    ) {
      return true;
    }
    return false;
  }

  // Powers, Subscripts, Postfix (e.g. x^2n, a_{n+1}, 90度, f')
  private parsePower(): RenderVariant[] | null {
    let base = this.parseUnary();
    if (!base) return null;

    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (tok.kind === "op" && (tok.text === "^" || tok.text === "_")) {
        const op = this.consume().text;
        const exp = this.parseScriptAtom();
        if (!exp) return null;
        this.hasMathSignal = true;
        this.autoTriggered = true;
        base = combineVariants(base, exp, (b, e) => {
          const inner = stripOuterParens(e);
          const wrapped = inner.length === 1 && !inner.startsWith("\\") ? inner : `{${inner}}`;
          return [{ latex: `${b}${op}${wrapped}` }];
        });
        continue;
      }
      if (tok.kind === "op" && tok.text === "'") {
        this.consume();
        this.hasMathSignal = true;
        base = base.map((v) => ({ ...v, latex: `${v.latex}'` }));
        continue;
      }
      if (tok.kind === "concept" && tok.concept?.role === "postfix_unary") {
        this.consume();
        this.hasMathSignal = true;
        if (tok.alias?.trigger === "auto") this.autoTriggered = true;
        const concept = tok.concept;
        const next: RenderVariant[] = [];
        for (const tpl of concept.templates) {
          for (const bv of base) {
            next.push({
              latex: tpl.latex.replace("$1", bv.latex),
              label: tpl.label ?? bv.label,
              conceptKeys: [...bv.conceptKeys, `${concept.id}::${tpl.latex}`]
            });
          }
        }
        base = next;
        continue;
      }
      break;
    }

    return base;
  }

  // Parses a tight exponent/subscript atom: (a+b), 2n, -1, n, \infty
  private parseScriptAtom(): RenderVariant[] | null {
    const tok = this.peek();
    if (!tok) return null;
    if (tok.kind === "lparen") {
      return this.parseParenGroup();
    }
    if (tok.kind === "op" && tok.text === "-") {
      this.consume();
      const rest = this.parseScriptAtom();
      if (!rest) return null;
      return rest.map((v) => ({ ...v, latex: `-${v.latex}` }));
    }
    if (tok.kind === "number") {
      this.consume();
      // Combine tight alphanumeric exponent like x^2n -> x^{2n}
      let combined = tok.text;
      while (this.peek()?.kind === "ident" && this.peek()!.text.length === 1) {
        combined += this.consume().text;
      }
      return [{ latex: combined, conceptKeys: [] }];
    }
    if (tok.kind === "ident") {
      this.consume();
      return [{ latex: tok.text, conceptKeys: [] }];
    }
    if (tok.kind === "concept" && tok.concept?.role === "symbol") {
      this.consume();
      return tok.concept.templates.map((tpl) => ({
        latex: tpl.latex,
        label: tpl.label,
        conceptKeys: [`${tok.concept!.id}::${tpl.latex}`]
      }));
    }
    return null;
  }

  private parseUnary(): RenderVariant[] | null {
    const tok = this.peek();
    if (!tok) return null;

    if (tok.kind === "op" && (tok.text === "-" || tok.text === "+")) {
      const sign = this.consume().text;
      const inner = this.parseUnary();
      if (!inner) return null;
      return inner.map((v) => ({ ...v, latex: `${sign}${v.latex}` }));
    }

    // Standalone leading relation symbol (e.g. typing just "<=" or "=>" or "垂直")
    if (tok.kind === "concept" && tok.concept?.role === "infix") {
      this.consume();
      this.hasMathSignal = true;
      if (tok.alias?.trigger === "auto") this.autoTriggered = true;
      return tok.concept.templates.map((tpl) => ({
        latex: tpl.latex,
        label: tpl.label,
        conceptKeys: [`${tok.concept!.id}::${tpl.latex}`]
      }));
    }

    if (tok.kind === "concept" && tok.concept?.role === "prefix_geom") {
      this.consume();
      this.hasMathSignal = true;
      if (tok.alias?.trigger === "auto") this.autoTriggered = true;
      const concept = tok.concept;
      const arg = this.parseGeomArg();
      return concept.templates.map((tpl) => ({
        latex: arg ? tpl.latex.replace("$1", arg) : tpl.latex.replace(" $1", "").replace("{$1}", ""),
        label: tpl.label,
        conceptKeys: [`${concept.id}::${tpl.latex}`]
      }));
    }

    if (tok.kind === "concept" && tok.concept?.role === "prefix_unary") {
      this.consume();
      this.hasMathSignal = true;
      if (tok.alias?.trigger === "auto") this.autoTriggered = true;
      const concept = tok.concept;
      const arg = this.parseUnary();
      if (!arg) {
        return concept.templates.map((tpl) => ({
          latex: tpl.latex.replace("$1", ""),
          label: tpl.label,
          conceptKeys: [`${concept.id}::${tpl.latex}`]
        }));
      }
      const out: RenderVariant[] = [];
      for (const tpl of concept.templates) {
        for (const av of arg) {
          out.push({
            latex: tpl.latex.replace("$1", stripOuterParens(av.latex)),
            label: tpl.label ?? av.label,
            conceptKeys: [...av.conceptKeys, `${concept.id}::${tpl.latex}`]
          });
        }
      }
      return out;
    }

    if (tok.kind === "concept" && tok.concept?.role === "func") {
      this.consume();
      this.hasMathSignal = true;
      if (tok.alias?.trigger === "auto") this.autoTriggered = true;
      const fnLatex = tok.concept.templates[0].latex;
      // If followed by parens or a tight factor like sin2x or sin(x)
      const next = this.peek();
      if (next && (next.kind === "lparen" || next.kind === "ident" || next.kind === "number")) {
        const arg = this.parsePower();
        if (arg) {
          return arg.map((av) => ({
            latex: next.kind === "lparen" ? `${fnLatex}${av.latex}` : `${fnLatex} ${av.latex}`,
            label: av.label,
            conceptKeys: [...av.conceptKeys, `${tok.concept!.id}::${fnLatex}`]
          }));
        }
      }
      return [{ latex: fnLatex, conceptKeys: [`${tok.concept.id}::${fnLatex}`] }];
    }

    return this.parsePrimary();
  }

  private parseGeomArg(): string {
    const parts: string[] = [];
    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (tok.kind === "ident" || tok.kind === "number") {
        this.consume();
        let piece = tok.text;
        // Consume tight subscript or prime on point names, e.g., O_1 or P'
        while (this.peek()?.kind === "op" && (this.peek()!.text === "_" || this.peek()!.text === "'")) {
          const op = this.consume().text;
          if (op === "'") {
            piece += "'";
          } else {
            const sub = this.parseScriptAtom();
            if (sub && sub[0]) {
              const s = stripOuterParens(sub[0].latex);
              piece += s.length === 1 ? `_${s}` : `_{${s}}`;
            }
          }
        }
        parts.push(piece);
        // Stop after consuming one geometry label run (e.g. ABC or 1 or O_1)
        if (!this.peek() || (this.peek()!.kind !== "ident" && this.peek()!.kind !== "number")) {
          break;
        }
      } else {
        break;
      }
    }
    return parts.join("");
  }

  private parseParenGroup(): RenderVariant[] | null {
    const open = this.peek();
    if (!open || open.kind !== "lparen") return null;
    this.consume();
    const args: RenderVariant[][] = [];
    if (this.peek()?.kind !== "rparen") {
      while (true) {
        const expr = this.parseRelation();
        if (!expr) return null;
        args.push(expr);
        if (this.peek()?.kind === "comma") {
          this.consume();
          continue;
        }
        break;
      }
    }
    if (this.peek()?.kind !== "rparen") return null;
    this.consume();
    if (args.length === 0) return [{ latex: "()", conceptKeys: [] }];
    let combined = args[0];
    for (let i = 1; i < args.length; i++) {
      combined = combineVariants(combined, args[i], (l, r) => [{ latex: `${l}, ${r}` }]);
    }
    return combined.map((v) => ({ ...v, latex: `(${v.latex})` }));
  }

  private parsePrimary(): RenderVariant[] | null {
    const tok = this.peek();
    if (!tok) return null;

    if (tok.kind === "lparen") {
      return this.parseParenGroup();
    }

    if (tok.kind === "concept" && tok.concept?.role === "symbol") {
      this.consume();
      this.hasMathSignal = true;
      if (tok.alias?.trigger === "auto") this.autoTriggered = true;
      return tok.concept.templates.map((tpl) => ({
        latex: tpl.latex,
        label: tpl.label,
        conceptKeys: [`${tok.concept!.id}::${tpl.latex}`]
      }));
    }

    if (tok.kind === "ident" || tok.kind === "number") {
      this.consume();
      return [{ latex: tok.text, conceptKeys: [] }];
    }

    return null;
  }
}

/**
 * Parses an exact math fragment string into ranked LaTeX candidates.
 * Returns null if the fragment is plain prose / contains no mathematical signal.
 */
export function parseMathFragment(
  raw: string,
  concepts: MathConcept[] = BUILTIN_CONCEPTS,
  options?: { standaloneLine?: boolean }
): Omit<MathParseResult, "from" | "to"> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const tokens = tokenizeMath(trimmed, concepts);
  if (!tokens || tokens.length === 0) return null;

  const parser = new MiniMathParser(tokens);
  const variants = parser.parseAll();
  if (!variants || variants.length === 0 || !parser.hasMathSignal) return null;

  const candidates: CandidateOption[] = variants.map((v) => ({
    latex: v.latex,
    wrapped: `$${v.latex}$`,
    label: v.label,
    conceptKeys: v.conceptKeys
  }));

  if (options?.standaloneLine && candidates.length > 0) {
    const primary = candidates[0];
    candidates.push({
      latex: primary.latex,
      wrapped: `$$${primary.latex}$$`,
      label: "置中",
      conceptKeys: [...primary.conceptKeys, "layout::display"],
      display: true
    });
  }

  return {
    raw: trimmed,
    candidates,
    triggerLevel: parser.autoTriggered ? "auto" : "aggressive_only"
  };
}

/**
 * Scans backward from `cursorCol` on `line` to extract the longest valid math island
 * ending at (or containing) `cursorCol`.
 * Handles mixed prose like "設x屬於RR且x^2>=0" cleanly without pulling in "設" or "且".
 */
export function findMathCandidateAtCursor(
  line: string,
  cursorCol: number,
  concepts: MathConcept[] = BUILTIN_CONCEPTS
): MathParseResult | null {
  if (cursorCol <= 0 || cursorCol > line.length) return null;

  // Limit lookback to nearest hard punctuation break (max 64 chars for sub-ms performance)
  let hardStart = Math.max(0, cursorCol - 64);
  for (let i = cursorCol - 1; i >= hardStart; i--) {
    if (PROSE_BREAK_RE.test(line[i])) {
      hardStart = i + 1;
      break;
    }
  }

  // Try start positions from left to right (prefer longest continuous math island!)
  // Trim trailing spaces only if cursor is right after text
  const end = cursorCol;
  if (line[end - 1] === " ") return null;

  for (let start = hardStart; start < end; start++) {
    if (line[start] === " ") continue;
    // Do not start in the middle of an ASCII word
    if (start > 0 && isAsciiLetter(line[start - 1]) && isAsciiLetter(line[start])) {
      continue;
    }
    const slice = line.slice(start, end);
    const standalone =
      line.slice(0, start).trim().length === 0 && line.slice(end).trim().length === 0;
    const parsed = parseMathFragment(slice, concepts, { standaloneLine: standalone });
    if (parsed) {
      return {
        ...parsed,
        from: start,
        to: end
      };
    }
  }

  return null;
}

/**
 * Scans BOTH backward and forward around `cursorCol` so pressing ⌥+Space works even when
 * the cursor sits in the middle or at the start of a convertible word (e.g. `a|b`, `|角ABC`).
 */
export function findMathCandidateAroundCursor(
  line: string,
  cursorCol: number,
  concepts: MathConcept[] = BUILTIN_CONCEPTS
): MathParseResult | null {
  // First try exact backward match ending at cursor (fast path while typing)
  const atEnd = findMathCandidateAtCursor(line, cursorCol, concepts);

  // Expand forward to the end of the current non-whitespace/non-punctuation run
  let end = cursorCol;
  const maxEnd = Math.min(line.length, cursorCol + 32);
  while (end < maxEnd && !PROSE_BREAK_RE.test(line[end]) && line[end] !== " " && line[end] !== "$") {
    end++;
  }

  if (end > cursorCol) {
    const expanded = findMathCandidateAtCursor(line, end, concepts);
    if (expanded && expanded.from <= cursorCol && expanded.to >= cursorCol) {
      if (!atEnd || expanded.to - expanded.from > atEnd.to - atEnd.from) {
        return expanded;
      }
    }
  }
  return atEnd;
}

/**
 * Reverse-matches an already-converted LaTeX expression (inside $...$ or $$...$$)
 * back to its Concept family so pressing ⌥+Space on an older committed formula
 * (e.g. `\angle ABC`, `\frac{a}{b}`, `\le`, `\varepsilon`) still cycles all sibling candidates!
 */
export function findLatexCandidatesForExisting(
  innerLatex: string,
  concepts: MathConcept[] = BUILTIN_CONCEPTS,
  options?: { standaloneLine?: boolean; currentDisplay?: boolean }
): { candidates: CandidateOption[]; activeIndex: number; rawFallback: string } {
  const trimmed = innerLatex.trim();
  const candidates: CandidateOption[] = [];
  const seen = new Set<string>();
  let rawFallback = trimmed;

  const pushCand = (latex: string, label?: string, conceptKeys: string[] = [], display = false) => {
    const wrapped = display ? `$$${latex}$$` : `$${latex}$`;
    if (seen.has(wrapped)) return;
    seen.add(wrapped);
    candidates.push({ latex, wrapped, label, conceptKeys, display });
  };

  // 1. Check fraction <-> inline quotient: \frac{num}{den}
  const fracMatch = trimmed.match(/^\\frac\{([^{}]+)\}\{([^{}]+)\}$/);
  if (fracMatch) {
    const num = fracMatch[1].trim();
    const den = fracMatch[2].trim();
    rawFallback = `${num}/${den}`;
    pushCand(trimmed);
    pushCand(`${num}/${den}`, "行內商");
  }

  // 2. Check prefix_geom / prefix_unary concepts (e.g. \angle ABC <-> \measuredangle ABC <-> \sphericalangle ABC)
  for (const concept of concepts) {
    if (concept.templates.length <= 1) continue;
    for (const tpl of concept.templates) {
      if (tpl.latex.includes("$1")) {
        const escaped = tpl.latex
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          .replace("\\$1", "(.+)");
        const re = new RegExp(`^${escaped}$`);
        const m = trimmed.match(re);
        if (m) {
          const arg = m[1].trim();
          rawFallback = `${concept.aliases[0]?.text ?? ""}${arg}`;
          for (const sib of concept.templates) {
            pushCand(sib.latex.replace("$1", arg), sib.label, [`${concept.id}::${sib.latex}`]);
          }
          break;
        }
      } else {
        // Exact symbol or infix swap inside expression
        const escaped = tpl.latex.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`(^|[^A-Za-z\\\\])${escaped}(?![A-Za-z])`);
        if (re.test(trimmed)) {
          if (trimmed === tpl.latex) {
            rawFallback = concept.aliases[0]?.text ?? trimmed;
          }
          for (const sib of concept.templates) {
            const replaced = trimmed.replace(re, `$1${sib.latex}`);
            pushCand(replaced, sib.label, [`${concept.id}::${sib.latex}`]);
          }
          break;
        }
      }
    }
    if (candidates.length > 1) break;
  }

  // 3. Always ensure current form is included
  if (candidates.length === 0) {
    pushCand(trimmed, undefined, [], Boolean(options?.currentDisplay));
  }

  // 4. Offer inline <-> display $$ toggle when standalone or currently display
  if (options?.standaloneLine || options?.currentDisplay) {
    const primaryLatex = candidates[0].latex;
    pushCand(
      primaryLatex,
      options?.currentDisplay ? "行內" : "置中",
      ["layout::display"],
      !options?.currentDisplay
    );
  }

  const currentWrapped = options?.currentDisplay ? `$$${trimmed}$$` : `$${trimmed}$`;
  const activeIdx = Math.max(
    0,
    candidates.findIndex((c) => c.wrapped === currentWrapped)
  );
  return { candidates, activeIndex: activeIdx, rawFallback };
}

/**
 * Macro-segments a full mixed line (e.g. "設x屬於RR且角ABC=90度") into prose and math islands.
 * Useful for batch verification and testing segmentation accuracy.
 */
export function segmentAndConvertLine(
  line: string,
  concepts: MathConcept[] = BUILTIN_CONCEPTS,
  mode: "auto" | "aggressive" = "auto"
): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (PROSE_BREAK_RE.test(line[i]) || line[i] === " ") {
      out += line[i];
      i++;
      continue;
    }

    // Try longest math island starting at i
    let best: { end: number; parsed: Omit<MathParseResult, "from" | "to"> } | null = null;
    const maxEnd = Math.min(line.length, i + 64);
    for (let end = maxEnd; end > i; end--) {
      if (line[end - 1] === " ") continue;
      if (end < line.length && isAsciiLetter(line[end - 1]) && isAsciiLetter(line[end])) {
        continue;
      }
      const slice = line.slice(i, end);
      if (PROSE_BREAK_RE.test(slice)) continue;
      const parsed = parseMathFragment(slice, concepts);
      if (parsed && (mode === "aggressive" || parsed.triggerLevel === "auto")) {
        best = { end, parsed };
        break;
      }
    }

    if (best) {
      // Add subtle space separation when adjacent to Latin/digit? Keep clean standard Markdown.
      out += best.parsed.candidates[0].wrapped;
      i = best.end;
    } else {
      out += line[i];
      i++;
    }
  }
  return out;
}
