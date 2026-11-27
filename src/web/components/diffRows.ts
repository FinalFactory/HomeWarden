import { diffLines } from "diff";

export type RowType = "ctx" | "add" | "del";

export interface Row {
  type: RowType;
  text: string;
  oldNo?: number;
  newNo?: number;
  /** Index of the change group this row belongs to (for staggered animation). */
  group: number;
}

export type Item = { kind: "row"; row: Row } | { kind: "fold"; id: number; rows: Row[] };

/** Line diff with old/new line numbers; unchanged lines have group 0. */
export function buildRows(before: string, after: string): Row[] {
  const rows: Row[] = [];
  let oldNo = 1;
  let newNo = 1;
  let group = 0;
  for (const part of diffLines(before, after)) {
    const lines = part.value.replace(/\n$/, "").split("\n");
    if (part.added || part.removed) group += 1;
    for (const text of lines) {
      if (part.added) rows.push({ type: "add", text, newNo: newNo++, group });
      else if (part.removed) rows.push({ type: "del", text, oldNo: oldNo++, group });
      else rows.push({ type: "ctx", text, oldNo: oldNo++, newNo: newNo++, group: 0 });
    }
  }
  return rows;
}

/** Collapses long unchanged stretches into expandable folds, keeping `context` lines around changes. */
export function foldRows(rows: Row[], context = 3): Item[] {
  const items: Item[] = [];
  let i = 0;
  let foldId = 0;
  while (i < rows.length) {
    if (rows[i].type !== "ctx") {
      items.push({ kind: "row", row: rows[i++] });
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j].type === "ctx") j++;
    const run = rows.slice(i, j);
    const keepStart = i === 0 ? 0 : context;
    const keepEnd = j === rows.length ? 0 : context;
    if (run.length > keepStart + keepEnd + 2) {
      run.slice(0, keepStart).forEach((row) => items.push({ kind: "row", row }));
      items.push({ kind: "fold", id: foldId++, rows: run.slice(keepStart, run.length - keepEnd) });
      run.slice(run.length - keepEnd).forEach((row) => items.push({ kind: "row", row }));
    } else {
      run.forEach((row) => items.push({ kind: "row", row }));
    }
    i = j;
  }
  return items;
}
