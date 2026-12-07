import { memo, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import { buildRows, foldRows, type Row } from "./diffRows";

const ANIMATE_MAX_ROWS = 600;

export const DiffView = memo(function DiffView({ before, after }: { before: string | null; after: string | null }) {
  const rows = useMemo(() => buildRows(before ?? "", after ?? ""), [before, after]);
  const items = useMemo(() => foldRows(rows), [rows]);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const firstChange = useRef<HTMLDivElement>(null);
  const animate = rows.length <= ANIMATE_MAX_ROWS;
  const stats = useMemo(
    () => ({ add: rows.filter((r) => r.type === "add").length, del: rows.filter((r) => r.type === "del").length }),
    [rows],
  );

  useEffect(() => {
    firstChange.current?.scrollIntoView({ block: "center", behavior: animate ? "smooth" : "auto" });
  }, [rows, animate]);

  let markedFirst = false;
  const renderRow = (row: Row, key: string) => {
    const isFirst = !markedFirst && row.type !== "ctx";
    if (isFirst) markedFirst = true;
    const shouldAnimate = animate && row.type !== "ctx";
    const delay = shouldAnimate ? Math.min(row.group * 0.12, 1.2) : 0;
    const cells = (
      <>
        <span className="ln">{row.oldNo ?? ""}</span>
        <span className="ln">{row.newNo ?? ""}</span>
        <span className="sign">{row.type === "add" ? "+" : row.type === "del" ? "−" : ""}</span>
        <span className="code">
          {row.text || " "}
          {shouldAnimate && (
            <motion.i
              className="flash"
              initial={{ opacity: 0.9 }}
              animate={{ opacity: 0 }}
              transition={{ delay: delay + 0.2, duration: 1.4 }}
            />
          )}
        </span>
      </>
    );
    if (!shouldAnimate) {
      return (
        <div key={key} ref={isFirst ? firstChange : undefined} className={`diff-row diff-${row.type}`}>
          {cells}
        </div>
      );
    }
    return (
      <motion.div
        key={key}
        ref={isFirst ? firstChange : undefined}
        className={`diff-row diff-${row.type}`}
        initial={{ opacity: 0, x: row.type === "add" ? -10 : 0 }}
        animate={{ opacity: 1, x: 0 }}
        transition={{ delay, duration: 0.28, ease: "easeOut" }}
      >
        {cells}
      </motion.div>
    );
  };

  return (
    <div className="diff">
      <div className="diff-stats">
        {before === null && after !== null && <span className="tag tag-new">new file</span>}
        {after === null && <span className="tag tag-del">deleted</span>}
        <span className="plus">+{stats.add}</span>
        <span className="minus">−{stats.del}</span>
      </div>
      <div className="diff-body mono">
        {items.map((item) =>
          item.kind === "row" ? (
            renderRow(item.row, `r-${item.row.oldNo ?? ""}-${item.row.newNo ?? ""}-${item.row.type}`)
          ) : open.has(item.id) ? (
            item.rows.map((row) => renderRow(row, `f-${row.oldNo}-${row.newNo}`))
          ) : (
            <button key={`fold-${item.id}`} className="diff-fold" onClick={() => setOpen((prev) => new Set(prev).add(item.id))}>
              ⋯ {item.rows.length} unchanged lines
            </button>
          ),
        )}
      </div>
    </div>
  );
});
