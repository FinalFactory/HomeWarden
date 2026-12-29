import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { TerminalEntry } from "../../shared/protocol";

const ALL_TAB = "__all__";

interface ConnectionGroup {
  connection: string;
  entries: TerminalEntry[];
  latest: TerminalEntry;
  running: boolean;
}

function groupByConnection(terminals: TerminalEntry[]): ConnectionGroup[] {
  const map = new Map<string, TerminalEntry[]>();
  for (const t of terminals) {
    let list = map.get(t.connection);
    if (!list) {
      list = [];
      map.set(t.connection, list);
    }
    list.push(t);
  }
  return [...map.entries()]
    .map(([connection, entries]) => ({
      connection,
      entries,
      latest: entries[entries.length - 1],
      running: entries.some((e) => e.status === "running"),
    }))
    .sort((a, b) => b.latest.startedAt - a.latest.startedAt);
}

interface TerminalPanelProps {
  terminals: TerminalEntry[];
  onClose: (connection: string) => void;
  onClear: () => void;
  chatTitles: Record<string, string>;
  onOpenChat: (id: string) => void;
  headerLeft?: ReactNode;
}

export const TerminalPanel = memo(function TerminalPanel({
  terminals,
  onClose,
  onClear,
  chatTitles,
  onOpenChat,
  headerLeft,
}: TerminalPanelProps) {
  const groups = useMemo(() => groupByConnection(terminals), [terminals]);
  const [follow, setFollow] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  const newest = groups[0];
  const latestEntry = terminals[terminals.length - 1];

  // Follow mode switches to whichever connection ran most recently.
  useEffect(() => {
    if (follow && newest && selected !== ALL_TAB) {
      setSelected(newest.connection);
    }
  }, [follow, newest?.connection, latestEntry?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fall back cleanly when the selected connection tab is closed remotely.
  useEffect(() => {
    if (selected && selected !== ALL_TAB && !groups.some((g) => g.connection === selected)) {
      setSelected(newest?.connection ?? null);
    }
  }, [groups, selected, newest]);

  // Translate vertical mouse-wheel scrolling into horizontal scrolling on the connection strip.
  const hasEntries = terminals.length > 0;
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
  }, [hasEntries]);

  const activeConnection = selected === ALL_TAB && groups.length > 1 ? ALL_TAB : (groups.find((g) => g.connection === selected)?.connection ?? newest?.connection ?? null);
  const visibleEntries = useMemo(() => {
    if (!activeConnection) return [];
    if (activeConnection === ALL_TAB) return terminals;
    return groups.find((g) => g.connection === activeConnection)?.entries ?? [];
  }, [activeConnection, groups, terminals]);

  // Auto-scroll terminal viewport to bottom when following or switching tabs.
  useEffect(() => {
    const el = viewportRef.current;
    if (el && (follow || stickRef.current)) {
      el.scrollTop = el.scrollHeight;
    }
  }, [visibleEntries, activeConnection, follow]);

  const handleClose = (connection: string) => {
    if (activeConnection === connection) {
      const idx = groups.findIndex((g) => g.connection === connection);
      const neighbor = groups[idx + 1] ?? groups[idx - 1] ?? null;
      setSelected(neighbor?.connection ?? null);
    }
    onClose(connection);
  };

  const handleClear = () => {
    setSelected(null);
    onClear();
  };

  return (
    <>
      <div className="panel-head">
        {headerLeft ?? <h2>Terminal</h2>}
        <div className="panel-tools">
          {hasEntries && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={handleClear} title="Clear all terminal output">
              Clear
            </button>
          )}
          <label className="toggle" title="Jump to the newest command and scroll automatically">
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
            <span className="toggle-track">
              <span className="toggle-thumb" />
            </span>
            Follow
          </label>
        </div>
      </div>

      {!hasEntries ? (
        <div className="empty">
          <TerminalIllustration />
          <p className="empty-title">No terminal activity yet</p>
          <p className="muted">SSH commands and shell output from the agent appear here live, grouped into tabs per connection.</p>
        </div>
      ) : (
        <div className="term-panel">
          <div className="file-strip" role="tablist" aria-label="Terminal connections" ref={stripRef}>
            {groups.length > 1 && (
              <div className={`file-pill term-tab ${activeConnection === ALL_TAB ? "active" : ""}`}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeConnection === ALL_TAB}
                  className="file-pill-select term-tab-only"
                  onClick={() => {
                    setSelected(ALL_TAB);
                    stickRef.current = true;
                  }}
                  title="All connections interleaved"
                >
                  <span className="file-name">All</span>
                  <span className="count">{terminals.length}</span>
                </button>
              </div>
            )}
            <AnimatePresence initial={false}>
              {groups.map((g) => {
                const active = activeConnection === g.connection;
                const isLocal = g.connection === "local";
                return (
                  <motion.div
                    key={g.connection}
                    className={`file-pill term-tab ${active ? "active" : ""}`}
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
                        handleClose(g.connection);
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
                        setSelected(g.connection);
                        stickRef.current = true;
                      }}
                      title={isLocal ? "Local workspace shell" : `SSH connection: ${g.connection}`}
                    >
                      {g.running ? <span className="term-running-dot" aria-label="running" /> : isLocal ? <LocalIcon /> : <HostIcon />}
                      <span className="file-name">{g.connection}</span>
                      <span className="count">{g.entries.length}</span>
                    </button>
                    <button
                      type="button"
                      className="file-pill-close"
                      aria-label={`Close ${g.connection}`}
                      title="Close connection tab"
                      onClick={() => handleClose(g.connection)}
                    >
                      ×
                    </button>
                  </motion.div>
                );
              })}
            </AnimatePresence>
          </div>

          <div
            className="term-viewport mono"
            ref={viewportRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
            }}
          >
            {visibleEntries.map((entry) => (
              <TerminalBlock
                key={entry.id}
                entry={entry}
                showHost={activeConnection === ALL_TAB}
                chatTitle={chatTitles[entry.conversationId]}
                onOpenChat={onOpenChat}
              />
            ))}
          </div>
        </div>
      )}
    </>
  );
});

