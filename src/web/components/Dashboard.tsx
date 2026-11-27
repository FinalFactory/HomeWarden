import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import { api } from "../api";
import { useLive } from "../useLive";
import { Logo } from "./Logo";
import { ChatPanel } from "./ChatPanel";
import { DocsPanel } from "./DocsPanel";
import { CheckerPanel } from "./CheckerPanel";
import { SecurityDialog } from "./SecurityDialog";
import { StatusPill } from "./StatusPill";

type Tab = "chat" | "docs" | "checker";

export function Dashboard({ onSignedOut }: { onSignedOut: () => void }) {
  const { state, connection, send } = useLive(onSignedOut);
  const [tab, setTab] = useState<Tab>("chat");
  const [securityOpen, setSecurityOpen] = useState(false);
  const [notify, setNotify] = useState(() => typeof Notification !== "undefined" && Notification.permission === "granted");

  const waiting = useMemo(() => state?.checks.filter((c) => c.status === "waiting") ?? [], [state?.checks]);
  const docCount = state?.docs.length ?? 0;
  const seenDocs = useRef(docCount);
  const [unseenDocs, setUnseenDocs] = useState(0);

  // Badge on the docs tab (mobile) when files change while another tab is open.
  useEffect(() => {
    if (tab === "docs") {
      seenDocs.current = docCount;
      setUnseenDocs(0);
    } else {
      setUnseenDocs(Math.max(0, docCount - seenDocs.current));
    }
  }, [docCount, tab]);

  // Title badge + optional desktop notification for pending approvals.
  const notified = useRef(new Set<string>());
  useEffect(() => {
    document.title = waiting.length ? `(${waiting.length}) Approval needed · HomeWarden` : "HomeWarden";
    if (!notify || typeof Notification === "undefined") return;
    for (const w of waiting) {
      if (notified.current.has(w.id)) continue;
      notified.current.add(w.id);
      if (document.visibilityState !== "visible") {
        new Notification("HomeWarden needs your approval", { body: `${w.tool}: ${w.summary}`, tag: w.id });
      }
    }
  }, [waiting, notify]);

  async function toggleNotify() {
    if (typeof Notification === "undefined") return;
    if (notify) return setNotify(false);
    const perm = await Notification.requestPermission();
    setNotify(perm === "granted");
  }

  async function signOut() {
    await api.post("/api/auth/logout").catch(() => undefined);
    onSignedOut();
  }

  if (!state) {
    return (
      <div className="boot">
        <div className="spinner" aria-label="Connecting" />
      </div>
    );
  }

  return (
    <div className="dash" data-tab={tab}>
      <header className="topbar">
        <div className="brand">
          <Logo size={26} />
          <span>HomeWarden</span>
        </div>
        <StatusPill status={state.status} connection={connection} />
        <div className="topbar-meta">
          <span className="chip" title="Worker model">
            <i className="dot dot-teal" /> {state.models.worker}
          </span>
          <span className="chip" title="Checker model">
            <i className="dot dot-violet" /> {state.models.checker}
          </span>
          <span className="chip" title="Cost of this conversation">
            ${state.usage.costUsd.toFixed(2)}
          </span>
        </div>
        <div className="topbar-actions">
          <button className={`icon-btn ${notify ? "on" : ""}`} onClick={() => void toggleNotify()} title={notify ? "Notifications on" : "Notify me about approvals"}>
            <BellIcon />
          </button>
          <button className="icon-btn" onClick={() => setSecurityOpen(true)} title="Security: passkeys and sessions">
            <ShieldIcon />
          </button>
          <button className="icon-btn" onClick={() => void signOut()} title="Sign out">
            <LogoutIcon />
          </button>
        </div>
      </header>

      <main className="panels">
        <section className="panel panel-chat" aria-label="Chat">
          <ChatPanel state={state} send={send} connected={connection === "open"} />
        </section>
        <section className="panel panel-docs" aria-label="Live documents">
          <DocsPanel docs={state.docs} />
        </section>
        <section className="panel panel-checker" aria-label="Checker">
          <CheckerPanel checks={state.checks} send={send} />
        </section>
      </main>

      <nav className="tabbar" aria-label="Panels">
        <TabButton active={tab === "chat"} onClick={() => setTab("chat")} label="Chat" icon={<ChatIcon />} />
        <TabButton active={tab === "docs"} onClick={() => setTab("docs")} label="Documents" icon={<DocIcon />} badge={unseenDocs} />
        <TabButton active={tab === "checker"} onClick={() => setTab("checker")} label="Checker" icon={<ShieldIcon />} badge={waiting.length} urgent />
      </nav>

      <AnimatePresence>
        {waiting.length > 0 && tab !== "checker" && (
          <motion.button
            className="approval-toast"
            initial={{ y: 40, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 40, opacity: 0 }}
            onClick={() => setTab("checker")}
          >
            <span className="pulse-dot" /> {waiting.length} action{waiting.length > 1 ? "s" : ""} waiting for you
          </motion.button>
        )}
      </AnimatePresence>

      <AnimatePresence>{securityOpen && <SecurityDialog onClose={() => setSecurityOpen(false)} onSignedOut={onSignedOut} />}</AnimatePresence>
    </div>
  );
}

function TabButton(props: { active: boolean; onClick: () => void; label: string; icon: ReactNode; badge?: number; urgent?: boolean }) {
  return (
    <button className={`tab ${props.active ? "active" : ""}`} onClick={props.onClick} aria-current={props.active}>
      {props.icon}
      <span>{props.label}</span>
      <AnimatePresence>
        {!!props.badge && (
          <motion.b className={`badge ${props.urgent ? "urgent" : ""}`} initial={{ scale: 0 }} animate={{ scale: 1 }} exit={{ scale: 0 }}>
            {props.badge}
          </motion.b>
        )}
      </AnimatePresence>
      {props.active && <motion.i layoutId="tab-indicator" className="tab-indicator" />}
    </button>
  );
}

const iconProps = { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export function ShieldIcon() {
  return (
    <svg {...iconProps} aria-hidden>
      <path d="M12 2 20 5v6c0 5-3.5 9-8 11-4.5-2-8-6-8-11V5z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}
function BellIcon() {
  return (
    <svg {...iconProps} aria-hidden>
      <path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}
function LogoutIcon() {
  return (
    <svg {...iconProps} aria-hidden>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
    </svg>
  );
}
function ChatIcon() {
  return (
    <svg {...iconProps} aria-hidden>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  );
}
function DocIcon() {
  return (
    <svg {...iconProps} aria-hidden>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6M9 13h6M9 17h4" />
    </svg>
  );
}
