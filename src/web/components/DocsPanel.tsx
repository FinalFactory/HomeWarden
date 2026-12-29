import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { DocChange, DocSource } from "../../shared/protocol";
import { timeAgo } from "./ChatSwitcher";
import { DiffView } from "./DiffView";

interface FileEntry {
  path: string;
  changes: DocChange[];
  latest: DocChange;
}

function groupByFile(docs: DocChange[]): FileEntry[] {
  const map = new Map<string, DocChange[]>();
  for (const d of docs) {
    let list = map.get(d.path);
    if (!list) {
      list = [];
      map.set(d.path, list);
    }
    list.push(d);
  }
  return [...map.entries()]
    .map(([path, changes]) => ({ path, changes, latest: changes[changes.length - 1] }))
    .sort((a, b) => b.latest.time - a.latest.time);
}

const SOURCE_TAG: Record<DocSource, { label: string; className: string }> = {
  tool: { label: "tool", className: "tag-tool" },
  filesystem: { label: "shell", className: "tag-fs" },
  owner: { label: "you", className: "tag-owner" },
};

function baseName(p: string) {
  return p.split(/[\\/]/).pop() ?? p;
}

function dirName(p: string) {
  const parts = p.split(/[\\/]/);
  parts.pop();
  return parts.join("/");
}

interface DocsPanelProps {
  docs: DocChange[];
  onClose: (path: string) => void;
  onClear: () => void;
  headerLeft?: ReactNode;
}

export const DocsPanel = memo(function DocsPanel({ docs, onClose, onClear, headerLeft }: DocsPanelProps) {
  const files = useMemo(() => groupByFile(docs), [docs]);
  const [follow, setFollow] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [step, setStep] = useState<number | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);

  const newest = files[0];
  // Follow mode jumps to whatever file changed last.
  useEffect(() => {
    if (follow && newest) {
      setSelected(newest.path);
      setStep(null);
    }
  }, [follow, newest?.latest.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // If the selected file was removed remotely (other tab, TTL prune, chat delete), fall back cleanly.
  useEffect(() => {
    if (selected && !files.some((f) => f.path === selected)) {
      setSelected(newest?.path ?? null);
      setStep(null);
    }
  }, [files, selected, newest]);

  // Translate vertical mouse-wheel scrolling into horizontal scrolling on the overflowing file strip.
  const hasFiles = files.length > 0;
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * el.clientWidth : e.deltaY;
        el.scrollLeft += delta;
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [hasFiles]);

  const file = files.find((f) => f.path === selected) ?? newest;
  const index = file ? Math.min(step ?? file.changes.length - 1, file.changes.length - 1) : 0;
  const change = file?.changes[index];

  const handleClose = (path: string) => {
    if (file?.path === path) {
      const idx = files.findIndex((f) => f.path === path);
      const neighbor = files[idx + 1] ?? files[idx - 1] ?? null;
      setSelected(neighbor?.path ?? null);
      setStep(null);
    }
    onClose(path);
  };

  const handleClear = () => {
    setSelected(null);
    setStep(null);
    onClear();
  };

  return (
    <>
      <div className="panel-head">
        {headerLeft ?? <h2>Live documents</h2>}
        <div className="panel-tools">
          {hasFiles && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={handleClear} title="Clear all documents from this list">
              Clear
            </button>
          )}
          <label className="toggle" title="Jump to the newest change automatically">
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
            <span className="toggle-track">
              <span className="toggle-thumb" />
            </span>
            Follow
          </label>
        </div>
      </div>

      {!hasFiles ? (
        <div className="empty">
          <DocsIllustration />
          <p className="empty-title">No changes yet</p>
          <p className="muted">Files the agent edits show up here live, with every change animated.</p>
        </div>
      ) : (
        <div className="docs">
          <div className="file-strip" role="tablist" ref={stripRef}>
            <AnimatePresence initial={false}>
              {files.map((f) => {
                const name = baseName(f.path);
                const active = file?.path === f.path;
                return (
                  <motion.div
                    key={f.path}
                    className={`file-pill ${active ? "active" : ""}`}
                    initial={{ opacity: 0, scale: 0.9 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.9 }}
                    transition={{ duration: 0.15 }}
                    onMouseDown={(e) => {
                      if (e.button === 1) e.preventDefault();
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        handleClose(f.path);
                      }
                    }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className="file-pill-select"
                      onClick={() => {
                        setFollow(false);
                        setSelected(f.path);
                        setStep(null);
                      }}
                      title={f.path}
                    >
                      <span className="file-name">{name}</span>
                      {f.changes.length > 1 && <span className="count">{f.changes.length}</span>}
                    </button>
                    <button
                      type="button"
                      className="file-pill-close"
                      aria-label={`Close ${name}`}
                      title="Close"
                      onClick={() => handleClose(f.path)}
                    >
                      ×
                    </button>
                    <motion.span
                      key={f.latest.id}
                      className="ping"
                      initial={{ scale: 0.5, opacity: 1 }}
                      animate={{ scale: 2.2, opacity: 0 }}
                      transition={{ duration: 0.9 }}
                    />
                  </motion.div>
                );
              })}
            </AnimatePresence>
          </div>

          {file && change && (
            <div className="doc-view">
              <div className="doc-meta">
                <div className="doc-path">
                  <span className="muted">{dirName(file.path)}/</span>
                  <strong>{baseName(file.path)}</strong>
                </div>
                <div className="doc-sub">
                  <span className={`tag ${SOURCE_TAG[change.source].className}`}>{change.tool ?? SOURCE_TAG[change.source].label}</span>
                  <span className="muted">{timeAgo(change.time)}</span>
                </div>
              </div>
              {file.changes.length > 1 && (
                <div className="history" aria-label="Change history">
                  {file.changes.map((c, i) => (
                    <button
                      key={c.id}
                      className={`history-dot ${i === index ? "active" : ""}`}
                      onClick={() => {
                        setFollow(false);
                        setStep(i);
                      }}
                      title={`Change ${i + 1} · ${new Date(c.time).toLocaleTimeString()}`}
                    />
                  ))}
                  <span className="muted small">
                    change {index + 1} of {file.changes.length}
                  </span>
                </div>
              )}
              <AnimatePresence mode="wait">
                <motion.div key={change.id} className="doc-diff" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }}>
                  <DiffView before={change.before} after={change.after} />
                </motion.div>
              </AnimatePresence>
            </div>
          )}
        </div>
      )}
    </>
  );
});

function DocsIllustration() {
  return (
    <svg width="96" height="72" viewBox="0 0 96 72" fill="none" aria-hidden className="illustration">
      <rect x="18" y="6" width="52" height="60" rx="8" stroke="currentColor" strokeOpacity=".35" strokeWidth="2" />
      <rect x="28" y="20" width="26" height="4" rx="2" fill="var(--green)" fillOpacity=".7" />
      <rect x="28" y="30" width="32" height="4" rx="2" fill="currentColor" fillOpacity=".25" />
      <rect x="28" y="40" width="20" height="4" rx="2" fill="var(--red)" fillOpacity=".7" />
      <rect x="28" y="50" width="28" height="4" rx="2" fill="currentColor" fillOpacity=".25" />
      <circle cx="74" cy="52" r="12" fill="var(--surface-2)" stroke="var(--teal)" strokeWidth="2" />
      <path d="m69 52 3.5 3.5L79 49" stroke="var(--teal)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
