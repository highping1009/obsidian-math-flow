export type ConceptRole =
  | "symbol"
  | "prefix_geom"
  | "prefix_unary"
  | "postfix_unary"
  | "infix"
  | "func";

export type TriggerLevel = "auto" | "aggressive_only";

export interface ConceptTemplate {
  latex: string;
  label?: string;
}

export interface ConceptAlias {
  text: string;
  trigger: TriggerLevel;
  /** Require non-ASCII-letter boundaries around ASCII aliases so "in" never splits "sin". */
  wordBoundary?: boolean;
}

export interface MathConcept {
  id: string;
  role: ConceptRole;
  aliases: ConceptAlias[];
  templates: ConceptTemplate[];
  /** Operator precedence for infix roles (higher binds tighter). */
  precedence?: number;
}

function alias(
  text: string,
  trigger: TriggerLevel = "auto",
  wordBoundary?: boolean
): ConceptAlias {
  const isAsciiWord = /^[A-Za-z]+$/.test(text);
  return {
    text,
    trigger,
    wordBoundary: wordBoundary ?? isAsciiWord
  };
}

export const BUILTIN_CONCEPTS: MathConcept[] = [
  // --- Geometry (Prefix & Relations) ---
  {
    id: "angle",
    role: "prefix_geom",
    aliases: [alias("角", "auto", false), alias("ang", "auto"), alias("∠", "auto", false)],
    templates: [
      { latex: "\\angle $1" },
      { latex: "\\measuredangle $1", label: "有向角" },
      { latex: "\\sphericalangle $1", label: "球面角" }
    ]
  },
  {
    id: "triangle",
    role: "prefix_geom",
    aliases: [alias("三角形", "auto", false), alias("tri", "auto"), alias("△", "auto", false)],
    templates: [{ latex: "\\triangle $1" }]
  },
  {
    id: "arc",
    role: "prefix_geom",
    aliases: [alias("弧", "auto", false), alias("arc", "aggressive_only")],
    templates: [
      { latex: "\\widehat{$1}" },
      { latex: "\\overset{\\frown}{$1}", label: "圓弧" }
    ]
  },
  {
    id: "segment",
    role: "prefix_geom",
    aliases: [alias("線段", "auto", false), alias("线段", "auto", false), alias("seg", "aggressive_only")],
    templates: [{ latex: "\\overline{$1}" }]
  },
  {
    id: "ray",
    role: "prefix_geom",
    aliases: [alias("射線", "auto", false), alias("射线", "auto", false)],
    templates: [{ latex: "\\overrightarrow{$1}" }]
  },
  {
    id: "vector",
    role: "prefix_geom",
    aliases: [alias("向量", "auto", false), alias("vec", "auto")],
    templates: [
      { latex: "\\vec{$1}" },
      { latex: "\\overrightarrow{$1}", label: "長箭頭" }
    ]
  },
  {
    id: "perp",
    role: "infix",
    precedence: 10,
    aliases: [alias("垂直", "auto", false), alias("perp", "auto"), alias("⊥", "auto", false)],
    templates: [{ latex: "\\perp" }]
  },
  {
    id: "parallel",
    role: "infix",
    precedence: 10,
    aliases: [alias("平行", "auto", false), alias("para", "aggressive_only"), alias("∥", "auto", false)],
    templates: [
      { latex: "\\parallel" },
      { latex: "\\nparallel", label: "不平行" }
    ]
  },
  {
    id: "congruent",
    role: "infix",
    precedence: 10,
    aliases: [
      alias("全等", "auto", false),
      alias("同構", "auto", false),
      alias("同构", "auto", false),
      alias("cong", "auto"),
      alias("~=", "auto", false)
    ],
    templates: [
      { latex: "\\cong" },
      { latex: "\\simeq", label: "同倫" },
      { latex: "\\approx", label: "近似" },
      { latex: "\\sim", label: "相似" }
    ]
  },
  {
    id: "similar",
    role: "infix",
    precedence: 10,
    aliases: [alias("相似", "auto", false), alias("sim", "aggressive_only")],
    templates: [
      { latex: "\\sim" },
      { latex: "\\simeq", label: "同倫" },
      { latex: "\\approx", label: "近似" }
    ]
  },
  {
    id: "degree",
    role: "postfix_unary",
    aliases: [alias("度", "auto", false), alias("deg", "aggressive_only")],
    templates: [{ latex: "$1^\\circ" }]
  },
  {
    id: "therefore",
    role: "symbol",
    aliases: [alias("所以", "aggressive_only", false), alias("therefore", "aggressive_only")],
    templates: [{ latex: "\\therefore" }]
  },
  {
    id: "because",
    role: "symbol",
    aliases: [alias("因為", "aggressive_only", false), alias("因为", "aggressive_only"), alias("because", "aggressive_only")],
    templates: [{ latex: "\\because" }]
  },

  // --- Logic & Set Theory ---
  {
    id: "forall",
    role: "symbol",
    aliases: [alias("任意", "auto", false), alias("forall", "auto"), alias("fa", "aggressive_only")],
    templates: [{ latex: "\\forall" }]
  },
  {
    id: "exists",
    role: "symbol",
    aliases: [alias("存在", "auto", false), alias("exists", "auto"), alias("ex", "aggressive_only")],
    templates: [
      { latex: "\\exists" },
      { latex: "\\exists!", label: "唯一" },
      { latex: "\\nexists", label: "不存在" }
    ]
  },
  {
    id: "in_set",
    role: "infix",
    precedence: 10,
    aliases: [alias("屬於", "auto", false), alias("属于", "auto", false), alias("in", "aggressive_only")],
    templates: [
      { latex: "\\in" },
      { latex: "\\notin", label: "不屬於" },
      { latex: "\\subseteq", label: "子集" },
      { latex: "\\subset", label: "嚴格" }
    ]
  },
  {
    id: "not_in",
    role: "infix",
    precedence: 10,
    aliases: [alias("不屬於", "auto", false), alias("不属于", "auto", false), alias("notin", "auto")],
    templates: [{ latex: "\\notin" }]
  },
  {
    id: "subset",
    role: "infix",
    precedence: 10,
    aliases: [alias("子集", "auto", false), alias("subset", "auto")],
    templates: [
      { latex: "\\subseteq" },
      { latex: "\\subset", label: "嚴格" },
      { latex: "\\subsetneq", label: "真子集" }
    ]
  },
  {
    id: "union",
    role: "infix",
    precedence: 20,
    aliases: [alias("聯集", "auto", false), alias("并集", "auto", false), alias("cup", "aggressive_only")],
    templates: [
      { latex: "\\cup" },
      { latex: "\\bigcup", label: "大聯集" }
    ]
  },
  {
    id: "intersection",
    role: "infix",
    precedence: 20,
    aliases: [alias("交集", "auto", false), alias("cap", "aggressive_only")],
    templates: [
      { latex: "\\cap" },
      { latex: "\\bigcap", label: "大交集" }
    ]
  },
  {
    id: "emptyset",
    role: "symbol",
    aliases: [alias("空集", "auto", false), alias("emptyset", "auto")],
    templates: [
      { latex: "\\varnothing" },
      { latex: "\\emptyset", label: "標準" }
    ]
  },
  {
    id: "iff",
    role: "infix",
    precedence: 5,
    aliases: [
      alias("<=>", "auto", false),
      alias("等價於", "auto", false),
      alias("等价于", "auto", false),
      alias("當且僅當", "auto", false),
      alias("当且仅当", "auto", false),
      alias("iff", "aggressive_only")
    ],
    templates: [
      { latex: "\\iff" },
      { latex: "\\Longleftrightarrow", label: "長雙箭頭" },
      { latex: "\\leftrightarrow", label: "單雙箭頭" }
    ]
  },
  {
    id: "implies",
    role: "infix",
    precedence: 5,
    aliases: [alias("=>", "auto", false), alias("推出", "auto", false)],
    templates: [
      { latex: "\\implies" },
      { latex: "\\Rightarrow", label: "短箭頭" },
      { latex: "\\to", label: "映射" }
    ]
  },
  {
    id: "mapsto",
    role: "infix",
    precedence: 8,
    aliases: [alias("|->", "auto", false)],
    templates: [{ latex: "\\mapsto" }]
  },
  {
    id: "to_arrow",
    role: "infix",
    precedence: 8,
    aliases: [alias("->", "auto", false)],
    templates: [
      { latex: "\\to" },
      { latex: "\\mapsto", label: "元素映射" },
      { latex: "\\Rightarrow", label: "推出" }
    ]
  },
  {
    id: "le",
    role: "infix",
    precedence: 10,
    aliases: [alias("<=", "auto", false), alias("小於等於", "auto", false), alias("小于等于", "auto", false)],
    templates: [
      { latex: "\\le" },
      { latex: "\\Leftarrow", label: "左推出" },
      { latex: "\\subseteq", label: "子集" }
    ]
  },
  {
    id: "ge",
    role: "infix",
    precedence: 10,
    aliases: [alias(">=", "auto", false), alias("大於等於", "auto", false), alias("大于等于", "auto", false)],
    templates: [
      { latex: "\\ge" },
      { latex: "\\supseteq", label: "超集" }
    ]
  },
  {
    id: "ne",
    role: "infix",
    precedence: 10,
    aliases: [alias("!=", "auto", false), alias("不等於", "auto", false), alias("不等于", "auto", false)],
    templates: [
      { latex: "\\ne" },
      { latex: "\\not\\equiv", label: "不同餘" }
    ]
  },
  {
    id: "equiv",
    role: "infix",
    precedence: 10,
    aliases: [alias("===", "auto", false), alias("同餘", "auto", false), alias("同余", "auto", false)],
    templates: [
      { latex: "\\equiv" },
      { latex: "\\cong", label: "同構" }
    ]
  },
  {
    id: "pm",
    role: "infix",
    precedence: 20,
    aliases: [alias("+-", "auto", false), alias("正負", "auto", false)],
    templates: [
      { latex: "\\pm" },
      { latex: "\\mp", label: "負正" }
    ]
  },
  {
    id: "divides",
    role: "infix",
    precedence: 10,
    aliases: [alias("整除", "auto", false), alias("mid", "aggressive_only")],
    templates: [
      { latex: "\\mid" },
      { latex: "\\nmid", label: "不整除" }
    ]
  },
  {
    id: "mul",
    role: "infix",
    precedence: 30,
    aliases: [alias("*", "aggressive_only", false)],
    templates: [
      { latex: "\\cdot", label: "點乘" },
      { latex: "\\times", label: "叉乘" },
      { latex: "\\otimes", label: "張量積" }
    ]
  },
  {
    id: "otimes",
    role: "infix",
    precedence: 30,
    aliases: [alias("張量積", "auto", false), alias("张量积", "auto", false), alias("otimes", "auto")],
    templates: [
      { latex: "\\otimes" },
      { latex: "\\oplus", label: "直和" }
    ]
  },
  {
    id: "oplus",
    role: "infix",
    precedence: 25,
    aliases: [alias("直和", "auto", false), alias("oplus", "auto")],
    templates: [{ latex: "\\oplus" }]
  },

  // --- Number Sets (Blackboard Bold) ---
  { id: "set_R", role: "symbol", aliases: [alias("RR", "auto")], templates: [{ latex: "\\mathbb{R}" }] },
  { id: "set_Z", role: "symbol", aliases: [alias("ZZ", "auto")], templates: [{ latex: "\\mathbb{Z}" }] },
  { id: "set_N", role: "symbol", aliases: [alias("NN", "auto")], templates: [{ latex: "\\mathbb{N}" }] },
  { id: "set_Q", role: "symbol", aliases: [alias("QQ", "auto")], templates: [{ latex: "\\mathbb{Q}" }] },
  { id: "set_C", role: "symbol", aliases: [alias("CC", "auto")], templates: [{ latex: "\\mathbb{C}" }] },
  { id: "set_F", role: "symbol", aliases: [alias("FF", "auto")], templates: [{ latex: "\\mathbb{F}" }] },

  // --- Roots, Calculus & Operators ---
  {
    id: "sqrt",
    role: "prefix_unary",
    aliases: [alias("根號", "auto", false), alias("根号", "auto", false), alias("sqrt", "auto")],
    templates: [{ latex: "\\sqrt{$1}" }]
  },
  {
    id: "sum",
    role: "symbol",
    aliases: [alias("求和", "auto", false), alias("sum", "aggressive_only")],
    templates: [
      { latex: "\\sum" },
      { latex: "\\sum_{i=1}^{n}", label: "1到n" }
    ]
  },
  {
    id: "prod",
    role: "symbol",
    aliases: [alias("連乘", "auto", false), alias("连乘", "auto", false), alias("prod", "aggressive_only")],
    templates: [
      { latex: "\\prod" },
      { latex: "\\prod_{i=1}^{n}", label: "1到n" }
    ]
  },
  {
    id: "integral",
    role: "symbol",
    aliases: [alias("積分", "auto", false), alias("积分", "auto", false), alias("int", "aggressive_only")],
    templates: [
      { latex: "\\int" },
      { latex: "\\oint", label: "環路" }
    ]
  },
  {
    id: "limit",
    role: "symbol",
    aliases: [alias("極限", "auto", false), alias("极限", "auto", false), alias("lim", "aggressive_only")],
    templates: [
      { latex: "\\lim" },
      { latex: "\\lim_{n \\to \\infty}", label: "n→∞" },
      { latex: "\\limsup", label: "上極限" },
      { latex: "\\liminf", label: "下極限" }
    ]
  },
  {
    id: "infty",
    role: "symbol",
    aliases: [alias("無窮", "auto", false), alias("无穷", "auto", false), alias("infty", "auto"), alias("inf", "aggressive_only")],
    templates: [
      { latex: "\\infty" },
      { latex: "\\inf", label: "下確界" }
    ]
  },
  {
    id: "partial",
    role: "symbol",
    aliases: [alias("偏導", "auto", false), alias("偏导", "auto", false), alias("partial", "auto")],
    templates: [{ latex: "\\partial" }]
  },
  {
    id: "nabla",
    role: "symbol",
    aliases: [alias("梯度", "auto", false), alias("nabla", "auto")],
    templates: [{ latex: "\\nabla" }]
  },

  // --- Standard Math Functions ---
  ...[
    "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh",
    "sin", "cos", "tan", "cot", "sec", "csc",
    "ln", "log", "exp", "gcd", "lcm", "det", "dim", "ker", "sup", "max", "min", "mod"
  ].map<MathConcept>((fn) => ({
    id: `fn_${fn}`,
    role: "func",
    aliases: [alias(fn, "aggressive_only")],
    templates: [{ latex: `\\${fn}` }]
  })),

  // --- Greek Letters ---
  { id: "alpha", role: "symbol", aliases: [alias("alpha", "auto"), alias("al", "aggressive_only")], templates: [{ latex: "\\alpha" }] },
  { id: "beta", role: "symbol", aliases: [alias("beta", "auto"), alias("be", "aggressive_only")], templates: [{ latex: "\\beta" }] },
  { id: "gamma", role: "symbol", aliases: [alias("gamma", "auto"), alias("ga", "aggressive_only")], templates: [{ latex: "\\gamma" }] },
  { id: "Gamma", role: "symbol", aliases: [alias("Gamma", "auto")], templates: [{ latex: "\\Gamma" }] },
  { id: "delta", role: "symbol", aliases: [alias("delta", "auto"), alias("de", "aggressive_only")], templates: [{ latex: "\\delta" }] },
  { id: "Delta", role: "symbol", aliases: [alias("Delta", "auto")], templates: [{ latex: "\\Delta" }] },
  {
    id: "epsilon",
    role: "symbol",
    aliases: [alias("epsilon", "auto"), alias("ep", "aggressive_only")],
    templates: [
      { latex: "\\varepsilon" },
      { latex: "\\epsilon", label: "標準" }
    ]
  },
  { id: "zeta", role: "symbol", aliases: [alias("zeta", "auto")], templates: [{ latex: "\\zeta" }] },
  { id: "eta", role: "symbol", aliases: [alias("eta", "aggressive_only")], templates: [{ latex: "\\eta" }] },
  {
    id: "theta",
    role: "symbol",
    aliases: [alias("theta", "auto"), alias("th", "aggressive_only")],
    templates: [
      { latex: "\\theta" },
      { latex: "\\vartheta", label: "變體" }
    ]
  },
  { id: "lambda", role: "symbol", aliases: [alias("lambda", "auto"), alias("la", "aggressive_only")], templates: [{ latex: "\\lambda" }] },
  { id: "mu", role: "symbol", aliases: [alias("mu", "aggressive_only")], templates: [{ latex: "\\mu" }] },
  { id: "nu", role: "symbol", aliases: [alias("nu", "aggressive_only")], templates: [{ latex: "\\nu" }] },
  { id: "xi", role: "symbol", aliases: [alias("xi", "aggressive_only")], templates: [{ latex: "\\xi" }] },
  { id: "pi", role: "symbol", aliases: [alias("pi", "aggressive_only")], templates: [{ latex: "\\pi" }] },
  { id: "rho", role: "symbol", aliases: [alias("rho", "aggressive_only")], templates: [{ latex: "\\rho" }] },
  { id: "sigma", role: "symbol", aliases: [alias("sigma", "auto"), alias("si", "aggressive_only")], templates: [{ latex: "\\sigma" }] },
  { id: "Sigma", role: "symbol", aliases: [alias("Sigma", "auto")], templates: [{ latex: "\\Sigma" }] },
  { id: "tau", role: "symbol", aliases: [alias("tau", "aggressive_only")], templates: [{ latex: "\\tau" }] },
  {
    id: "phi",
    role: "symbol",
    aliases: [alias("phi", "auto"), alias("ph", "aggressive_only")],
    templates: [
      { latex: "\\varphi" },
      { latex: "\\phi", label: "標準" }
    ]
  },
  { id: "psi", role: "symbol", aliases: [alias("psi", "auto")], templates: [{ latex: "\\psi" }] },
  { id: "omega", role: "symbol", aliases: [alias("omega", "auto"), alias("om", "aggressive_only")], templates: [{ latex: "\\omega" }] },
  { id: "Omega", role: "symbol", aliases: [alias("Omega", "auto")], templates: [{ latex: "\\Omega" }] }
];

/**
 * Parses user-defined one-line alias rules from settings:
 *   同胚 = \cong, \simeq
 *   有向角 = \measuredangle $1
 */
export function parseCustomAliases(raw: string): MathConcept[] {
  const concepts: MathConcept[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const lhs = line.slice(0, eqIdx).trim();
    const rhs = line.slice(eqIdx + 1).trim();
    if (!lhs || !rhs) continue;

    const aliasTerms = lhs
      .split(/[,，|]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const templateTerms = rhs
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (aliasTerms.length === 0 || templateTerms.length === 0) continue;

    const hasSlot = templateTerms.some((t) => t.includes("$1"));
    const role: ConceptRole = hasSlot ? "prefix_geom" : "symbol";

    concepts.push({
      id: `custom_${i}_${aliasTerms[0]}`,
      role,
      aliases: aliasTerms.map((t) => alias(t, "auto")),
      templates: templateTerms.map((latex) => ({ latex }))
    });
  }
  return concepts;
}

export function buildConceptRegistry(customAliasesRaw: string): MathConcept[] {
  const custom = parseCustomAliases(customAliasesRaw);
  // User custom rules take precedence over built-in ones.
  return [...custom, ...BUILTIN_CONCEPTS];
}
