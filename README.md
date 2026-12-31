# Math Flow for Obsidian

**Math Flow** is a minimalist, macOS-first Obsidian plugin designed for rigorous mathematics problem solving (Olympiad & university-level math) with zero mode-switching friction.

All output stays **100% native Markdown, standard LaTeX (`$...$` / `$$...$$`), standalone SVG, and standard Canvas JSON**—your notes remain fully portable even without the plugin.

---

## Key Features

### 1. Zero-`$` IME-Like LaTeX Conversion
* **No manual `$` / `$$` trigger required**: Type natural spoken terms and mathematical structures directly in prose (e.g., `設x屬於RR且角ABC=90度`, `三角形ABC`, `x^2n`, `(a+b)/c`, `=>`, `<=>`).
* **Live Composition Span**: Active spans display a `2.25px` rounded accent underline with smooth left-to-right expansion (`260ms`) and rightward exit (`320ms`), respecting `prefers-reduced-motion`. Continuing to type at the tail re-parses in place without premature truncation (`三角形` → `三角形ABC`, `<=` → `<=>`).
* **Fast, Digit-Safe Candidate Switching & Distinct Revert UI**:
  * Press **`⌥ + Space`** (configurable) to cycle rendered math candidates (e.g., `\angle ABC` ⇄ `\measuredangle ABC` ⇄ `\sphericalangle ABC`, or `\frac{a}{b}` ⇄ `a/b`) in a compact single-row capsule.
  * Press **`Backspace`** (or click the visually distinct right-side `↩` monospace revert chip) to instantly restore the original raw text.
  * **Never hijacks digit keys `1–9`**, so typing `角1` or `x^2` never misfires.
* **Three Conversion Modes**: `Off`, `Auto` (default—high-confidence auto-convert + subtle convertible underline for medium-confidence expressions), and `Aggressive`.
* **Local Adaptive Learning**: Learns preferred candidates and automatically suppresses frequently reverted false positives locally in your vault.
* **Safe Exemption Zones**: Never triggers inside YAML frontmatter, fenced code blocks, inline code, URLs, calendar dates, or `[[WikiLinks]]`.

### 2. Borderless In-Document SVG Geometry (`⌘ + D`)
* Press **`⌘ + D`** to insert a transparent, theme-adaptive interactive SVG figure (`![[math-fig-*.svg]]`) right inside your note—no separate canvas tab required.
* **Pure Trackpad Zero-Modifier State Machine**:
  * **Blank tap**: Create auto-labeled point (`A, B, C...`; circle centers default to `O`).
  * **Blank drag** (press-drag or macOS Three-Finger Drag): Modeless recognition for line segments, circles (algebraic least-squares fit), angle/right-angle arcs (`∟`), and scribble-to-erase.
  * **Tap existing point → glide effortlessly → tap target**: Zero-pressure precision line drawing with 6 snap targets (vertices, midpoints, line/circle intersections, perpendicular foot, horizontal/vertical axis lock).
  * **Drag existing point**: Move vertex smoothly; **double-tap** segment/circle to toggle dashed auxiliary line; **double-tap** vertex to rename (`O_1`, `P'`).
  * **Zero Scroll Trap**: Two-finger scrolling always scrolls your Obsidian note natively.
* **Lossless Portable SVG**: Geometry data is embedded inside `<metadata data-math-flow="...">`, so diagrams render cleanly in Reading View, PDF export, and Obsidian Mobile.

### 3. Exact Inline Arithmetic (`=`)
* Type any pure numeric expression followed by `=` (e.g., `17 * 24 =`, `3/7 + 5/14 =`, `2^20 - 1 =`) to preview the exact rational/integer result as faint ghost text.
* Press **`Tab`** to accept; press **`⌥ + =`** or click the ghost text to toggle exact fraction vs. decimal. Never triggers on algebraic variables (`x = 5`) or dates.

### 4. Native Obsidian Canvas Enhancements
* All editor features (IME LaTeX conversion, inline arithmetic, `⌘ + D` geometry) work seamlessly inside Canvas text cards.
* Canvas edge labels automatically convert logic shorthand (`=>` → `⇒`, `<=>` → `⇔`, `垂直` → `⊥`, `矛盾` → `⊥ 矛盾`).
* **Synthesize Proof to Markdown**: Command to topologically sort selected Canvas cards (Kahn's algorithm with spatial fallback) and copy a clean linear Markdown proof draft to the clipboard.

---

## Transparency Notice (Optional macOS Haptic Helper)

Math Flow is marked `isDesktopOnly: true` because it optionally supports macOS Force Touch trackpad haptic feedback when geometric strokes snap or complete recognition.

* **What it runs**: On macOS only, if you click **Compile Helper** in Settings, the plugin invokes Apple's local system Swift compiler (`swiftc -O -framework AppKit`) to compile a ~15-line local helper (`haptic-helper`) that calls `NSHapticFeedbackManager.defaultPerformer.perform(...)`.
* **Privacy & Offline**: Everything runs 100% locally with zero network requests and zero telemetry.
* **Graceful Fallback**: If you do not compile the helper, disable haptics in Settings, or use Windows/Linux, Math Flow degrades gracefully to a subtle visual snap pulse.

---

## Installation

### Via Obsidian Community Plugins (once approved)
1. Open **Settings → Community plugins → Browse**.
2. Search for **Math Flow**, install, and enable.

### Via BRAT (Beta Testing)
1. Install the **BRAT** community plugin.
2. Add beta plugin repository: `highping1009/obsidian-math-flow`.

### Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [GitHub Release](https://github.com/highping1009/obsidian-math-flow/releases).
2. Copy them into `<your-vault>/.obsidian/plugins/math-flow/`.
3. Reload Obsidian and enable **Math Flow** in Settings.

---

## License

MIT License — see [LICENSE](LICENSE).