const TerminalBlock = memo(function TerminalBlock({
  entry,
  showHost,
  chatTitle,
  onOpenChat,
}: {
  entry: TerminalEntry;
  showHost: boolean;
  chatTitle?: string;
  onOpenChat: (id: string) => void;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  const displayCommand = !showRaw && entry.remoteCommand ? entry.remoteCommand : entry.command;
  const hasOutput = entry.stdout.length > 0 || entry.stderr.length > 0;

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(entry.command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <article className={`term-entry term-${entry.status}`}>
      <div className="term-prompt-row">
        <div className="term-prompt-line">
          <span className={`term-host ${entry.connection === "local" ? "term-host-local" : ""}`}>
            {entry.connection}
          </span>
          <span className="term-sigil" aria-hidden>
            $
          </span>
          <code className="term-cmd" title={entry.remoteCommand ? `Full AI input: ${entry.command}` : undefined}>
            {displayCommand}
          </code>
        </div>
        <div className="term-meta">
          {showHost && entry.remoteCommand && !showRaw && <span className="term-badge">ssh</span>}
          {entry.remoteCommand && (
            <button
              type="button"
              className="term-mini-btn"
              onClick={() => setShowRaw((v) => !v)}
              title={showRaw ? "Show remote command" : "Show full raw Bash input"}
            >
              {showRaw ? "remote" : "raw"}
            </button>
          )}
          <button type="button" className="term-mini-btn" onClick={() => void copyCommand()} title="Copy exact AI command">
            {copied ? "copied" : "copy"}
          </button>
          {chatTitle && (
            <button type="button" className="term-mini-btn term-chat-link" onClick={() => onOpenChat(entry.conversationId)} title="Open this chat">
              {chatTitle}
            </button>
          )}
          <TerminalStatusBadge entry={entry} />
          <time className="muted">{new Date(entry.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time>
        </div>
      </div>

      {entry.status === "running" && !hasOutput && (
        <div className="term-running-line muted">
          <span className="term-cursor" aria-hidden /> running...
        </div>
      )}

      {entry.stdout && (
        <pre className="term-out term-stdout">
          <AnsiText text={entry.stdout} />
        </pre>
      )}

      {entry.stderr && (
        <pre className="term-out term-stderr">
          {entry.stdout && <span className="term-stream-label">stderr</span>}
          <AnsiText text={entry.stderr} />
        </pre>
      )}

      {entry.status !== "running" && !hasOutput && <div className="term-empty-out muted">(no output)</div>}
    </article>
  );
});

function TerminalStatusBadge({ entry }: { entry: TerminalEntry }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (entry.status !== "running") return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [entry.status]);

  if (entry.status === "running") {
    const secs = Math.max(0, Math.floor((now - entry.startedAt) / 1000));
    return <span className="term-status term-st-running">running · {secs}s</span>;
  }
  const dur = entry.durationMs !== undefined ? formatDuration(entry.durationMs) : null;
  if (entry.status === "done") {
    return <span className="term-status term-st-done">{dur ? `✓ ${dur}` : "✓"}</span>;
  }
  if (entry.status === "interrupted") {
    return <span className="term-status term-st-interrupted">stopped{dur ? ` · ${dur}` : ""}</span>;
  }
  return (
    <span className="term-status term-st-error">
      {entry.exitCode !== undefined ? `exit ${entry.exitCode}` : "error"}
      {dur ? ` · ${dur}` : ""}
    </span>
  );
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}

/** Safe zero-dependency ANSI SGR renderer: converts color/bold codes into spans and strips other escapes. */
const ANSI_RE = /\x1b(?:\[([0-9;]*)([A-Za-z])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

const FG_CLASS: Record<number, string> = {
  30: "ansi-fg-black",
  31: "ansi-fg-red",
  32: "ansi-fg-green",
  33: "ansi-fg-yellow",
  34: "ansi-fg-blue",
  35: "ansi-fg-magenta",
  36: "ansi-fg-cyan",
  37: "ansi-fg-white",
  90: "ansi-fg-bright-black",
  91: "ansi-fg-red",
  92: "ansi-fg-green",
  93: "ansi-fg-yellow",
  94: "ansi-fg-blue",
  95: "ansi-fg-magenta",
  96: "ansi-fg-cyan",
  97: "ansi-fg-white",
};

interface AnsiSpan {
  text: string;
  className: string;
}

function parseAnsi(input: string): AnsiSpan[] {
  if (!input.includes("\x1b")) return [{ text: input, className: "" }];
  const spans: AnsiSpan[] = [];
  let bold = false;
  let dim = false;
  let fg = "";
  let last = 0;

  const push = (text: string) => {
    if (!text) return;
    const cls = [bold ? "ansi-bold" : "", dim ? "ansi-dim" : "", fg].filter(Boolean).join(" ");
    const prev = spans[spans.length - 1];
    if (prev && prev.className === cls) prev.text += text;
    else spans.push({ text, className: cls });
  };

  ANSI_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ANSI_RE.exec(input)) !== null) {
    if (m.index > last) push(input.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2] !== "m") continue;
    const codes = (m[1] || "0").split(";").map((c) => Number.parseInt(c || "0", 10));
    for (const c of codes) {
      if (c === 0) {
        bold = false;
        dim = false;
        fg = "";
      } else if (c === 1) bold = true;
      else if (c === 2) dim = true;
      else if (c === 22) {
        bold = false;
        dim = false;
      } else if (c === 39) fg = "";
      else if (FG_CLASS[c]) fg = FG_CLASS[c];
    }
  }
  if (last < input.length) push(input.slice(last));
  return spans;
}

const AnsiText = memo(function AnsiText({ text }: { text: string }) {
  const spans = useMemo(() => parseAnsi(text), [text]);
  return (
    <>
      {spans.map((s, i) =>
        s.className ? (
          <span key={i} className={s.className}>
            {s.text}
          </span>
        ) : (
          s.text
        ),
      )}
    </>
  );
});

function HostIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="2" y="3" width="20" height="8" rx="2" />
      <rect x="2" y="13" width="20" height="8" rx="2" />
      <path d="M6 7h.01M6 17h.01" />
    </svg>
  );
}

function LocalIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  );
}

function TerminalIllustration() {
  return (
    <svg width="96" height="72" viewBox="0 0 96 72" fill="none" aria-hidden className="illustration">
      <rect x="10" y="10" width="76" height="52" rx="8" stroke="currentColor" strokeOpacity=".35" strokeWidth="2" />
      <path d="M10 22h76" stroke="currentColor" strokeOpacity=".2" strokeWidth="1.5" />
      <circle cx="20" cy="16" r="2" fill="var(--red)" fillOpacity=".6" />
      <circle cx="27" cy="16" r="2" fill="var(--amber)" fillOpacity=".6" />
      <circle cx="34" cy="16" r="2" fill="var(--green)" fillOpacity=".6" />
      <path d="m22 34 7 5-7 5" stroke="var(--teal)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="34" y="42" width="18" height="3.5" rx="1.75" fill="currentColor" fillOpacity=".35" />
      <rect x="22" y="51" width="44" height="3.5" rx="1.75" fill="currentColor" fillOpacity=".2" />
    </svg>
  );
}
