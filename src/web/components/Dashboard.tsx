import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { AutoApproveLevel, ChatItem } from "../../shared/protocol";
import { api } from "../api";
import { toolLabel } from "../toolLabel";
import { useLive } from "../useLive";
import { Logo } from "./Logo";
import { ChatPanel } from "./ChatPanel";
import { ChatSwitcher } from "./ChatSwitcher";
import { DocsPanel } from "./DocsPanel";
import { TerminalPanel } from "./TerminalPanel";
import { CheckerPanel } from "./CheckerPanel";
import { SecurityDialog } from "./SecurityDialog";
import { SettingsDialog, type SettingsTab } from "./SettingsDialog";
import { StatusPill } from "./StatusPill";

type Tab = "chat" | "docs" | "checker";
type MidTab = "docs" | "terminal";

const EMPTY_CHAT: ChatItem[] = [];

const ACTIVE_KEY = "hw.activeChat";
function readActive(): string | null {
  try {
    return localStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

export function Dashboard({ onSignedOut }: { onSignedOut: () => void }) {
  const { state, connection, send } = useLive(onSignedOut);
  const [tab, setTab] = useState<Tab>("chat");
  const [midTab, setMidTab] = useState<MidTab>("docs");
  const [securityOpen, setSecurityOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [notify, setNotify] = useState(() => typeof Notification !== "undefined" && Notification.permission === "granted");
  const settingsRef = useRef(state?.settings);
  settingsRef.current = state?.settings;

  // ----- Chats -----
  // The shown chat; an id the server doesn't know yet is a new chat that starts with its first message.
  const [activeId, setActiveId] = useState<string | null>(readActive);
  const clearDraftRef = useRef<((id: string) => void) | null>(null);
  const [seen, setSeen] = useState<Record<string, number> | null>(null);
  const conversations = state?.conversations;
  const byRecent = useMemo(() => [...(conversations ?? [])].sort((a, b) => b.updatedAt - a.updatedAt), [conversations]);
  const byRecentRef = useRef(byRecent);
  byRecentRef.current = byRecent;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;

  useEffect(() => {
    if (state && !activeId) setActiveId(byRecent[0]?.id ?? crypto.randomUUID());
  }, [state, activeId, byRecent]);

  useEffect(() => {
    if (!activeId) return;
    try {
      localStorage.setItem(ACTIVE_KEY, activeId);
    } catch {
      /* storage blocked: the choice just isn't remembered */
    }
  }, [activeId]);

  // Fetch the shown chat's history; again after a reconnect, because a new snapshot drops it.
  const hasState = state !== null;
  const loaded = !!(activeId && state?.chats[activeId]);
  useEffect(() => {
    if (hasState && activeId && !loaded && connection === "open") send({ type: "conversation.open", id: activeId });
  }, [hasState, activeId, loaded, connection, send]);

  // Unread: other chats that changed since this dashboard last showed them.
  useEffect(() => {
    if (!conversations) return;
    setSeen((prev) => {
      const next = { ...(prev ?? {}) };
      let changed = prev === null;
      for (const c of conversations) {
        if ((prev === null || c.id === activeId) && next[c.id] !== c.updatedAt) {
          next[c.id] = c.updatedAt;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [conversations, activeId]);
  const unread = useMemo(
    () => new Set((conversations ?? []).filter((c) => c.id !== activeId && seen && c.updatedAt > (seen[c.id] ?? 0)).map((c) => c.id)),
    [conversations, activeId, seen],
  );

  const openChat = useCallback((id: string) => {
    setActiveId(id);
    setTab("chat");
  }, []);
  const newChat = useCallback(() => openChat(crypto.randomUUID()), [openChat]);
  const renameChat = useCallback(
    (id: string, title: string) => {
      send({ type: "conversation.rename", id, title });
    },
    [send],
  );
  const deleteChat = useCallback(
    (id: string) => {
      send({ type: "conversation.delete", id });
      clearDraftRef.current?.(id);
      if (id === activeIdRef.current) setActiveId(byRecentRef.current.find((c) => c.id !== id)?.id ?? crypto.randomUUID());
    },
    [send],
  );
  const closeDoc = useCallback(
    (path: string) => {
      send({ type: "doc.close", path });
    },
    [send],
  );
  const clearDocs = useCallback(() => {
    send({ type: "docs.clear" });
  }, [send]);
  const closeTerminal = useCallback(
    (connectionName: string) => {
      send({ type: "terminal.close", connection: connectionName });
    },
    [send],
  );
  const clearTerminals = useCallback(() => {
    send({ type: "terminals.clear" });
  }, [send]);
  const changeAutoApprove = useCallback((level: AutoApproveLevel) => {
    const current = settingsRef.current;
    if (!current || current.autoApprove === level) return;
    void api.post("/api/settings", { ...current, autoApprove: level }).catch(() => undefined);
  }, []);

  const prevTitlesRef = useRef<Record<string, string>>({});
  const chatTitles = useMemo(() => {
    const next =
      conversations && conversations.length > 1
        ? Object.fromEntries(conversations.map((c) => [c.id, c.title]))
        : {};
    const prev = prevTitlesRef.current;
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    if (prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k] === next[k])) {
      return prev;
    }
    prevTitlesRef.current = next;
    return next;
  }, [conversations]);

  const switcher = useMemo(
    () =>
      conversations && activeId ? (
        <ChatSwitcher
          conversations={conversations}
          activeId={activeId}
          unread={unread}
          onSelect={openChat}
          onNew={newChat}
          onRename={renameChat}
          onDelete={deleteChat}
        />
      ) : null,
    [conversations, activeId, unread, openChat, newChat, renameChat, deleteChat],
  );

  const waiting = useMemo(() => state?.checks.filter((c) => c.status === "waiting") ?? [], [state?.checks]);
  const docCount = state?.docs.length ?? 0;
  const termCount = state?.terminals.length ?? 0;
  const runningTerms = useMemo(() => state?.terminals.filter((t) => t.status === "running").length ?? 0, [state?.terminals]);
  const seenDocs = useRef(docCount);
  const [unseenDocs, setUnseenDocs] = useState(0);
  const seenTerms = useRef(termCount);
  const [unseenTerms, setUnseenTerms] = useState(0);

  // Track unseen docs and terminal entries when viewing another tab.
  useEffect(() => {
    if (midTab === "docs") {
      seenDocs.current = docCount;
      setUnseenDocs(0);
    } else {
      seenDocs.current = Math.min(seenDocs.current, docCount);
      setUnseenDocs(docCount - seenDocs.current);
    }
  }, [docCount, midTab]);

  useEffect(() => {
    if (midTab === "terminal") {
      seenTerms.current = termCount;
      setUnseenTerms(0);
    } else {
      seenTerms.current = Math.min(seenTerms.current, termCount);
      setUnseenTerms(termCount - seenTerms.current);
    }
  }, [termCount, midTab]);

  const midHeader = useMemo(
    () => (
      <div className="segmented mid-tabs" role="tablist" aria-label="Workspace view">
        <button type="button" role="tab" aria-selected={midTab === "docs"} className={midTab === "docs" ? "active" : ""} onClick={() => setMidTab("docs")}>
          Documents
          {unseenDocs > 0 && midTab !== "docs" && <span className="mid-badge">{unseenDocs}</span>}
          {midTab === "docs" && <motion.i layoutId="mid-seg" className="seg-bg" />}
        </button>
        <button type="button" role="tab" aria-selected={midTab === "terminal"} className={midTab === "terminal" ? "active" : ""} onClick={() => setMidTab("terminal")}>
          {runningTerms > 0 && <span className="term-running-dot" aria-label="running" />}
          Terminal
          {unseenTerms > 0 && midTab !== "terminal" && <span className="mid-badge">{unseenTerms}</span>}
          {midTab === "terminal" && <motion.i layoutId="mid-seg" className="seg-bg" />}
        </button>
      </div>
    ),
    [midTab, unseenDocs, unseenTerms, runningTerms],
  );

  // Title badge + optional desktop notification for pending approvals.
  const notified = useRef(new Set<string>());
  useEffect(() => {
    document.title = waiting.length ? `(${waiting.length}) Approval needed · HomeWarden` : "HomeWarden";
    if (!notify || typeof Notification === "undefined") return;
    for (const w of waiting) {
      if (notified.current.has(w.id)) continue;
      notified.current.add(w.id);
      if (document.visibilityState !== "visible") {
        new Notification("HomeWarden needs your approval", { body: w.title ? `${w.title} — ${w.reason}` : `${toolLabel(w.tool)}: ${w.summary}`, tag: w.id });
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

  if (!state || !activeId) {
    return (
      <div className="boot">
        <div className="spinner" aria-label="Connecting" />
      </div>
    );
  }

  const active = state.conversations.find((c) => c.id === activeId);
  const status = active?.status ?? "idle";
  const totalCost = state.conversations.reduce((sum, c) => sum + c.usage.costUsd, 0);

  return (
    <div className="dash" data-tab={tab}>
      <header className="topbar">
        <div className="brand">
          <Logo size={26} />
          <span>HomeWarden</span>
        </div>
        <StatusPill status={status} connection={connection} />
        <div className="topbar-meta">
          <button className="chip chip-btn" title="Chat agent model and effort (click to change)" onClick={() => setSettingsTab("models")}>
            <i className="dot dot-teal" /> {state.settings.worker.model} <span className="muted">· {state.settings.worker.effort}</span>
          </button>
          <button className="chip chip-btn" title="Checker model and effort (click to change)" onClick={() => setSettingsTab("models")}>
            <i className="dot dot-violet" /> {state.settings.checker.model} <span className="muted">· {state.settings.checker.effort}</span>
          </button>
          <span className="chip" title={`Cost of this chat · all chats: ${totalCost.toFixed(2)}`}>
            ${(active?.usage.costUsd ?? 0).toFixed(2)}
          </span>
        </div>
        <div className="topbar-actions">
          <button className={`icon-btn ${notify ? "on" : ""}`} onClick={() => void toggleNotify()} title={notify ? "Notifications on" : "Notify me about approvals"}>
            <BellIcon />
          </button>
          <button className="icon-btn" onClick={() => setSettingsTab("hosts")} title="Hosts the agent can reach over SSH">
            <ServerIcon />
          </button>
          <button className="icon-btn" onClick={() => setSettingsTab("models")} title="Settings: models and effort">
            <GearIcon />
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
          <ChatPanel
            conversationId={activeId}
            chat={state.chats[activeId] ?? (active ? undefined : EMPTY_CHAT)}
            status={status}
            send={send}
            connected={connection === "open"}
            onNew={newChat}
            clearDraftRef={clearDraftRef}
            switcher={switcher}
          />
        </section>
        <section className="panel panel-docs" aria-label={midTab === "docs" ? "Live documents" : "SSH & shell terminal"}>
          {midTab === "docs" ? (
            <DocsPanel docs={state.docs} onClose={closeDoc} onClear={clearDocs} headerLeft={midHeader} />
          ) : (
            <TerminalPanel
              terminals={state.terminals}
              onClose={closeTerminal}
              onClear={clearTerminals}
              chatTitles={chatTitles}
              onOpenChat={openChat}
              headerLeft={midHeader}
            />
          )}
        </section>
        <section className="panel panel-checker" aria-label="Checker">
          <CheckerPanel
            checks={state.checks}
            send={send}
            autoApprove={state.settings.autoApprove}
            onAutoApprove={changeAutoApprove}
            chatTitles={chatTitles}
            onOpenChat={openChat}
          />
        </section>
      </main>

      <nav className="tabbar" aria-label="Panels">
        <TabButton active={tab === "chat"} onClick={() => setTab("chat")} label="Chat" icon={<ChatIcon />} />
        <TabButton
          active={tab === "docs"}
          onClick={() => setTab("docs")}
          label={midTab === "terminal" ? "Terminal" : "Documents"}
          icon={<DocIcon />}
          badge={unseenDocs + unseenTerms + runningTerms}
        />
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

      <AnimatePresence>
        {settingsTab && <SettingsDialog initialTab={settingsTab} settings={state.settings} onClose={() => setSettingsTab(null)} />}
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
function GearIcon() {
  return (
    <svg {...iconProps} aria-hidden>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}
function ServerIcon() {
  return (
    <svg {...iconProps} aria-hidden>
      <rect x="2" y="3" width="20" height="8" rx="2" />
      <rect x="2" y="13" width="20" height="8" rx="2" />
      <path d="M6 7h.01M6 17h.01" />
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
