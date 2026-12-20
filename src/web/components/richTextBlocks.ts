export type TableAlign = "left" | "center" | "right";

export type RichBlock =
  | { type: "heading"; text: string }
  | { type: "list"; items: string[] }
  | { type: "paragraph"; text: string }
  | { type: "table"; headers: string[]; align: Array<TableAlign | undefined>; rows: string[][] };

const HEADING_RE = /^\s*#{1,6}\s+(.+)$/;
const BULLET_RE = /^\s*[-*]\s+(.+)$/;
const DELIM_CELL_RE = /^:?-{1,}:?$/;

/**
 * Split a Markdown pipe-table row into trimmed cells.
 * Returns null if the line has no unescaped separator pipe outside inline code spans.
 */
export function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const cells: string[] = [];
  let cur = "";
  let separatorCount = 0;
  let lastSeparatorAtEnd = false;
  const hasLeadingPipe = trimmed[0] === "|";

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "`") {
      const close = trimmed.indexOf("`", i + 1);
      if (close > i + 1) {
        cur += "`";
        for (let j = i + 1; j < close; j++) {
          if (trimmed[j] === "\\" && trimmed[j + 1] === "|") {
            cur += "|";
            j++;
          } else {
            cur += trimmed[j];
          }
        }
        cur += "`";
        i = close;
        continue;
      }
    }
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(cur);
      cur = "";
      separatorCount++;
      lastSeparatorAtEnd = i === trimmed.length - 1;
      continue;
    }
    cur += ch;
  }

  if (separatorCount === 0) return null;
  cells.push(cur);

  if (hasLeadingPipe) cells.shift();
  if (lastSeparatorAtEnd && cells.length > 0) cells.pop();
  if (cells.length === 0) return null;

  return cells.map((c) => c.trim());
}

/** Parse a GFM table delimiter row (`|---|:---:|---:|`) matching the header column count. */
export function parseTableDelimiter(line: string, expectedCols: number): Array<TableAlign | undefined> | null {
  const cells = splitTableRow(line);
  if (!cells || cells.length !== expectedCols) return null;

  const align: Array<TableAlign | undefined> = [];
  for (const cell of cells) {
    if (!DELIM_CELL_RE.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) align.push("center");
    else if (right) align.push("right");
    else if (left) align.push("left");
    else align.push(undefined);
  }
  return align;
}

/** Parse headings, bullet lists, GFM pipe tables, and paragraphs from non-fenced Markdown. */
export function parseBlocks(text: string): RichBlock[] {
  const out: RichBlock[] = [];
  let para: string[] = [];
  let list: string[] = [];

  const flushPara = () => {
    if (para.length) out.push({ type: "paragraph", text: para.join("\n") });
    para = [];
  };
  const flushList = () => {
    if (list.length) out.push({ type: "list", items: list });
    list = [];
  };

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = HEADING_RE.exec(line);
    const bullet = BULLET_RE.exec(line);

    if (heading) {
      flushPara();
      flushList();
      out.push({ type: "heading", text: heading[1] });
    } else if (bullet) {
      flushPara();
      list.push(bullet[1]);
    } else if (!line.trim()) {
      flushPara();
      flushList();
    } else {
      const headers = i + 1 < lines.length ? splitTableRow(line) : null;
      const align = headers ? parseTableDelimiter(lines[i + 1], headers.length) : null;
      if (headers && align) {
        flushPara();
        flushList();
        const rows: string[][] = [];
        let j = i + 2;
        while (j < lines.length) {
          const rowLine = lines[j];
          if (!rowLine.trim() || HEADING_RE.test(rowLine) || BULLET_RE.test(rowLine)) break;
          const cells = splitTableRow(rowLine);
          if (!cells) break;
          const row = cells.slice(0, headers.length);
          while (row.length < headers.length) row.push("");
          rows.push(row);
          j++;
        }
        out.push({ type: "table", headers, align, rows });
        i = j - 1;
      } else {
        flushList();
        para.push(line);
      }
    }
  }

  flushPara();
  flushList();
  return out;
}
