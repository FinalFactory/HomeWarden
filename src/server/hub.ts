import crypto from "node:crypto";
import path from "node:path";
import {
  LIMITS,
  type AgentSettings,
  type AgentStatus,
  type ChatItem,
  type CheckEntry,
  type ConversationInfo,
  type DocChange,
  type ServerEvent,
  type Snapshot,
  type UsageInfo,
} from "../shared/protocol.js";
import { JsonFile } from "./store.js";

export interface HubClient {
  send(event: ServerEvent): void;
}

const MAX_CHAT = 500;
const MAX_CHECKS = 300;
const MAX_DOCS = 100;
export const MAX_CONVERSATIONS = 100;
const PERSIST_DEBOUNCE_MS = 1_000;

export interface ConversationRecord {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  chat: ChatItem[];
  usage: UsageInfo;
  /** Agent SDK session to resume; null until the agent has started once. */
  agentSessionId: string | null;
}

interface PersistedState {
  version: 2;
  conversations: ConversationRecord[];
  docs: DocChange[];
  checks: CheckEntry[];
}

/** Version 1 kept a single chat. */
interface PersistedV1 {
  chat?: ChatItem[];
  docs?: DocChange[];
  checks?: CheckEntry[];
  usage?: UsageInfo;
}

/** First line of the first message, shortened: the default title of a new chat. */
export function titleFrom(text: string): string {
  const line = text.trim().split("\n")[0].replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line || "New chat";
}

export function cleanTitle(title: string): string {
  return title.replace(/\s+/g, " ").trim().slice(0, LIMITS.titleChars);
}

/** Reads state.json of either version; anything in flight when the server stopped is no longer pending. */
export function migrateState(raw: PersistedState | PersistedV1, now = Date.now()): PersistedState {
  let state: PersistedState;
  if ("version" in raw && raw.version === 2) {
    state = raw;
  } else {
    const v1 = raw as PersistedV1;
    const chat = v1.chat ?? [];
    const conversations: ConversationRecord[] = chat.length
      ? [
          {
            id: crypto.randomUUID(),
            title: titleFrom(chat.find((m) => m.role === "user")?.text ?? "Earlier chat"),
            createdAt: chat[0].time,
            updatedAt: chat[chat.length - 1].time,
            chat,
            usage: v1.usage ?? { costUsd: 0, turns: 0 },
            agentSessionId: null,
          },
        ]
      : [];
    state = { version: 2, conversations, docs: v1.docs ?? [], checks: v1.checks ?? [] };
  }
  return {
    ...state,
    conversations: state.conversations.map((c) => ({ ...c, chat: c.chat.map(settle) })),
    checks: state.checks.map((c) =>
      c.status === "waiting" || c.status === "reviewing"
        ? { ...c, status: "denied" as const, reason: `${c.reason} (server restarted)`, decidedAt: now, expiresAt: undefined }
        : c,
    ),
  };
}

/**
 * Ends what a restart interrupted: streaming text, unanswered question cards, and secrets
 * (values live only in memory, so a held secret is gone after a restart).
 */
function settle(m: ChatItem): ChatItem {
  if (m.streaming) return { ...m, streaming: false };
  if (m.ask?.state === "open") return { ...m, ask: { ...m.ask, state: "cancelled", expiresAt: undefined } };
  if (m.secret?.state === "requested") return { ...m, secret: { ...m.secret, state: "cancelled", expiresAt: undefined } };
  if (m.secret?.state === "held") return { ...m, secret: { ...m.secret, state: "expired", expiresAt: undefined } };
  return m;
}

/**
 * Holds the dashboard state for all chats, fans events out to every connected dashboard,
 * and persists the state so a restart or reload keeps the history.
 */
export class Hub {
  private readonly clients = new Set<HubClient>();
  private readonly file: JsonFile<PersistedState | PersistedV1>;
  private readonly conversations = new Map<string, ConversationRecord>();
  private readonly status = new Map<string, AgentStatus>();
  private docs: DocChange[];
  private checks: CheckEntry[];
  private settings: AgentSettings;
  private persistTimer: NodeJS.Timeout | null = null;

  constructor(dataDir: string, settings: AgentSettings) {
    this.file = new JsonFile<PersistedState | PersistedV1>(path.join(dataDir, "state.json"), () => ({
      version: 2,
      conversations: [],
      docs: [],
      checks: [],
    }));
    const state = migrateState(this.file.read());
    for (const c of state.conversations) this.conversations.set(c.id, c);
    this.docs = state.docs;
    this.checks = state.checks;
    this.settings = settings;
  }

  addClient(client: HubClient): () => void {
    this.clients.add(client);
    client.send({ type: "snapshot", state: this.snapshot() });
    return () => this.clients.delete(client);
  }

  snapshot(): Snapshot {
    return { conversations: [...this.conversations.values()].map((c) => this.info(c)), docs: this.docs, checks: this.checks, settings: this.settings };
  }

  /* ---------- conversations ---------- */

  has(id: string): boolean {
    return this.conversations.has(id);
  }

  get(id: string): ConversationRecord | undefined {
    return this.conversations.get(id);
  }

  history(id: string): ChatItem[] {
    return this.conversations.get(id)?.chat ?? [];
  }

