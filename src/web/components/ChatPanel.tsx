import { useEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { ChatItem, ClientEvent, Snapshot } from "../../shared/protocol";
import { LIMITS } from "../../shared/protocol";

interface Props {
  state: Snapshot;
  send: (ev: ClientEvent) => boolean;
  connected: boolean;
}

export function ChatPanel({ state, send, connected }: Props) {
  const [draft, setDraft] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const busy = state.status !== "idle" && state.status !== "error";

  // Follow new messages unless the user scrolled up to read.
  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [state.chat]);

  function submit() {
    const text = draft.trim();
    if (!text || text.length > LIMITS.chatMessageChars) return;
    if (send({ type: "chat.send", text })) setDraft("");
  }

  return (
    <>
      <div className="panel-head">
        <h2>Chat</h2>
        <div className="panel-tools">
          {busy && (
            <button className="btn btn-ghost btn-sm" onClick={() => send({ type: "agent.interrupt" })}>
              <StopIcon /> Stop
            </button>
          )}
          {confirmReset ? (
            <>
              <button
                className="btn btn-danger btn-sm"
                onClick={() => {
                  send({ type: "agent.reset" });
                  setConfirmReset(false);
                }}
              >
                Clear everything
              </button>
              <button className="btn btn-ghost btn-sm" onClick={() => setConfirmReset(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button className="btn btn-ghost btn-sm" onClick={() => setConfirmReset(true)} title="Start a new conversation">
              New
            </button>
          )}
        </div>
      </div>

      <div
        className="chat-list"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {state.chat.length === 0 && <EmptyChat onPick={setDraft} />}
        <AnimatePresence initial={false}>
          {state.chat.map((m) => (
            <Message key={m.id} item={m} />
          ))}
        </AnimatePresence>
        {state.status === "thinking" && (
          <motion.div className="typing" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
            <span />
            <span />
            <span />
          </motion.div>
        )}
      </div>

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={connected ? "Tell HomeWarden what to do..." : "Reconnecting..."}
          rows={1}
          maxLength={LIMITS.chatMessageChars}
          disabled={!connected}
        />
        <motion.button className="send-btn" type="submit" disabled={!connected || !draft.trim()} whileTap={{ scale: 0.92 }} aria-label="Send">
          <SendIcon />
        </motion.button>
      </form>
    </>
  );
}

function Message({ item }: { item: ChatItem }) {
  if (item.role === "tool" && item.tool) {
    return (
      <motion.div className="msg-tool" layout initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }}>
        <span className="tool-name">{item.tool.name}</span>
        <code>{item.tool.summary}</code>
      </motion.div>
    );
  }
  return (
    <motion.div
      className={`msg msg-${item.role}`}
      layout="position"
      initial={{ opacity: 0, y: 10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: "spring", stiffness: 380, damping: 30 }}
    >
      <RichText text={item.text} />
      {item.streaming && <span className="cursor" />}
    </motion.div>
  );
}

/** Minimal, safe markdown: fenced code, inline code, bold. No HTML is ever injected. */
function RichText({ text }: { text: string }) {
  const parts = text.split(/```/);
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 1) {
          const nl = part.indexOf("\n");
          const body = nl >= 0 ? part.slice(nl + 1) : part;
          return (
            <pre key={i} className="code-block">
              <code>{body.replace(/\n$/, "")}</code>
            </pre>
          );
        }
        return part.split(/\n{2,}/).map((para, j) =>
          para.trim() ? (
            <p key={`${i}-${j}`}>
              <Inline text={para} />
            </p>
          ) : null,
        );
      })}
    </>
  );
}

function Inline({ text }: { text: string }) {
  const out: ReactNode[] = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(withBreaks(text.slice(last, m.index), k++));
    const token = m[0];
    out.push(token.startsWith("`") ? <code key={k++}>{token.slice(1, -1)}</code> : <strong key={k++}>{token.slice(2, -2)}</strong>);
    last = m.index + token.length;
  }
  if (last < text.length) out.push(withBreaks(text.slice(last), k++));
  return <>{out}</>;
}

function withBreaks(s: string, key: number) {
  const lines = s.split("\n");
  return (
    <span key={key}>
      {lines.map((l, i) => (
        <span key={i}>
          {i > 0 && <br />}
          {l}
        </span>
      ))}
    </span>
  );
}

const SUGGESTIONS = [
  "Show me which Frigate cameras track dogs and suggest zones for the stairs.",
  "Check the Home Assistant config repo for errors and tell me what you find.",
  "List running containers on the Docker host and their resource usage.",
];

function EmptyChat({ onPick }: { onPick: (s: string) => void }) {
  return (
    <motion.div className="empty" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
      <p className="empty-title">What should we fix today?</p>
      <p className="muted">Every action is checked by an independent reviewer. Risky ones wait for you.</p>
      <div className="suggestions">
        {SUGGESTIONS.map((s) => (
          <button key={s} className="suggestion" onClick={() => onPick(s)}>
            {s}
          </button>
        ))}
      </div>
    </motion.div>
  );
}

function SendIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M22 2 11 13M22 2l-7 20-4-9-9-4z" />
    </svg>
  );
}
function StopIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <rect x="5" y="5" width="14" height="14" rx="2" />
    </svg>
  );
}
