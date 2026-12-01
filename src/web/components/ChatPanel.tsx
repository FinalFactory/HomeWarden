import { useEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { AgentStatus, ChatItem, ClientEvent } from "../../shared/protocol";
import { LIMITS } from "../../shared/protocol";
import { PlusIcon } from "./ChatSwitcher";
import { QuestionCard } from "./QuestionCard";
import { KeyIcon, SecretCard, SecretForm } from "./SecretCard";

interface Props {
  conversationId: string;
  /** Undefined while the history is loading. */
  chat: ChatItem[] | undefined;
  status: AgentStatus;
  send: (ev: ClientEvent) => boolean;
  connected: boolean;
  draft: string;
  setDraft: (text: string) => void;
  onNew: () => void;
  /** The chat switcher, rendered in the panel header. */
  switcher: ReactNode;
}

export function ChatPanel({ conversationId, chat, status, send, connected, draft, setDraft, onNew, switcher }: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  const [secretOpen, setSecretOpen] = useState(false);
  const busy = status !== "idle" && status !== "error";

  // Follow new messages unless the user scrolled up to read.
  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [chat]);

  // A freshly opened chat starts at the bottom, ready to type.
  useEffect(() => {
    stick.current = true;
    setSecretOpen(false);
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    if (window.matchMedia("(pointer: fine)").matches) inputRef.current?.focus();
  }, [conversationId]);

  function submit() {
    const text = draft.trim();
    if (!text || text.length > LIMITS.chatMessageChars) return;
    if (send({ type: "chat.send", conversationId, text })) setDraft("");
  }

  return (
    <>
      <div className="panel-head">
        {switcher}
        <div className="panel-tools">
          {busy && (
            <button className="btn btn-ghost btn-sm" onClick={() => send({ type: "agent.interrupt", conversationId })}>
              <StopIcon /> Stop
            </button>
          )}
          <button className="btn btn-ghost btn-sm" onClick={onNew} title="Start another chat; this one keeps running">
            <PlusIcon /> New
          </button>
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
        {chat === undefined ? (
          <div className="spinner" aria-label="Loading chat" />
        ) : (
          chat.length === 0 && <EmptyChat onPick={setDraft} />
        )}
        <AnimatePresence initial={false}>
          {chat?.map((m) => (
            <Message key={m.id} item={m} conversationId={conversationId} send={send} />
          ))}
        </AnimatePresence>
        {status === "thinking" && (
          <motion.div className="typing" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
            <span />
            <span />
            <span />
          </motion.div>
        )}
      </div>

      <AnimatePresence initial={false}>
        {secretOpen && (
          <motion.div
            className="secret-drawer"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
          >
            <div className="secret-drawer-inner">
              <p className="muted small">
                <strong>Give the agent a secret without showing it.</strong> HomeWarden keeps the value in memory for an hour. The agent only
                learns the name and can write the value into a file, after your approval. It never appears in the chat.
              </p>
              <SecretForm
                submitLabel="Store secret"
                onCancel={() => setSecretOpen(false)}
                onSubmit={(name, value) => {
                  const ok = send({ type: "secret.provide", conversationId, name, value });
                  if (ok) setSecretOpen(false);
                  return ok;
                }}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <motion.button
          className={`key-btn ${secretOpen ? "on" : ""}`}
          type="button"
          disabled={!connected}
          whileTap={{ scale: 0.92 }}
          onClick={() => setSecretOpen((o) => !o)}
          aria-label="Give a secret"
          aria-expanded={secretOpen}
          title="Give the agent an API key or password without showing it"
        >
          <KeyIcon />
        </motion.button>
        <textarea
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={!connected ? "Reconnecting..." : status === "waiting-answer" ? "Answer above, or type your answer here..." : "Tell HomeWarden what to do..."}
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

function Message({ item, conversationId, send }: { item: ChatItem; conversationId: string; send: (ev: ClientEvent) => boolean }) {
  if (item.role === "question" && item.ask) return <QuestionCard item={item} conversationId={conversationId} send={send} />;
  if (item.role === "secret" && item.secret) return <SecretCard item={item} conversationId={conversationId} send={send} />;
  if (item.role === "tool" && item.tool) return <ToolRow tool={item.tool} />;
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

/** One tool call. Click to see its full input; rows saved before details existed stay one line. */
function ToolRow({ tool }: { tool: NonNullable<ChatItem["tool"]> }) {
  const [open, setOpen] = useState(false);
  const detail = tool.detail;
  return (
    <motion.div className={`msg-tool ${open ? "open" : ""}`} layout initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }}>
      <button
        type="button"
        className="tool-head"
        onClick={() => setOpen((o) => !o)}
        disabled={!detail}
        aria-expanded={detail ? open : undefined}
        title={detail ? (open ? "Hide details" : "Show the full input") : tool.summary}
      >
        <span className="tool-name">{tool.name}</span>
        <code>{tool.summary}</code>
        {detail && <Chevron open={open} />}
      </button>
      <AnimatePresence initial={false}>
        {open && detail && (
          <motion.div className="tool-detail" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
            <pre className="mono">{detail}</pre>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg className="tool-chevron" style={{ transform: open ? "rotate(180deg)" : undefined }} width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="m6 9 6 6 6-6" />
    </svg>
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
