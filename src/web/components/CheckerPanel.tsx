import { memo, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { AUTO_APPROVE_LEVELS, type AutoApproveLevel, type CheckEntry, type CheckStage, type ClientEvent } from "../../shared/protocol";
import { toolLabel } from "../toolLabel";

type Filter = "all" | "attention";

const AUTO_APPROVE_META: Record<AutoApproveLevel, { label: string; hint: string }> = {
  none: { label: "None", hint: "Ask you before every checked action" },
  low: { label: "Low", hint: "Auto-approve low-risk actions only" },
  mid: { label: "Mid", hint: "Auto-approve low & medium-risk actions" },
  high: { label: "High", hint: "Auto-approve up to high risk (denies & secrets still stop)" },
};

interface ChatLink {
  /** Chat titles by id; empty when there is only one chat, so no labels are shown. */
  chatTitles: Record<string, string>;
  onOpenChat: (id: string) => void;
}

export const CheckerPanel = memo(function CheckerPanel({
  checks,
  send,
  autoApprove,
  onAutoApprove,
  chatTitles,
  onOpenChat,
}: {
  checks: CheckEntry[];
  send: (ev: ClientEvent) => boolean;
  autoApprove: AutoApproveLevel;
  onAutoApprove: (level: AutoApproveLevel) => void;
} & ChatLink) {
  const [filter, setFilter] = useState<Filter>("all");
  const ordered = useMemo(() => {
    const list = [...checks].reverse();
    // Waiting items always first.
    list.sort((a, b) => Number(b.status === "waiting") - Number(a.status === "waiting"));
    return filter === "all" ? list : list.filter((c) => c.status === "waiting" || c.status === "denied");
  }, [checks, filter]);

  const counts = useMemo(
    () => ({
      allowed: checks.filter((c) => c.status === "allowed").length,
      denied: checks.filter((c) => c.status === "denied").length,
      waiting: checks.filter((c) => c.status === "waiting").length,
    }),
    [checks],
  );

  return (
    <>
      <div className="panel-head">
        <h2>Checker</h2>
        <div className="segmented" role="tablist">
          {(["all", "attention"] as const).map((f) => (
            <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? "active" : ""} onClick={() => setFilter(f)}>
              {f === "all" ? "All" : "Attention"}
              {filter === f && <motion.i layoutId="seg" className="seg-bg" />}
            </button>
          ))}
        </div>
      </div>
      <div className="auto-approve-bar">
        <div className="auto-approve-row">
          <span className="auto-approve-label">Auto-approve</span>
          <div className="seg seg-auto" role="radiogroup" aria-label="Auto-approve level">
            {AUTO_APPROVE_LEVELS.map((lvl) => (
              <button
                key={lvl}
                type="button"
                role="radio"
                aria-checked={autoApprove === lvl}
                className={autoApprove === lvl ? `on lvl-${lvl}` : ""}
                title={AUTO_APPROVE_META[lvl].hint}
                onClick={() => autoApprove !== lvl && onAutoApprove(lvl)}
              >
                {AUTO_APPROVE_META[lvl].label}
              </button>
            ))}
          </div>
        </div>
        <span className="auto-approve-hint muted">{AUTO_APPROVE_META[autoApprove].hint}</span>
      </div>
      <div className="checker-stats">
        <Stat label="allowed" value={counts.allowed} tone="green" />
        <Stat label="waiting" value={counts.waiting} tone="amber" />
        <Stat label="denied" value={counts.denied} tone="red" />
      </div>
      <div className="check-list">
        {ordered.length === 0 && (
          <div className="empty">
            <p className="empty-title">{filter === "all" ? "Nothing reviewed yet" : "All clear"}</p>
            <p className="muted">
              Every action the agent wants to take passes fixed rules, then this independent checker. It only sees your messages and the action, never
              what the agent read.
            </p>
          </div>
        )}
        <AnimatePresence initial={false}>
          {ordered.map((c) => (
            <CheckCard
              key={c.id}
              entry={c}
              send={send}
              chatTitle={c.conversationId ? chatTitles[c.conversationId] : undefined}
              onOpenChat={onOpenChat}
            />
          ))}
        </AnimatePresence>
      </div>
    </>
  );
});

function Stat({ label, value, tone }: { label: string; value: number; tone: string }) {
  return (
    <div className={`stat stat-${tone}`}>
      <motion.b key={value} initial={{ y: -6, opacity: 0 }} animate={{ y: 0, opacity: 1 }}>
        {value}
      </motion.b>
      <span>{label}</span>
    </div>
  );
}

const STAGES: CheckStage[] = ["policy", "checker", "human"];
const STAGE_LABEL: Record<CheckStage, string> = { policy: "Rules", checker: "Checker", human: "You" };

