import { useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { DocChange } from "../../shared/protocol";
import { DiffView } from "./DiffView";

interface FileEntry {
  path: string;
  changes: DocChange[];
  latest: DocChange;
}

function groupByFile(docs: DocChange[]): FileEntry[] {
  const map = new Map<string, DocChange[]>();
  for (const d of docs) map.set(d.path, [...(map.get(d.path) ?? []), d]);
  return [...map.entries()]
    .map(([path, changes]) => ({ path, changes, latest: changes[changes.length - 1] }))
    .sort((a, b) => b.latest.time - a.latest.time);
}

function baseName(p: string) {
  return p.split(/[\\/]/).pop() ?? p;
}

function dirName(p: string) {
  const parts = p.split(/[\\/]/);
  parts.pop();
  return parts.join("/");
}

function timeAgo(t: number) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}

export function DocsPanel({ docs }: { docs: DocChange[] }) {
  const files = useMemo(() => groupByFile(docs), [docs]);
  const [follow, setFollow] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [step, setStep] = useState<number | null>(null);

  const newest = files[0];
  // Follow mode jumps to whatever file changed last.
  useEffect(() => {
    if (follow && newest) {
      setSelected(newest.path);
      setStep(null);
    }
  }, [follow, newest?.latest.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const file = files.find((f) => f.path === selected) ?? newest;
  const index = file ? (step ?? file.changes.length - 1) : 0;
  const change = file?.changes[Math.min(index, file.changes.length - 1)];

  return (
    <>
      <div className="panel-head">
        <h2>Live documents</h2>
        <div className="panel-tools">
          <label className="toggle" title="Jump to the newest change automatically">
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
            <span className="toggle-track">
              <span className="toggle-thumb" />
            </span>
            Follow
          </label>
        </div>
      </div>

      {files.length === 0 ? (
        <div className="empty">
          <DocsIllustration />
          <p className="empty-title">No changes yet</p>
          <p className="muted">Files the agent edits show up here live, with every change animated.</p>
        </div>
      ) : (
        <div className="docs">
          <div className="file-strip" role="tablist">
            <AnimatePresence initial={false}>
              {files.map((f) => (
                <motion.button
                  key={f.path}
                  layout
                  role="tab"
                  aria-selected={file?.path === f.path}
                  className={`file-pill ${file?.path === f.path ? "active" : ""}`}
                  initial={{ opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  onClick={() => {
                    setFollow(false);
                    setSelected(f.path);
                    setStep(null);
                  }}
                  title={f.path}
                >
                  <span className="file-name">{baseName(f.path)}</span>
                  {f.changes.length > 1 && <span className="count">{f.changes.length}</span>}
                  <motion.span key={f.latest.id} className="ping" initial={{ scale: 0.5, opacity: 1 }} animate={{ scale: 2.2, opacity: 0 }} transition={{ duration: 0.9 }} />
                </motion.button>
              ))}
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
                  <span className={`tag ${change.source === "tool" ? "tag-tool" : "tag-fs"}`}>{change.tool ?? (change.source === "tool" ? "tool" : "shell")}</span>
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
}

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
