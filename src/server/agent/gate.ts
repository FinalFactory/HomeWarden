import crypto from "node:crypto";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { LIMITS, type CheckEntry } from "../../shared/protocol.js";
import type { Hub } from "../hub.js";
import type { JsonLines } from "../store.js";
import type { Checker } from "./checker.js";
import { evaluatePolicy, summarizeTool, type PolicyContext } from "./policy.js";

interface PendingApproval {
  resolve: (decision: "allow" | "deny") => void;
}

/**
 * Decides every tool call: deterministic policy first, then the checker agent,
 * then the owner when either says "ask". Each step is shown live in the checker panel.
 */
export class Gate {
  private readonly pending = new Map<string, PendingApproval>();

  constructor(
    private readonly hub: Hub,
    private readonly checker: Checker,
    private readonly audit: JsonLines,
    private readonly policyCtx: PolicyContext,
    private readonly approvalTimeoutMs: number,
  ) {}

  /**
   * Fast deterministic check used by the PreToolUse hook, which runs for every tool,
   * including ones the SDK would allow without asking. Records the denial when it hits.
   */
  hardDeny(toolName: string, input: Record<string, unknown>, toolUseId: string): string | null {
    const d = evaluatePolicy(toolName, input, this.policyCtx);
    if (d.verdict !== "deny") return null;
    this.finish(this.newEntry(toolName, input, toolUseId, d.reason), "denied", d.reason, "high");
    return d.reason;
  }

  private newEntry(toolName: string, input: Record<string, unknown>, toolUseId: string, reason: string): CheckEntry {
    return {
      id: crypto.randomUUID(),
      toolUseId,
      tool: toolName,
      summary: summarizeTool(toolName, input),
      detail: truncate(JSON.stringify(input, null, 2), LIMITS.detailChars),
      stage: "policy",
      status: "reviewing",
      reason,
      time: Date.now(),
    };
  }

  async decide(toolName: string, input: Record<string, unknown>, toolUseId: string, signal: AbortSignal): Promise<PermissionResult> {
    const policy = evaluatePolicy(toolName, input, this.policyCtx);
    if (policy.verdict === "allow") return { behavior: "allow" };

    const entry = this.newEntry(toolName, input, toolUseId, policy.reason);

    if (policy.verdict === "deny") {
      return this.finish(entry, "denied", policy.reason, "high");
    }

    if (policy.verdict === "ask") {
      return this.askHuman({ ...entry, risk: "high" }, policy.reason, signal);
    }

    // policy.verdict === "review"
    this.hub.upsertCheck({ ...entry, stage: "checker", reason: "Checker is reviewing..." });
    const verdict = await this.checker.review(this.hub.ownerMessages(), toolName, input);
    if (signal.aborted) return this.finish({ ...entry, stage: "checker" }, "denied", "Turn was interrupted.");
    const checked: CheckEntry = { ...entry, stage: "checker", risk: verdict.risk };
    switch (verdict.decision) {
      case "allow":
        return this.finish(checked, "allowed", verdict.reason, verdict.risk);
      case "deny":
        return this.finish(checked, "denied", verdict.reason, verdict.risk);
      case "ask":
        return this.askHuman(checked, verdict.reason, signal);
    }
  }

  /** Called when the owner taps approve or deny on the dashboard. */
  resolveApproval(id: string, decision: "allow" | "deny"): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    p.resolve(decision);
    return true;
  }

  /** Deny everything still waiting, e.g. when the conversation is reset. */
  cancelAll(): void {
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.resolve("deny");
    }
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  private async askHuman(entry: CheckEntry, reason: string, signal: AbortSignal): Promise<PermissionResult> {
    const waiting: CheckEntry = {
      ...entry,
      status: "waiting",
      reason,
      expiresAt: Date.now() + this.approvalTimeoutMs,
    };
    this.hub.upsertCheck(waiting);
    this.hub.setStatus("waiting-approval");

    const decision = await new Promise<"allow" | "deny" | "timeout" | "aborted">((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(entry.id);
        resolve("timeout");
      }, this.approvalTimeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        this.pending.delete(entry.id);
        resolve("aborted");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(entry.id, {
        resolve: (d) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(d);
        },
      });
    });

    if (!this.hasPending()) this.hub.setStatus("working");
    const human: CheckEntry = { ...waiting, stage: "human", expiresAt: undefined };
    switch (decision) {
      case "allow":
        return this.finish(human, "allowed", `Approved by you. (${reason})`, entry.risk);
      case "deny":
        return this.finish(human, "denied", `Denied by you. (${reason})`, entry.risk, "The owner denied this action. Do not retry it or work around it; ask how to proceed.");
      case "timeout":
        return this.finish(human, "denied", `No decision in time. (${reason})`, entry.risk);
      case "aborted":
        return this.finish(human, "denied", "Turn was interrupted.", entry.risk);
    }
  }

  private finish(
    entry: CheckEntry,
    status: "allowed" | "denied",
    reason: string,
    risk = entry.risk,
    messageToAgent?: string,
  ): PermissionResult {
    const final: CheckEntry = { ...entry, status, reason, risk, decidedAt: Date.now(), expiresAt: undefined };
    this.hub.upsertCheck(final);
    this.audit.append({ event: "tool.decision", tool: entry.tool, summary: entry.summary, stage: entry.stage, status, risk, reason });
    if (status === "allowed") return { behavior: "allow" };
    return {
      behavior: "deny",
      message: messageToAgent ?? `Blocked by HomeWarden (${entry.stage}): ${reason} Do not try to work around this; explain to the owner what you wanted to do.`,
    };
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n...` : text;
}
