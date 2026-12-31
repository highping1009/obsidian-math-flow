export interface TextRange {
  from: number;
  to: number;
}

/**
 * Checks if a document offset lies inside an exempt Markdown region
 * where automatic math conversion must NEVER trigger:
 * - YAML frontmatter
 * - Fenced code blocks (``` or ~~~)
 * - Inline code (`...`)
 * - WikiLinks ([[...]]) and Markdown links ([...](...))
 * - URLs (https://..., www....)
 * - Calendar dates (2026/12/31 or 2026-12-31)
 */
export function isExemptPosition(docText: string, pos: number): boolean {
  // 1. YAML Frontmatter at start of document
  if (docText.startsWith("---\n") || docText.startsWith("---\r\n")) {
    const endIdx = docText.indexOf("\n---", 3);
    if (endIdx === -1) {
      return true;
    }
    const fmEnd = endIdx + 4;
    if (pos <= fmEnd) return true;
  }

  // 2. Fenced code block check up to pos
  const before = docText.slice(0, pos);
  const lines = before.split("\n");
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (let i = 0; i < lines.length - 1; i++) {
    const trimmed = lines[i].trimStart();
    const match = trimmed.match(/^(`{3,}|~{3,})/);
    if (match) {
      const marker = match[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed.slice(marker.length).trim() === "") {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  if (fenceChar !== null) return true;

  // 3. Line-local checks
  const lineStart = docText.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
  let lineEnd = docText.indexOf("\n", pos);
  if (lineEnd === -1) lineEnd = docText.length;
  const line = docText.slice(lineStart, lineEnd);
  const col = pos - lineStart;

  // 3a. Inline code spans (`...`)
  if (isInsideInlineCode(line, col)) return true;

  // 3b. WikiLinks [[...]]
  if (isInsidePattern(line, col, /\[\[[^\]]*\]\]/g)) return true;

  // 3c. Markdown links [text](url) or image embeds ![alt](url)
  if (isInsidePattern(line, col, /!?\[[^\]]*\]\([^)]*\)/g)) return true;

  // 3d. URLs
  if (isInsidePattern(line, col, /(?:https?:\/\/|www\.)[^\s)>\]]+/g)) return true;

  // 3e. Dates (e.g. 2026/12/31, 2026-12-31)
  if (isInsidePattern(line, col, /\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b/g)) return true;

  return false;
}

function isInsideInlineCode(line: string, col: number): boolean {
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let tickCount = 0;
      while (i + tickCount < line.length && line[i + tickCount] === "`") {
        tickCount++;
      }
      const closeMarker = "`".repeat(tickCount);
      const closeIdx = line.indexOf(closeMarker, i + tickCount);
      if (closeIdx === -1) {
        // Unclosed backtick: protect everything after it while typing inline code
        if (col >= i) return true;
        break;
      }
      const spanEnd = closeIdx + tickCount;
      if (col >= i && col <= spanEnd) return true;
      i = spanEnd;
    } else {
      i++;
    }
  }
  return false;
}

function isInsidePattern(line: string, col: number, regex: RegExp): boolean {
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (col >= start && col <= end) return true;
  }
  return false;
}

/**
 * Finds an existing $...$ or $$...$$ math span containing `col` on a single line, if any.
 */
export function findExistingDollarSpan(
  line: string,
  col: number
): { from: number; to: number; inner: string; display: boolean } | null {
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (line[i] === "$") {
      const display = line[i + 1] === "$";
      const delim = display ? "$$" : "$";
      const contentStart = i + delim.length;
      let j = contentStart;
      let found = -1;
      while (j < line.length) {
        if (line[j] === "\\" && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (display) {
          if (line[j] === "$" && line[j + 1] === "$") {
            found = j;
            break;
          }
        } else if (line[j] === "$") {
          found = j;
          break;
        }
        j++;
      }
      if (found !== -1) {
        const spanEnd = found + delim.length;
        if (col >= i && col <= spanEnd) {
          return {
            from: i,
            to: spanEnd,
            inner: line.slice(contentStart, found),
            display
          };
        }
        i = spanEnd;
        continue;
      }
    }
    i++;
  }
  return null;
}

/**
 * Checks if a line consists solely of the candidate range (ignoring leading/trailing spaces).
 */
export function isStandaloneLine(line: string, fromCol: number, toCol: number): boolean {
  const before = line.slice(0, fromCol).trim();
  const after = line.slice(toCol).trim();
  return before.length === 0 && after.length === 0;
}
