import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Gate } from "../src/server/agent/gate.js";
import type { Checker } from "../src/server/agent/checker.js";
import { Hub, MAX_CONVERSATIONS, migrateState, titleFrom } from "../src/server/hub.js";
import { JsonFile, type JsonLines } from "../src/server/store.js";
import type { AgentSettings, DocChange, ServerEvent } from "../src/shared/protocol.js";

const settings: AgentSettings = {
  worker: { model: "claude-opus-5-5", effort: "high" },
  checker: { model: "claude-opus-5-5", effort: "medium" },
  autoApprove: "mid",
};
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const msg = (role: "user" | "assistant", text: string, time = 1) => ({ id: crypto.randomUUID(), role, text, time });
const doc = (docPath: string, after: string, opts: Partial<DocChange> = {}): DocChange => ({
  id: crypto.randomUUID(),
  path: docPath,
  before: null,
  after,
  source: "tool",
  time: Date.now(),
  ...opts,
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function freshDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-hub-"));
  dirs.push(dir);
  return dir;
}

describe("migrateState", () => {
  it("turns the single v1 chat into one conversation and ends pending work", () => {
    const state = migrateState(
      {
        chat: [msg("user", "Fix the frigate zones\nplease", 10), { ...msg("assistant", "On it", 20), streaming: true }],
        checks: [{ id: "c", toolUseId: "t", tool: "Bash", summary: "x", detail: "", stage: "human", status: "waiting", reason: "r", time: 1 }],
        usage: { costUsd: 0.5, turns: 2 },
      },
      99,
    );
    expect(state.version).toBe(2);
    expect(state.conversations).toHaveLength(1);
    const [c] = state.conversations;
    expect(c).toMatchObject({ title: "Fix the frigate zones", createdAt: 10, updatedAt: 20, usage: { costUsd: 0.5, turns: 2 }, agentSessionId: null });
    expect(c.chat[1].streaming).toBe(false);
    expect(state.checks[0]).toMatchObject({ status: "denied", decidedAt: 99 });
  });

  it("starts empty without a v1 chat", () => {
    expect(migrateState({}).conversations).toEqual([]);
  });
});

describe("titleFrom", () => {
  it("uses the first line and shortens it", () => {
    expect(titleFrom("  restart   nginx \n details")).toBe("restart nginx");
    expect(titleFrom("x".repeat(100))).toHaveLength(58);
    expect(titleFrom("   ")).toBe("New chat");
  });
});

describe("Hub", () => {
  it("keeps chats apart and persists them", () => {
    const dir = freshDir();
    const hub = new Hub(dir, settings);
    const events: ServerEvent[] = [];
    hub.addClient({ send: (e) => events.push(e) });
    hub.ensure(A, "first");
    hub.ensure(B, "second");
    hub.appendChat(A, msg("user", "only in A"));
    hub.appendChat(B, msg("user", "only in B"));
    hub.setStatus(A, "working");

    expect(hub.ownerMessages(A)).toEqual(["only in A"]);
    expect(hub.ownerMessages(B)).toEqual(["only in B"]);
    expect(events.filter((e) => e.type === "chat.append").map((e) => e.type === "chat.append" && e.conversationId)).toEqual([A, B]);

    expect(hub.rename(A, "  Frigate   zones ")).toBe(true);
    expect(hub.get(A)?.title).toBe("Frigate zones");
    expect(hub.rename(A, "   ")).toBe(false);

    hub.flush();
    const reloaded = new Hub(dir, settings);
    expect(reloaded.history(A).map((m) => m.text)).toEqual(["only in A"]);
    // Runtime status is not persisted.
    expect(reloaded.snapshot().conversations.find((c) => c.id === A)?.status).toBe("idle");

    expect(reloaded.remove(B)).toBe(true);
    expect(reloaded.history(B)).toEqual([]);
  });

  it("offers the oldest idle chats for removal beyond the limit", () => {
    const hub = new Hub(freshDir(), settings);
    const ids = Array.from({ length: MAX_CONVERSATIONS + 2 }, () => crypto.randomUUID());
    ids.forEach((id, i) => {
      hub.ensure(id, `chat ${i}`);
      hub.appendChat(id, msg("user", "x", i));
    });
    hub.setStatus(ids[0], "working");
    expect(hub.overflow(ids[ids.length - 1])).toEqual([ids[1], ids[2]]);
  });

  it("closeDoc removes all versions of a path and broadcasts doc.remove", () => {
    const dir = freshDir();
    const hub = new Hub(dir, settings);
    const events: ServerEvent[] = [];
    hub.addClient({ send: (e) => events.push(e) });

    hub.addDoc(doc("/etc/nginx.conf", "v1"));
    hub.addDoc(doc("/etc/nginx.conf", "v2", { before: "v1" }));
    hub.addDoc(doc("/etc/hosts", "127.0.0.1 localhost"));
    events.length = 0;

    expect(hub.closeDoc("/missing")).toBe(false);
    expect(events).toEqual([]);

    expect(hub.closeDoc("/etc/nginx.conf")).toBe(true);
    expect(hub.snapshot().docs.map((d) => d.path)).toEqual(["/etc/hosts"]);
    expect(events).toEqual([{ type: "doc.remove", paths: ["/etc/nginx.conf"] }]);

    hub.stop();
  });

  it("clearDocs empties all docs and broadcasts docs.clear", () => {
    const dir = freshDir();
    const hub = new Hub(dir, settings);
    const events: ServerEvent[] = [];
    hub.addClient({ send: (e) => events.push(e) });

    expect(hub.clearDocs()).toBe(false);
    hub.addDoc(doc("/a.yml", "a"));
    hub.addDoc(doc("/b.yml", "b"));
    events.length = 0;

    expect(hub.clearDocs()).toBe(true);
    expect(hub.snapshot().docs).toEqual([]);
    expect(events).toEqual([{ type: "docs.clear" }]);
    expect(hub.clearDocs()).toBe(false);

    hub.stop();
  });

  it("tracks, closes, interrupts, and clears terminal entries", () => {
    const dir = freshDir();
    const hub = new Hub(dir, settings);
    hub.ensure(A, "chat A");
    const events: ServerEvent[] = [];
    hub.addClient({ send: (e) => events.push(e) });
    events.length = 0;

    hub.upsertTerminal({
      id: "term-1",
      conversationId: A,
      toolUseId: "tu-1",
      connection: "pve1",
      command: "ssh pve1 'uptime'",
      remoteCommand: "uptime",
      stdout: "",
      stderr: "",
      status: "running",
      startedAt: 100,
    });
    hub.upsertTerminal({
      id: "term-2",
      conversationId: A,
      toolUseId: "tu-2",
      connection: "docker1",
      command: "ssh docker1 'docker ps'",
      remoteCommand: "docker ps",
      stdout: "CONTAINER ID\n",
      stderr: "",
      status: "done",
      exitCode: 0,
      startedAt: 200,
      finishedAt: 300,
      durationMs: 100,
    });

    hub.interruptTerminals(A);
    expect(hub.snapshot().terminals.find((t) => t.id === "term-1")?.status).toBe("interrupted");
    expect(hub.closeTerminal("pve1")).toBe(true);
    expect(hub.snapshot().terminals.map((t) => t.connection)).toEqual(["docker1"]);
    expect(hub.clearTerminals()).toBe(true);
    expect(hub.snapshot().terminals).toEqual([]);

    hub.stop();
  });

  it("pruneExpiredDocs removes stale files, keeps files with a fresh version, and respects docTtlMs=0", () => {
    const DAY = 86_400_000;
    const now = Date.now();
    const dir = freshDir();
    // Seed state on disk with expired and partially-fresh files, then load into Hub.
    const seed = new Hub(dir, settings, { docTtlMs: 0 });
    seed.addDoc(doc("/stale.conf", "old-1", { time: now - 10 * DAY }));
    seed.addDoc(doc("/stale.conf", "old-2", { time: now - 8 * DAY }));
    seed.addDoc(doc("/mixed.conf", "old-v1", { time: now - 10 * DAY }));
    seed.addDoc(doc("/mixed.conf", "fresh-v2", { time: now - 1 * DAY }));
    seed.addDoc(doc("/fresh.conf", "v1", { time: now - 2 * DAY }));
    seed.flush();
    seed.stop();

    // state.json should be compact (no pretty-print newlines).
    const rawState = fs.readFileSync(path.join(dir, "state.json"), "utf8");
    expect(rawState.includes("\n")).toBe(false);

    // With docTtlMs=0, pruning is a no-op even far in the future.
    const disabled = new Hub(dir, settings, { docTtlMs: 0 });
    expect(disabled.pruneExpiredDocs(now + 365 * DAY)).toEqual([]);
    expect(disabled.snapshot().docs).toHaveLength(5);
    disabled.stop();

    // With 7-day TTL, startup prunes /stale.conf and keeps both versions of /mixed.conf plus /fresh.conf.
    const hub = new Hub(dir, settings, { docTtlMs: 7 * DAY });
    expect(hub.snapshot().docs.map((d) => [d.path, d.after])).toEqual([
      ["/mixed.conf", "old-v1"],
      ["/mixed.conf", "fresh-v2"],
      ["/fresh.conf", "v1"],
    ]);

    // Later, advancing `now` past /fresh.conf's TTL prunes it and emits doc.remove.
    const events: ServerEvent[] = [];
    hub.addClient({ send: (e) => events.push(e) });
    events.length = 0;

    const pruned = hub.pruneExpiredDocs(now + 5.5 * DAY);
    expect(pruned).toEqual(["/fresh.conf"]);
    expect(events).toEqual([{ type: "doc.remove", paths: ["/fresh.conf"] }]);
    expect(hub.snapshot().docs.map((d) => d.path)).toEqual(["/mixed.conf", "/mixed.conf"]);

    hub.stop();
  });

  it("remove deletes docs belonging to that conversation while keeping others and global docs", () => {
    const dir = freshDir();
    const hub = new Hub(dir, settings);
    hub.ensure(A, "chat A");
    hub.ensure(B, "chat B");
    hub.addDoc(doc("/a.yml", "from A", { conversationId: A }));
    hub.addDoc(doc("/shared.yml", "from A", { conversationId: A }));
    hub.addDoc(doc("/shared.yml", "from B", { conversationId: B }));
    hub.addDoc(doc("/watcher.yml", "from fs", { source: "filesystem" }));

    expect(hub.remove(A)).toBe(true);
    expect(hub.snapshot().docs.map((d) => [d.path, d.after, d.conversationId])).toEqual([
      ["/shared.yml", "from B", B],
      ["/watcher.yml", "from fs", undefined],
    ]);

    hub.stop();
  });

  it("addClient prunes before registering so the new client only receives the pruned snapshot", () => {
    const dir = freshDir();
    const hub = new Hub(dir, settings, { docTtlMs: 1_000 });
    const existingEvents: ServerEvent[] = [];
    hub.addClient({ send: (e) => existingEvents.push(e) });
    hub.addDoc(doc("/old.conf", "v1", { time: Date.now() - 5_000 }));
    existingEvents.length = 0;

    const newClientEvents: ServerEvent[] = [];
    hub.addClient({ send: (e) => newClientEvents.push(e) });

    expect(existingEvents).toEqual([{ type: "doc.remove", paths: ["/old.conf"] }]);
    expect(newClientEvents).toHaveLength(1);
    expect(newClientEvents[0].type).toBe("snapshot");
    if (newClientEvents[0].type === "snapshot") {
      expect(newClientEvents[0].state.docs).toEqual([]);
    }

    hub.stop();
  });
});

describe("JsonFile", () => {
  it("prevents a stale async write from overwriting a newer synchronous write and cleans up temp files", async () => {
    const dir = freshDir();
    const file = new JsonFile<{ v: number }>(path.join(dir, "data.json"), () => ({ v: 0 }), { compact: true });
    const first = file.writeAsync({ v: 1 });
    const second = file.writeAsync({ v: 2 });
    file.write({ v: 3 });
    await Promise.all([first, second]);
    expect(file.read()).toEqual({ v: 3 });
    expect(fs.readdirSync(dir)).toEqual(["data.json"]);
  });

  it("serializes concurrent async writes so the last write wins", async () => {
    const dir = freshDir();
    const file = new JsonFile<{ v: number }>(path.join(dir, "data.json"), () => ({ v: 0 }), { compact: true });
    const writes = Array.from({ length: 10 }, (_, i) => file.writeAsync({ v: i + 1 }));
    await Promise.all(writes);
    expect(file.read()).toEqual({ v: 10 });
    expect(fs.readdirSync(dir)).toEqual(["data.json"]);
  });
});

describe("Gate", () => {
  it("shows the checker only the owner messages of the chat that proposed the action", async () => {
    const hub = new Hub(freshDir(), settings);
    hub.ensure(A, "a");
    hub.ensure(B, "b");
    hub.appendChat(A, msg("user", "you may restart nginx"));
    hub.appendChat(B, msg("user", "just look at the logs"));
    const seen: string[][] = [];
    const checker = {
      review: async (owner: string[]) => {
        seen.push(owner);
        return { decision: "allow", risk: "low", reason: "ok" };
      },
    } as unknown as Checker;
    const audit = { append: () => {} } as unknown as JsonLines;
    const gate = new Gate(hub, checker, audit, { protectedDirs: [] }, 60_000);

    const result = await gate.decide(B, "WebFetch", { url: "https://example.com" }, "tool-1", new AbortController().signal);
    expect(result.behavior).toBe("allow");
    expect(seen).toEqual([["just look at the logs"]]);
    expect(hub.snapshot().checks.at(-1)).toMatchObject({ conversationId: B, status: "allowed" });
  });

  it("cancels pending approvals of one chat only", async () => {
    const hub = new Hub(freshDir(), settings);
    hub.ensure(A, "a");
    hub.ensure(B, "b");
    const checker = { review: async () => ({ decision: "ask", risk: "high", reason: "unsure" }) } as unknown as Checker;
    const gate = new Gate(hub, checker, { append: () => {} } as unknown as JsonLines, { protectedDirs: [] }, 60_000);
    const signal = new AbortController().signal;

    const a = gate.decide(A, "WebFetch", { url: "https://a.example" }, "t-a", signal);
    const b = gate.decide(B, "WebFetch", { url: "https://b.example" }, "t-b", signal);
    await new Promise((r) => setTimeout(r, 0));
    expect(hub.statusOf(A)).toBe("waiting-approval");
    expect(gate.hasPending(A) && gate.hasPending(B)).toBe(true);

    gate.cancelAll(A);
    expect((await a).behavior).toBe("deny");
    expect(gate.hasPending(A)).toBe(false);
    expect(gate.hasPending(B)).toBe(true);

    const waitingB = hub.snapshot().checks.find((c) => c.conversationId === B && c.status === "waiting")!;
    expect(gate.resolveApproval(waitingB.id, "allow")).toBe(true);
    expect((await b).behavior).toBe("allow");
  });
});
