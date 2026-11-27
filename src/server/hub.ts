import path from "node:path";
import type {
  AgentStatus,
  ChatItem,
  CheckEntry,
  DocChange,
  ServerEvent,
  Snapshot,
  UsageInfo,
} from "../shared/protocol.js";
import { JsonFile } from "./store.js";

export interface HubClient {
  send(event: ServerEvent): void;
}

const MAX_CHAT = 500;
const MAX_CHECKS = 300;
const MAX_DOCS = 100;
const PERSIST_DEBOUNCE_MS = 1_000;

type PersistedState = Omit<Snapshot, "status" | "models">;

/**
 * Holds the dashboard state, fans events out to every connected dashboard, and
 * persists the state so a restart or reload keeps the history.
 */
export class Hub {
  private readonly clients = new Set<HubClient>();
  private readonly file: JsonFile<PersistedState>;
  private state: Snapshot;
  private persistTimer: NodeJS.Timeout | null = null;

  constructor(dataDir: string, models: Snapshot["models"]) {
    this.file = new JsonFile(path.join(dataDir, "state.json"), () => ({
      chat: [],
      docs: [],
      checks: [],
      usage: { costUsd: 0, turns: 0 },
    }));
    const persisted = this.file.read();
    // Anything that was in flight when the server stopped is no longer pending.
    const checks = persisted.checks.map((c) =>
      c.status === "waiting" || c.status === "reviewing"
        ? { ...c, status: "denied" as const, reason: `${c.reason} (server restarted)`, decidedAt: Date.now() }
        : c,
    );
    const chat = persisted.chat.map((m) => (m.streaming ? { ...m, streaming: false } : m));
    this.state = { ...persisted, chat, checks, status: "idle", models };
  }

  addClient(client: HubClient): () => void {
    this.clients.add(client);
    client.send({ type: "snapshot", state: this.state });
    return () => this.clients.delete(client);
  }

  ownerMessages(): string[] {
    return this.state.chat.filter((m) => m.role === "user").map((m) => m.text);
  }

  appendChat(item: ChatItem): void {
    this.state.chat = [...this.state.chat, item].slice(-MAX_CHAT);
    this.emit({ type: "chat.append", item });
  }

  chatDelta(id: string, text: string): void {
    const item = this.state.chat.find((m) => m.id === id);
    if (!item) return;
    item.text += text;
    this.emit({ type: "chat.delta", id, text }, false);
  }

  updateChat(item: ChatItem): void {
    this.state.chat = this.state.chat.map((m) => (m.id === item.id ? item : m));
    this.emit({ type: "chat.update", item });
  }

  findChat(id: string): ChatItem | undefined {
    return this.state.chat.find((m) => m.id === id);
  }

  addDoc(change: DocChange): void {
    this.state.docs = [...this.state.docs, change].slice(-MAX_DOCS);
    this.emit({ type: "doc.change", change });
  }

  upsertCheck(entry: CheckEntry): void {
    const exists = this.state.checks.some((c) => c.id === entry.id);
    this.state.checks = exists
      ? this.state.checks.map((c) => (c.id === entry.id ? entry : c))
      : [...this.state.checks, entry].slice(-MAX_CHECKS);
    this.emit({ type: "check.upsert", entry });
  }

  setStatus(status: AgentStatus): void {
    if (this.state.status === status) return;
    this.state.status = status;
    this.emit({ type: "status", status }, false);
  }

  addUsage(costUsd: number): void {
    const usage: UsageInfo = { costUsd: this.state.usage.costUsd + costUsd, turns: this.state.usage.turns + 1 };
    this.state.usage = usage;
    this.emit({ type: "usage", usage });
  }

  reset(): void {
    this.state = { ...this.state, chat: [], docs: [], checks: [], usage: { costUsd: 0, turns: 0 }, status: "idle" };
    this.emit({ type: "reset" });
    this.emit({ type: "snapshot", state: this.state });
  }

  flush(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    const { status: _s, models: _m, ...persist } = this.state;
    this.file.write(persist);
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
