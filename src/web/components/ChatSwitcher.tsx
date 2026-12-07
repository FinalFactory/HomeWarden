import { memo, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { LIMITS, type ConversationInfo } from "../../shared/protocol";

interface Props {
  conversations: ConversationInfo[];
  activeId: string;
  /** Chats with new output the owner has not looked at. */
  unread: Set<string>;
  onSelect: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string) => void;
}

export function timeAgo(t: number): string {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}

/** Current chat title with a dropdown of all chats; a badge flags other chats that need you. */
export const ChatSwitcher = memo(function ChatSwitcher(props: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const active = props.conversations.find((c) => c.id === props.activeId);
  const others = props.conversations.filter((c) => c.id !== props.activeId);
  const needsYou = others.filter((c) => c.status === "waiting-approval" || c.status === "waiting-answer").length;
  const unread = others.filter((c) => props.unread.has(c.id)).length;
  const sorted = [...props.conversations].sort((a, b) => b.updatedAt - a.updatedAt);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="switcher" ref={rootRef}>
      <button className="switcher-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="listbox" title="Switch chat">
        <span className="switcher-title">{active?.title ?? "New chat"}</span>
        <ChevronIcon />
        {(needsYou > 0 || unread > 0) && (
          <span className={`switcher-badge ${needsYou ? "urgent" : ""}`} title={needsYou ? `${needsYou} other chat(s) need your approval` : `${unread} chat(s) with new replies`}>
            {needsYou || unread}
          </span>
        )}
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            className="switcher-menu"
            role="listbox"
            initial={{ opacity: 0, y: -6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.98 }}
            transition={{ duration: 0.15 }}
          >
            <button
              className="switcher-new"
              onClick={() => {
                props.onNew();
                setOpen(false);
              }}
            >
              <PlusIcon /> New chat
            </button>
            {sorted.length === 0 && <p className="hint switcher-empty">No chats yet. Your first message starts one.</p>}
            <ul>
              {sorted.map((c) => (
                <Row
                  key={c.id}
                  conversation={c}
                  active={c.id === props.activeId}
                  unread={props.unread.has(c.id)}
                  onSelect={() => {
                    props.onSelect(c.id);
                    setOpen(false);
                  }}
                  onRename={(t) => props.onRename(c.id, t)}
                  onDelete={() => props.onDelete(c.id)}
                />
              ))}
            </ul>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
});

function Row(props: {
  conversation: ConversationInfo;
  active: boolean;
  unread: boolean;
  onSelect: () => void;
  onRename: (title: string) => void;
  onDelete: () => void;
}) {
  const c = props.conversation;
  const [mode, setMode] = useState<"view" | "rename" | "delete">("view");
  const [title, setTitle] = useState(c.title);

  if (mode === "rename") {
    return (
      <li className="switcher-row">
        <form
          className="switcher-rename"
          onSubmit={(e) => {
            e.preventDefault();
            if (title.trim()) props.onRename(title.trim());
            setMode("view");
          }}
        >
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={LIMITS.titleChars} autoFocus onBlur={() => setMode("view")} />
        </form>
      </li>
    );
  }

  return (
    <li className={`switcher-row ${props.active ? "active" : ""}`} role="option" aria-selected={props.active}>
      <button className="switcher-pick" onClick={props.onSelect}>
        <span className={`chat-dot chat-dot-${c.status}`} title={c.status} />
        <span className="switcher-text">
          <span className={`switcher-name ${props.unread ? "unread" : ""}`}>{c.title}</span>
          <span className="muted small">
            {c.status === "waiting-approval" ? "needs your approval" : c.status === "waiting-answer" ? "needs your answer" : c.status !== "idle" ? c.status : timeAgo(c.updatedAt)} · ${c.usage.costUsd.toFixed(2)}
          </span>
        </span>
      </button>
      {mode === "delete" ? (
        <span className="row-actions">
          <button className="btn btn-danger btn-sm" onClick={props.onDelete}>
            Delete
          </button>
          <button className="btn btn-ghost btn-sm" onClick={() => setMode("view")}>
            Keep
          </button>
        </span>
      ) : (
        <span className="row-actions switcher-actions">
          <button
            className="icon-btn icon-btn-sm"
            title="Rename"
            onClick={() => {
              setTitle(c.title);
              setMode("rename");
            }}
          >
            <PencilIcon />
          </button>
          <button className="icon-btn icon-btn-sm" title="Delete chat" onClick={() => setMode("delete")}>
            <TrashIcon />
          </button>
        </span>
      )}
    </li>
  );
}

const small = { width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;

function ChevronIcon() {
  return (
    <svg {...small} aria-hidden>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}
export function PlusIcon() {
  return (
    <svg {...small} aria-hidden>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}
function PencilIcon() {
  return (
    <svg {...small} aria-hidden>
      <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
    </svg>
  );
}
function TrashIcon() {
  return (
    <svg {...small} aria-hidden>
      <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    </svg>
  );
}
