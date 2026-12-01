import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ASK_TOOL, Gate } from "../src/server/agent/gate.js";
import type { Checker } from "../src/server/agent/checker.js";
import { Hub } from "../src/server/hub.js";
import type { JsonLines } from "../src/server/store.js";
import type { AgentSettings } from "../src/shared/protocol.js";

const settings: AgentSettings = {
  worker: { model: "claude-opus-5-5", effort: "high" },
  checker: { model: "claude-opus-5-5", effort: "medium" },
};
const A = "11111111-1111-4111-8111-111111111111";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-gate-"));
  dirs.push(dir);
  const hub = new Hub(dir, settings);
  hub.ensure(A, "a");
  const audit: Record<string, unknown>[] = [];
  const checker = { review: async () => ({ decision: "allow", risk: "low", reason: "fine" }) } as unknown as Checker;
  const gate = new Gate(hub, checker, { append: (e: Record<string, unknown>) => audit.push(e) } as unknown as JsonLines, { protectedDirs: ["/var/lib/homewarden"] }, 60_000);
  return { hub, gate, audit };
}

describe("Gate.preToolUse", () => {
  it("makes the SDK ask HomeWarden for everything the rules do not allow outright", () => {
    const { gate, hub } = setup();
    // The SDK may auto-allow read-only shell commands; the checker must still see them.
    expect(gate.preToolUse(A, "Bash", { command: "ls /srv" }, "t1")).toEqual({ decision: "ask", reason: expect.any(String) });
    expect(gate.preToolUse(A, "Write", { file_path: "/srv/x" }, "t2")).toMatchObject({ decision: "ask" });
    expect(gate.preToolUse(A, ASK_TOOL, { questions: [] }, "t3")).toMatchObject({ decision: "ask" });
    // Rule-allowed lookups need no prompt.
    expect(gate.preToolUse(A, "Read", { file_path: "/srv/ha/configuration.yaml" }, "t4")).toBeNull();
    // Hard denials are recorded right away.
    expect(gate.preToolUse(A, "Read", { file_path: "/var/lib/homewarden/sessions.json" }, "t5")).toMatchObject({ decision: "deny" });
    expect(hub.snapshot().checks.at(-1)).toMatchObject({ status: "denied", toolUseId: "t5" });
  });
});

describe("Gate.decide", () => {
  it("writes rule-allowed lookups to the audit log", async () => {
    const { gate, audit } = setup();
    const result = await gate.decide(A, "Read", { file_path: "/srv/ha/configuration.yaml" }, "t1", new AbortController().signal);
    expect(result).toEqual({ behavior: "allow" });
    expect(audit).toContainEqual(expect.objectContaining({ event: "tool.decision", tool: "Read", stage: "policy", status: "allowed", summary: "/srv/ha/configuration.yaml" }));
  });
});
