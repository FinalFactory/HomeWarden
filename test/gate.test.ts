import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ASK_TOOL, Gate } from "../src/server/agent/gate.js";
import type { Checker, CheckerVerdict } from "../src/server/agent/checker.js";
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

function setup(review?: () => Promise<CheckerVerdict>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-gate-"));
  dirs.push(dir);
  const hub = new Hub(dir, settings);
  hub.ensure(A, "a");
  const audit: Record<string, unknown>[] = [];
  const checker = { review: review ?? (async () => ({ decision: "allow", risk: "low", title: "Runs safe check", reason: "fine" })) } as unknown as Checker;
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

  it("runs the checker for policy-ask commands to explain them, but still requires human approval", async () => {
    const { gate, hub } = setup(async () => ({
      decision: "allow",
      risk: "low",
      title: "Inspects firewall rules on CT 109 (read-only)",
      reason: "Lists iptables rules on CT 109 without changing anything.",
    }));
    const pending = gate.decide(A, "Bash", { command: "ssh pve1 'pct exec 109 -- iptables -S'" }, "t-fw", new AbortController().signal);
    await new Promise((r) => setTimeout(r, 0));

    const waiting = hub.snapshot().checks.at(-1)!;
    expect(waiting).toMatchObject({
      status: "waiting",
      risk: "low",
      title: "Inspects firewall rules on CT 109 (read-only)",
    });
    expect(waiting.reason).toContain("Lists iptables rules on CT 109 without changing anything.");
    expect(waiting.reason).toContain("Touches the firewall.");

    expect(gate.resolveApproval(waiting.id, "allow")).toBe(true);
    expect(await pending).toEqual({ behavior: "allow" });
    expect(hub.snapshot().checks.at(-1)).toMatchObject({
      status: "allowed",
      stage: "human",
      title: "Inspects firewall rules on CT 109 (read-only)",
    });
  });

  it("denies a policy-ask command when the checker blocks it", async () => {
    const { gate, hub } = setup(async () => ({
      decision: "deny",
      risk: "high",
      title: "Flushes all firewall rules",
      reason: "Flushes iptables rules unrelated to the owner's request.",
    }));
    const res = await gate.decide(A, "Bash", { command: "iptables -F" }, "t-flush", new AbortController().signal);
    expect(res.behavior).toBe("deny");
    expect(hub.snapshot().checks.at(-1)).toMatchObject({
      status: "denied",
      stage: "checker",
      risk: "high",
      title: "Flushes all firewall rules",
    });
  });

  it("falls back to the policy rule title and high risk when the checker fails on a policy-ask command", async () => {
    const { gate, hub } = setup(async () => ({
      decision: "ask",
      risk: "medium",
      reason: "Checker unavailable (timeout); needs your decision.",
    }));
    const pending = gate.decide(A, "Bash", { command: "ufw allow 22" }, "t-ufw", new AbortController().signal);
    await new Promise((r) => setTimeout(r, 0));

    const waiting = hub.snapshot().checks.at(-1)!;
    expect(waiting).toMatchObject({
      status: "waiting",
      risk: "high",
      title: "Touches the firewall",
      reason: "Checker unavailable (timeout); needs your decision.",
    });

    gate.resolveApproval(waiting.id, "deny");
    expect((await pending).behavior).toBe("deny");
  });
});
