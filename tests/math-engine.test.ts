import { describe, expect, it } from "vitest";
import { BUILTIN_CONCEPTS, buildConceptRegistry } from "../src/math/concepts";
import {
  findMathCandidateAtCursor,
  parseMathFragment,
  segmentAndConvertLine
} from "../src/math/parser";
import { AdaptiveRanker } from "../src/math/ranker";
import { findExistingDollarSpan, isExemptPosition } from "../src/math/segmenter";

describe("Layer 1 & 2: Composable Math Parser & Segmenter", () => {
  it("parses Olympiad geometry prefixes with multiple rigorous candidates", () => {
    const res = parseMathFragment("角ABC");
    expect(res).not.toBeNull();
    expect(res!.triggerLevel).toBe("auto");
    expect(res!.candidates.map((c) => c.latex)).toEqual([
      "\\angle ABC",
      "\\measuredangle ABC",
      "\\sphericalangle ABC"
    ]);
    expect(res!.candidates[1].label).toBe("有向角");

    const sub = parseMathFragment("角O_1");
    expect(sub?.candidates[0].latex).toBe("\\angle O_1");

    const tri = parseMathFragment("三角形DEF");
    expect(tri?.candidates[0].latex).toBe("\\triangle DEF");

    const deg = parseMathFragment("90度");
    expect(deg?.candidates[0].latex).toBe("90^\\circ");
  });

  it("handles mixed Chinese prose and continuous math islands without fragmentation", () => {
    const out = segmentAndConvertLine("設x屬於RR且角ABC=90度", BUILTIN_CONCEPTS, "auto");
    expect(out).toBe("設$x \\in \\mathbb{R}$且$\\angle ABC = 90^\\circ$");

    const eq = segmentAndConvertLine("角ABC=角DEF", BUILTIN_CONCEPTS, "auto");
    expect(eq).toBe("$\\angle ABC = \\angle DEF$");
  });

  it("protects word boundaries (sin never splits into s + in)", () => {
    const sinRes = parseMathFragment("sin2x");
    expect(sinRes?.candidates[0].latex).toBe("\\sin 2x");

    const proseIn = findMathCandidateAtCursor("into", 4);
    expect(proseIn).toBeNull();

    const proseSpin = findMathCandidateAtCursor("spin", 4);
    expect(proseSpin).toBeNull();
  });

  it("disambiguates fraction precedence and offers secondary + quotient candidates", () => {
    const ambig = parseMathFragment("a+b/c");
    expect(ambig).not.toBeNull();
    expect(ambig!.candidates[0].latex).toBe("a + \\frac{b}{c}");
    expect(ambig!.candidates.some((c) => c.latex === "\\frac{a + b}{c}")).toBe(true);

    const grouped = parseMathFragment("(a+b)/c");
    expect(grouped?.candidates[0].latex).toBe("\\frac{a + b}{c}");
    expect(grouped?.triggerLevel).toBe("auto");

    const quotient = parseMathFragment("G/H");
    expect(quotient?.candidates[0].latex).toBe("\\frac{G}{H}");
    expect(quotient?.candidates.some((c) => c.latex === "G/H" && c.label === "行內商")).toBe(true);
  });

  it("handles exponents/subscripts and standalone display $$ option", () => {
    const exp = parseMathFragment("x^2n", BUILTIN_CONCEPTS, { standaloneLine: true });
    expect(exp?.candidates[0].wrapped).toBe("$x^{2n}$");
    expect(exp?.candidates.some((c) => c.wrapped === "$$x^{2n}$$" && c.label === "置中")).toBe(true);
  });

  it("composes user custom aliases into Layer 1 with full grammar power", () => {
    const registry = buildConceptRegistry("同胚 = \\cong, \\simeq\n有向角 = \\measuredangle $1");
    const homeo = parseMathFragment("X同胚Y", registry);
    expect(homeo?.candidates[0].latex).toBe("X\\cong Y");

    const dirAngle = parseMathFragment("有向角ABC", registry);
    expect(dirAngle?.candidates[0].latex).toBe("\\measuredangle ABC");
  });

  it("exempts frontmatter, fenced code, inline code, URLs, dates, and wikilinks", () => {
    const doc = [
      "---",
      "title: x^2",
      "---",
      "Normal line",
      "```ts",
      "if (a <= b) return;",
      "```",
      "Inline `a <= b` here",
      "Link https://example.com/a/b and date 2026/12/31 and [[a<=b]]"
    ].join("\n");

    expect(isExemptPosition(doc, doc.indexOf("x^2") + 1)).toBe(true);
    expect(isExemptPosition(doc, doc.indexOf("Normal"))).toBe(false);
    expect(isExemptPosition(doc, doc.indexOf("a <= b") + 2)).toBe(true);
    const inlineIdx = doc.indexOf("`a <= b`") + 3;
    expect(isExemptPosition(doc, inlineIdx)).toBe(true);
    expect(isExemptPosition(doc, doc.indexOf("a/b") + 1)).toBe(true);
    expect(isExemptPosition(doc, doc.indexOf("2026/12/31") + 5)).toBe(true);
    expect(isExemptPosition(doc, doc.indexOf("[[a<=b]]") + 3)).toBe(true);
  });

  it("detects existing $...$ and $$...$$ spans accurately", () => {
    const line = "Here $x^2 + 1$ and $$a/b$$ end";
    const s1 = findExistingDollarSpan(line, 8);
    expect(s1).toEqual({ from: 5, to: 14, inner: "x^2 + 1", display: false });
    const s2 = findExistingDollarSpan(line, 22);
    expect(s2).toEqual({ from: 19, to: 26, inner: "a/b", display: true });
  });
});

describe("Layer 3: Local Adaptive Ranker", () => {
  it("promotes frequently chosen candidate (e.g. directed angle \\measuredangle) to #1", () => {
    const ranker = new AdaptiveRanker();
    const res = parseMathFragment("角ABC")!;
    expect(ranker.rankCandidates(res.candidates)[0].latex).toBe("\\angle ABC");

    // User selects directed angle twice
    ranker.recordSelection(res.candidates[1], res.candidates);
    ranker.recordSelection(res.candidates[1], res.candidates);

    const reranked = ranker.rankCandidates(res.candidates);
    expect(reranked[0].latex).toBe("\\measuredangle ABC");
  });

  it("suppresses auto-trigger after repeated Backspace reverts and supports unsuppress", () => {
    const ranker = new AdaptiveRanker();
    expect(ranker.isSuppressed("a/b")).toBe(false);
    expect(ranker.recordRevert("a/b")).toBe(false);
    expect(ranker.recordRevert("a/b")).toBe(true);
    expect(ranker.isSuppressed("a/b")).toBe(true);
    expect(ranker.listSuppressed()).toEqual(["a/b"]);

    ranker.unsuppress("a/b");
    expect(ranker.isSuppressed("a/b")).toBe(false);
  });
});