  /** Creates the chat on its first message. */
  ensure(id: string, firstMessage: string): ConversationRecord {
    const existing = this.conversations.get(id);
    if (existing) return existing;
    const now = Date.now();
    const record: ConversationRecord = {
      id,
      title: titleFrom(firstMessage),
      createdAt: now,
      updatedAt: now,
      chat: [],
      usage: { costUsd: 0, turns: 0 },
      agentSessionId: null,
    };
    this.conversations.set(id, record);
    this.emitInfo(record);
    return record;
  }

  /** Oldest idle chats beyond MAX_CONVERSATIONS, for the caller to delete. */
  overflow(keep: string): string[] {
    const extra = this.conversations.size - MAX_CONVERSATIONS;
    if (extra <= 0) return [];
    return [...this.conversations.values()]
      .filter((c) => c.id !== keep && this.statusOf(c.id) === "idle")
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, extra)
      .map((c) => c.id);
  }

  rename(id: string, title: string): boolean {
    const c = this.conversations.get(id);
    const clean = cleanTitle(title);
    if (!c || !clean) return false;
    c.title = clean;
    this.emitInfo(c);
    return true;
  }

  remove(id: string): boolean {
    if (!this.conversations.delete(id)) return false;
    this.status.delete(id);
    this.emit({ type: "conversation.remove", id });
    return true;
  }

  setAgentSession(id: string, agentSessionId: string | null): void {
    const c = this.conversations.get(id);
    if (!c || c.agentSessionId === agentSessionId) return;
    c.agentSessionId = agentSessionId;
    this.schedulePersist();
  }

  statusOf(id: string): AgentStatus {
    return this.status.get(id) ?? "idle";
  }

  setStatus(id: string, status: AgentStatus): void {
    const c = this.conversations.get(id);
    if (!c || this.statusOf(id) === status) return;
    this.status.set(id, status);
    this.emitInfo(c, false);
  }

  addUsage(id: string, costUsd: number): void {
    const c = this.conversations.get(id);
    if (!c) return;
    c.usage = { costUsd: c.usage.costUsd + costUsd, turns: c.usage.turns + 1 };
    this.emitInfo(c);
  }

  /**
   * What the owner wrote in this chat, including the options they picked on the agent's
   * question cards; the checker judges each action against these only. A card answered by
   * a chat message is skipped: that message is already here.
   */
  ownerMessages(id: string): string[] {
    return this.history(id).flatMap((m) => {
      if (m.role === "user") return [m.text];
      if (m.role === "question" && m.ask?.state === "answered" && m.ask.answers) {
        // Only what the owner picked or typed: the question text comes from the worker, and
        // quoting it here would let the worker put words in the owner's mouth.
        const answers = m.ask.answers;
        return m.ask.questions.map((q) => `Picked as an answer to the agent's question: ${answers[q.question]}`);
      }
      return [];
    });
  }

  /* ---------- chat items ---------- */

  appendChat(id: string, item: ChatItem): void {
    const c = this.conversations.get(id);
    if (!c) return;
    c.chat = [...c.chat, item].slice(-MAX_CHAT);
    c.updatedAt = item.time;
    this.emit({ type: "chat.append", conversationId: id, item });
  }

  chatDelta(id: string, itemId: string, text: string): void {
    const item = this.findChat(id, itemId);
    if (!item) return;
    item.text += text;
    this.emit({ type: "chat.delta", conversationId: id, id: itemId, text }, false);
  }

  updateChat(id: string, item: ChatItem): void {
    const c = this.conversations.get(id);
    if (!c) return;
    c.chat = c.chat.map((m) => (m.id === item.id ? item : m));
    this.emit({ type: "chat.update", conversationId: id, item });
  }

  findChat(id: string, itemId: string): ChatItem | undefined {
    return this.conversations.get(id)?.chat.find((m) => m.id === itemId);
  }

  /* ---------- shared panels ---------- */

  addDoc(change: DocChange): void {
    this.docs = [...this.docs, change].slice(-MAX_DOCS);
    this.emit({ type: "doc.change", change });
  }

  upsertCheck(entry: CheckEntry): void {
    const exists = this.checks.some((c) => c.id === entry.id);
    this.checks = exists ? this.checks.map((c) => (c.id === entry.id ? entry : c)) : [...this.checks, entry].slice(-MAX_CHECKS);
    this.emit({ type: "check.upsert", entry });
  }

  setSettings(settings: AgentSettings): void {
    this.settings = settings;
    this.emit({ type: "settings", settings }, false);
  }

  flush(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    this.file.write({ version: 2, conversations: [...this.conversations.values()], docs: this.docs, checks: this.checks });
  }

  private info(c: ConversationRecord): ConversationInfo {
    return { id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, status: this.statusOf(c.id), usage: c.usage };
  }

  private emitInfo(c: ConversationRecord, persist = true): void {
    this.emit({ type: "conversation.upsert", conversation: this.info(c) }, persist);
  }

  private emit(event: ServerEvent, persist = true): void {
    for (const c of this.clients) c.send(event);
    if (persist) this.schedulePersist();
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => this.flush(), PERSIST_DEBOUNCE_MS);
  }
}
