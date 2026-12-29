import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ASK_TOOL, Gate } from "../src/server/agent/gate.js";
import type { Checker } from "../src/server/agent/checker.js";
import { Hub, migrateState } from "../src/server/hub.js";
import type { JsonLines } from "../src/server/store.js";
import type { AgentSettings, ChatItem } from "../src/shared/protocol.js";

const settings: AgentSettings = {
  worker: { model: "claude-opus-5-5", effort: "high" },
  checker: { model: "claude-opus-5-5", effort: "medium" },
  autoApprove: "mid",
};
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NAME = "Which name should the new camera get?";
const APPLY = "How should I apply the change?";
const input = {
  questions: [
    {
      question: NAME,
      header: "Name",
      multiSelect: false,
      options: [
        { label: "garden", description: "As you wrote" },
        { label: "garden_terrace", description: "Take over the terrace history" },
      ],
    },
    {
      question: APPLY,
      header: "Apply",
      multiSelect: false,
      options: [
        { label: "API + restart", description: "Short recording gap" },
        { label: "YAML only", description: "You paste it" },
      ],
    },
  ],
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(timeoutMs = 60_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-q-"));
  dirs.push(dir);
  const hub = new Hub(dir, settings);
  hub.ensure(A, "a");
  hub.ensure(B, "b");
  let reviews = 0;
  const checker = {
    review: async () => {
      reviews++;
      return { decision: "deny", risk: "high", reason: "checker must not see questions" };
    },
  } as unknown as Checker;
  const gate = new Gate(hub, checker, { append: () => {} } as unknown as JsonLines, { protectedDirs: [] }, timeoutMs);
  const ask = (id = A, payload: unknown = input) => gate.decide(id, ASK_TOOL, payload as Record<string, unknown>, "tool-q", new AbortController().signal);
  const card = (id = A): ChatItem => hub.history(id).findLast((m) => m.role === "question")!;
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return { hub, gate, ask, card, tick, reviews: () => reviews };
}

describe("agent questions", () => {
  it("asks the owner directly, without the checker, and hands the answers to the agent", async () => {
    const { hub, gate, ask, card, tick, reviews } = setup();
    const pending = ask();
    await tick();

    expect(card().ask).toMatchObject({ state: "open", questions: input.questions });
    expect(hub.statusOf(A)).toBe("waiting-answer");
    expect(gate.hasPending(A)).toBe(true);

    const answers = { [NAME]: "garden", [APPLY]: "API + restart" };
    expect(gate.answerQuestion(A, card().id, answers)).toBe(true);
    const result = await pending;

    expect(result).toEqual({ behavior: "allow", updatedInput: { ...input, answers } });
    expect(reviews()).toBe(0);
    expect(card().ask).toMatchObject({ state: "answered", answers });
    expect(hub.statusOf(A)).toBe("working");
    expect(gate.hasPending(A)).toBe(false);
    // The checker later judges actions against what the owner chose, but never sees the
    // question text: the worker wrote that, and it could claim consent the owner never gave.
    expect(hub.ownerMessages(A)).toEqual(["Picked as an answer to the agent's question: garden", "Picked as an answer to the agent's question: API + restart"]);
    expect(hub.ownerMessages(A).join("\n")).not.toContain(NAME);
  });

  it("ignores answers from another chat, unknown questions or missing answers", async () => {
    const { gate, ask, card, tick } = setup();
    void ask();
    await tick();
    const id = card().id;
    expect(gate.answerQuestion(B, id, { [NAME]: "x", [APPLY]: "y" })).toBe(false);
    expect(gate.answerQuestion(A, id, { [NAME]: "x" })).toBe(false);
    expect(gate.answerQuestion(A, id, { [NAME]: "x", [APPLY]: "  " })).toBe(false);
    expect(gate.answerQuestion(A, id, { [NAME]: "x", [APPLY]: "y", "Something else?": "z" })).toBe(false);
    expect(card().ask?.state).toBe("open");
  });

  it("tells the agent when the owner skips", async () => {
    const { hub, gate, ask, card, tick } = setup();
    const pending = ask();
    await tick();
    expect(gate.answerQuestion(A, card().id, null)).toBe(true);
    const result = await pending;
    expect(result.behavior).toBe("deny");
    expect(result.behavior === "deny" && result.message).toMatch(/skipped/);
    expect(card().ask?.state).toBe("skipped");
    expect(hub.ownerMessages(A)).toEqual([]);
  });

  it("takes a chat message sent while a question is open as the answer", async () => {
    const { gate, ask, card, tick } = setup();
    const pending = ask();
    await tick();
    expect(gate.replyInChat(B, "unrelated")).toBe(false);
    expect(gate.replyInChat(A, "Call it garden and give me the YAML")).toBe(true);
    const result = await pending;
    expect(result.behavior).toBe("allow");
    const answers = result.behavior === "allow" ? (result.updatedInput as { answers: Record<string, string> }).answers : {};
    expect(answers[NAME]).toContain("Call it garden and give me the YAML");
    expect(Object.keys(answers)).toEqual([NAME, APPLY]);
    expect(card().ask?.state).toBe("replied");
    expect(gate.replyInChat(A, "later message")).toBe(false);
  });

  it("does not count chat-reply answers twice as owner messages", async () => {
    const { hub, gate, ask, tick } = setup();
    const pending = ask();
    await tick();
    hub.appendChat(A, { id: crypto.randomUUID(), role: "user", text: "Use the YAML", time: 2 });
    gate.replyInChat(A, "Use the YAML");
    await pending;
    expect(hub.ownerMessages(A)).toEqual(["Use the YAML"]);
  });

  it("refuses malformed questions without showing them", async () => {
    const { ask, card } = setup();
    for (const bad of [{}, { questions: [] }, { questions: [{ question: "Q?", header: "h", multiSelect: false, options: [{ label: "only one", description: "" }] }] }]) {
      expect((await ask(A, bad)).behavior).toBe("deny");
    }
    expect(card()).toBeUndefined();
  });

  it("expires unanswered questions and cancels them with the chat", async () => {
    const short = setup(20);
    const expired = await short.ask();
    expect(expired.behavior).toBe("deny");
    expect(short.card().ask?.state).toBe("expired");

    const { gate, ask, card, tick, hub } = setup();
    const pending = ask();
    await tick();
    gate.cancelAll(A);
    expect((await pending).behavior).toBe("deny");
    expect(card().ask?.state).toBe("cancelled");
    expect(hub.statusOf(A)).not.toBe("waiting-answer");
  });

  it("closes questions that were open when the server stopped", () => {
    const open: ChatItem = { id: "q", role: "question", text: "", time: 1, ask: { questions: input.questions, state: "open", expiresAt: 5 } };
    const state = migrateState({ version: 2, conversations: [{ id: A, title: "t", createdAt: 1, updatedAt: 1, chat: [open], usage: { costUsd: 0, turns: 0 }, agentSessionId: null }], docs: [], checks: [] });
    expect(state.conversations[0].chat[0].ask).toMatchObject({ state: "cancelled", expiresAt: undefined });
  });
});