const CheckCard = memo(function CheckCard({
  entry,
  send,
  chatTitle,
  onOpenChat,
}: {
  entry: CheckEntry;
  send: (ev: ClientEvent) => boolean;
  chatTitle?: string;
  onOpenChat: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(entry.status === "waiting");
  const reached = STAGES.indexOf(entry.stage);

  useEffect(() => {
    if (entry.status === "waiting") setExpanded(true);
  }, [entry.status]);

  return (
    <motion.article
      className={`check check-${entry.status}`}
      initial={{ opacity: 0, y: -12, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ type: "spring", stiffness: 340, damping: 30 }}
    >
      <button className="check-head" onClick={() => setExpanded((e) => !e)} aria-expanded={expanded}>
        <StatusIcon status={entry.status} />
        <div className="check-title">
          <div className="check-tool">
            <span>{toolLabel(entry.tool)}</span>
            {entry.risk && <span className={`risk risk-${entry.risk}`}>{entry.risk}</span>}
            {entry.overridden && <span className="tag tag-warn">override granted</span>}
          </div>
          <code className="check-summary">{entry.summary}</code>
        </div>
        <time className="muted small">{new Date(entry.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
      </button>

      <div className="pipeline" aria-label="Review stages">
        {STAGES.map((s, i) => {
          const state =
            i < reached ? "done" : i === reached ? (entry.status === "reviewing" || entry.status === "waiting" ? "active" : entry.status) : "skip";
          return (
            <div key={s} className={`stage stage-${state}`}>
              <span className="stage-dot" />
              <span>{STAGE_LABEL[s]}</span>
              {i < STAGES.length - 1 && <span className="stage-line" />}
            </div>
          );
        })}
      </div>

      {chatTitle && entry.conversationId && (
        <button className="check-chat" onClick={() => onOpenChat(entry.conversationId!)} title="Open this chat">
          <ChatBubbleIcon /> {chatTitle}
        </button>
      )}
      {entry.title ? (
        <div className="check-explain">
          <p className="check-headline">{entry.title}</p>
          <p className="check-reason">{entry.reason}</p>
        </div>
      ) : (
        <p className="check-reason">{entry.reason}</p>
      )}

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div className="check-detail" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
            <pre className="mono">{entry.detail}</pre>
          </motion.div>
        )}
      </AnimatePresence>

      {entry.status === "waiting" && (
        <div className="approve-row">
          {entry.expiresAt && <Countdown until={entry.expiresAt} />}
          <button type="button" className="btn btn-ghost" onClick={() => send({ type: "approval", id: entry.id, decision: "deny" })}>
            Deny
          </button>
          <HoldToApprove onConfirm={() => send({ type: "approval", id: entry.id, decision: "allow" })} />
        </div>
      )}

      {entry.status === "denied" && entry.overridable && (
        <div className="approve-row override-row">
          <span className="muted small">Always blocked — allow once?</span>
          <HoldToApprove
            variant="override"
            label="Hold to allow once"
            onConfirm={() => send({ type: "approval.override", id: entry.id })}
          />
        </div>
      )}
    </motion.article>
  );
});

/** Approval needs a deliberate press-and-hold, so a stray tap or keystroke can't approve. */
function HoldToApprove({
  onConfirm,
  label = "Hold to approve",
  holdingLabel = "Keep holding...",
  variant = "approve",
}: {
  onConfirm: () => void;
  label?: string;
  holdingLabel?: string;
  variant?: "approve" | "override";
}) {
  const HOLD_MS = 900;
  const [progress, setProgress] = useState(0);
  const raf = useRef<number>(0);
  const started = useRef<number | null>(null);
  const done = useRef(false);

  const tick = (t: number) => {
    if (started.current === null) started.current = t;
    const p = Math.min(1, (t - started.current) / HOLD_MS);
    setProgress(p);
    if (p >= 1) {
      if (!done.current) {
        done.current = true;
        navigator.vibrate?.(30);
        onConfirm();
      }
      return;
    }
    raf.current = requestAnimationFrame(tick);
  };

  const start = () => {
    if (done.current) return;
    started.current = null;
    raf.current = requestAnimationFrame(tick);
  };
  const cancel = () => {
    cancelAnimationFrame(raf.current);
    if (!done.current) setProgress(0);
  };

  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  return (
    <button
      type="button"
      className={`btn ${variant === "override" ? "btn-override" : "btn-approve"}`}
      onPointerDown={start}
      onPointerUp={cancel}
      onPointerLeave={cancel}
      onPointerCancel={cancel}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if ((e.key === " " || e.key === "Enter") && !e.repeat) start();
      }}
      onKeyUp={cancel}
      aria-label={label}
    >
      <span className="hold-fill" style={{ transform: `scaleX(${progress})` }} />
      <span className="hold-label">{progress > 0 && progress < 1 ? holdingLabel : label}</span>
    </button>
  );
}

function Countdown({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const left = Math.max(0, until - now);
  const m = Math.floor(left / 60000);
  const s = Math.floor((left % 60000) / 1000);
  return (
    <span className="countdown muted small" title="Denied automatically when the timer runs out">
      {m}:{String(s).padStart(2, "0")}
    </span>
  );
}

function StatusIcon({ status }: { status: CheckEntry["status"] }) {
  return (
    <span className={`status-icon si-${status}`} aria-label={status}>
      {status === "allowed" && (
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
          <motion.path d="m5 12 5 5 9-10" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 0.35 }} />
        </svg>
      )}
      {status === "denied" && (
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
          <motion.path d="M6 6l12 12M18 6 6 18" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 0.35 }} />
        </svg>
      )}
      {status === "waiting" && <span className="si-pulse">!</span>}
      {status === "reviewing" && <span className="si-spin" />}
    </span>
  );
}

function ChatBubbleIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  );
}
