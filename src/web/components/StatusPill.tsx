import { AnimatePresence, motion } from "motion/react";
import type { AgentStatus } from "../../shared/protocol";
import type { Connection } from "../useLive";

const LABELS: Record<AgentStatus, string> = {
  idle: "Ready",
  thinking: "Thinking",
  working: "Working",
  "waiting-approval": "Needs approval",
  "waiting-answer": "Needs your answer",
  error: "Error",
};

export function StatusPill({ status, connection }: { status: AgentStatus; connection: Connection }) {
  const key = connection === "open" ? status : connection;
  const label = connection === "open" ? LABELS[status] : connection === "connecting" ? "Connecting" : "Offline";
  return (
    <div className={`status status-${key}`} role="status" aria-live="polite">
      <span className="status-dot" />
      <AnimatePresence mode="wait">
        <motion.span key={label} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.15 }}>
          {label}
        </motion.span>
      </AnimatePresence>
    </div>
  );
}
