import { memo, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { AgentStatus, ChatItem, ClientEvent } from "../../shared/protocol";
import { LIMITS } from "../../shared/protocol";
import { PlusIcon } from "./ChatSwitcher";
import { QuestionCard } from "./QuestionCard";
import { RichText } from "./RichText";
import { toolLabel } from "../toolLabel";
import { KeyIcon, SecretCard, SecretForm } from "./SecretCard";

interface Props {
  conversationId: string;
  /** Undefined while the history is loading. */
  chat: ChatItem[] | undefined;
  status: AgentStatus;
  send: (ev: ClientEvent) => boolean;
  connected: boolean;
  onNew: () => void;
  /** Called by Dashboard when a conversation is deleted so its saved draft is evicted. */
  clearDraftRef?: RefObject<((id: string) => void) | null>;
  /** The chat switcher, rendered in the panel header. */
  switcher: ReactNode;
}

export const ChatPanel = memo(function ChatPanel({ conversationId, chat, status, send, connected, onNew, clearDraftRef, switcher }: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const prefillRef = useRef<((text: string) => void) | null>(null);
  const busy = status !== "idle" && status !== "error";
  const thinking = status === "thinking";

  // Follow new messages unless the user scrolled up to read.
  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [chat, thinking]);

  // A freshly opened chat starts at the bottom, ready to type.
  useEffect(() => {
    stick.current = true;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [conversationId]);

  const handlePickSuggestion = useCallback((text: string) => {
    prefillRef.current?.(text);
  }, []);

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
          chat.length === 0 && <EmptyChat onPick={handlePickSuggestion} />
        )}
        <AnimatePresence initial={false}>
          {chat?.map((m) => (
            <Message key={m.id} item={m} conversationId={conversationId} send={send} />
          ))}
        </AnimatePresence>
        {thinking && (
          <motion.div className="typing" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
            <span />
            <span />
            <span />
          </motion.div>
        )}
      </div>

      <Composer
        conversationId={conversationId}
        waitingAnswer={status === "waiting-answer"}
        connected={connected}
        send={send}
        prefillRef={prefillRef}
        clearDraftRef={clearDraftRef}
      />
    </>
  );
});

interface ComposerProps {
  conversationId: string;
  waitingAnswer: boolean;
  connected: boolean;
  send: (ev: ClientEvent) => boolean;
  prefillRef: RefObject<((text: string) => void) | null>;
  clearDraftRef?: RefObject<((id: string) => void) | null>;
}

/** Isolated input and secret drawer so typing never re-renders the message list or dashboard. */
const Composer = memo(function Composer({ conversationId, waitingAnswer, connected, send, prefillRef, clearDraftRef }: ComposerProps) {
  const draftsRef = useRef<Map<string, string>>(new Map());
  const activeIdRef = useRef(conversationId);
  activeIdRef.current = conversationId;

  const [draft, setDraft] = useState(() => draftsRef.current.get(conversationId) ?? "");
  const [secretOpen, setSecretOpen] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const updateDraft = useCallback((text: string) => {
    const id = activeIdRef.current;
    if (text) draftsRef.current.set(id, text);
    else draftsRef.current.delete(id);
    setDraft(text);
  }, []);

  useEffect(() => {
    setDraft(draftsRef.current.get(conversationId) ?? "");
    setSecretOpen(false);
    if (window.matchMedia("(pointer: fine)").matches) inputRef.current?.focus();
  }, [conversationId]);

  useEffect(() => {
    prefillRef.current = (text: string) => {
      updateDraft(text);
      inputRef.current?.focus();
    };
    return () => {
      prefillRef.current = null;
    };
  }, [prefillRef, updateDraft]);

  useEffect(() => {
    if (!clearDraftRef) return;
    clearDraftRef.current = (id: string) => {
      draftsRef.current.delete(id);
      if (activeIdRef.current === id) setDraft("");
    };
    return () => {
      clearDraftRef.current = null;
    };
  }, [clearDraftRef]);

  function submit() {
    const text = draft.trim();
    if (!text || text.length > LIMITS.chatMessageChars) return;
    if (send({ type: "chat.send", conversationId, text })) updateDraft("");
  }

  return (
    <>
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
          onChange={(e) => updateDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={!connected ? "Reconnecting..." : waitingAnswer ? "Answer above, or type your answer here..." : "Tell HomeWarden what to do..."}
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
});

const Message = memo(function Message({ item, conversationId, send }: { item: ChatItem; conversationId: string; send: (ev: ClientEvent) => boolean }) {
  if (item.role === "question" && item.ask) return <QuestionCard item={item} conversationId={conversationId} send={send} />;
  if (item.role === "secret" && item.secret) return <SecretCard item={item} conversationId={conversationId} send={send} />;
  if (item.role === "tool" && item.tool) return <ToolRow tool={item.tool} />;
  return (
    <motion.div
      className={`msg msg-${item.role}`}
      initial={{ opacity: 0, y: 10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: "spring", stiffness: 380, damping: 30 }}
    >
      <RichText text={item.text} />
      {item.streaming && <span className="cursor" />}
    </motion.div>
  );
});

/** One tool call. Click to see its full input; rows saved before details existed stay one line. */
const ToolRow = memo(function ToolRow({ tool }: { tool: NonNullable<ChatItem["tool"]> }) {
  const [open, setOpen] = useState(false);
  const detail = tool.detail;
  return (
    <motion.div className={`msg-tool ${open ? "open" : ""}`} initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }}>
      <button
        type="button"
        className="tool-head"
        onClick={() => setOpen((o) => !o)}
        disabled={!detail}
        aria-expanded={detail ? open : undefined}
        title={detail ? (open ? "Hide details" : "Show the full input") : tool.summary}
      >
        <span className="tool-name">{toolLabel(tool.name)}</span>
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
});

function Chevron({ open }: { open: boolean }) {
  return (
    <svg className="tool-chevron" style={{ transform: open ? "rotate(180deg)" : undefined }} width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="m6 9 6 6 6-6" />
    </svg>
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
