import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Gate } from "../src/server/agent/gate.js";
import type { Checker } from "../src/server/agent/checker.js";
import { Hub, MAX_CONVERSATIONS, migrateState, titleFrom } from "../src/server/hub.js";
import type { JsonLines } from "../src/server/store.js";
import type { AgentSettings, ServerEvent } from "../src/shared/protocol.js";

const settings: AgentSettings = {
  worker: { model: "claude-opus-5-5", effort: "high" },
  checker: { model: "claude-opus-5-5", effort: "medium" },
};
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const msg = (role: "user" | "assistant", text: string, time = 1) => ({ id: crypto.randomUUID(), role, text, time });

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
