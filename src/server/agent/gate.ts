import crypto from "node:crypto";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  LIMITS,
  type AgentQuestion,
  type AutoApproveLevel,
  type ChatItem,
  type CheckEntry,
  type CheckStage,
  type QuestionState,
} from "../../shared/protocol.js";
import type { Hub } from "../hub.js";
import type { JsonLines } from "../store.js";
import type { Checker } from "./checker.js";
import { evaluatePolicy, summarizeTool, toolDetail, type PolicyContext } from "./policy.js";

const OVERRIDE_TTL_MS = 10 * 60_000;

interface PendingApproval {
  conversationId: string;
  resolve: (decision: "allow" | "deny") => void;
}

interface DeniedCall {
  conversationId: string;
  toolName: string;
  input: Record<string, unknown>;
  summary: string;
  stage: CheckStage;
  reason: string;
}

interface PendingOverride {
  conversationId: string;
  reason: string;
  expiresAt: number;
}

export interface GateOptions {
  /** Returns the current checker auto-approve level (defaults to "mid"). */
  getAutoApprove?: () => AutoApproveLevel;
}

export interface OverrideGranted {
  conversationId: string;
  toolName: string;
  summary: string;
  reason: string;
}

/** The agent's built-in tool for multiple-choice questions to the user. */
export const ASK_TOOL = "AskUserQuestion";

type QuestionReply =
  | { kind: "answers"; answers: Record<string, string> }
  | { kind: "replied"; text: string }
  | { kind: "skipped" | "expired" | "cancelled" };

interface PendingQuestion {
  conversationId: string;
  questions: AgentQuestion[];
  resolve: (reply: QuestionReply) => void;
}

// The agent writes these; caps keep a runaway question from flooding the dashboard.
const QuestionsSchema = z.object({
  questions: z
    .array(
      z.object({
        question: z.string().trim().min(1).max(1_000),
        header: z.string().trim().max(40).default(""),
        options: z.array(z.object({ label: z.string().trim().min(1).max(200), description: z.string().max(1_000).default("") })).min(2).max(4),
        multiSelect: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(4)
    .refine((qs) => new Set(qs.map((q) => q.question)).size === qs.length, "Questions must differ."),
});

/**
 * Decides every tool call: deterministic policy first, then the checker agent,
 * then the owner when either says "ask". Each step is shown live in the checker panel.
 */
export class Gate {
  private readonly pending = new Map<string, PendingApproval>();
  /** Open question cards by chat item id. */
  private readonly questions = new Map<string, PendingQuestion>();
  /** Denied calls from this process run that the owner may allow once via press-and-hold override. */
  private readonly deniedCalls = new Map<string, DeniedCall>();
  /** One-time exact-call overrides granted by the owner, keyed by conversation + tool + canonical input. */
  private readonly overrides = new Map<string, PendingOverride>();

  constructor(
    private readonly hub: Hub,
    private readonly checker: Checker,
    private readonly audit: JsonLines,
    private readonly policyCtx: PolicyContext,
    private readonly approvalTimeoutMs: number,
    private readonly options: GateOptions = {},
  ) {}

  /**
   * The PreToolUse hook's decision. The hook runs for every tool, including ones the SDK
   * would allow on its own (read-only shell commands, for example). Rule denials end here and
   * are recorded; everything the rules do not allow outright becomes "ask", which makes the
   * SDK call `canUseTool` and so `decide()`. Null lets the SDK go on (rule-allowed lookups,
   * which `decide()` would allow too).
   */
  preToolUse(conversationId: string, toolName: string, input: Record<string, unknown>, toolUseId: string): { decision: "deny" | "ask"; reason: string } | null {
    if (this.hasOverride(conversationId, toolName, input)) {
      return { decision: "ask", reason: "Owner granted a one-time override." };
    }
    const d = evaluatePolicy(toolName, input, this.policyCtx);
    if (d.verdict === "allow" && toolName !== ASK_TOOL) return null;
    if (d.verdict === "deny") {
      const overridable = d.overridable !== false;
      const entry = this.newEntry(conversationId, toolName, input, toolUseId, d.reason, overridable);
      if (overridable) {
        this.rememberDenied(entry.id, { conversationId, toolName, input, summary: entry.summary, stage: "policy", reason: d.reason });
      }
      this.finish(entry, "denied", d.reason, "high");
      return {
        decision: "deny",
        reason: overridable ? `${d.reason} The owner can allow this exact call once in the Checker panel.` : d.reason,
      };
    }
    return { decision: "ask", reason: `HomeWarden reviews this call: ${d.reason}` };
  }

  private newEntry(
    conversationId: string,
    toolName: string,
    input: Record<string, unknown>,
    toolUseId: string,
    reason: string,
    overridable?: boolean,
  ): CheckEntry {
    return {
      id: crypto.randomUUID(),
      conversationId,
      toolUseId,
      tool: toolName,
      summary: summarizeTool(toolName, input),
      detail: toolDetail(toolName, input),
      stage: "policy",
      status: "reviewing",
      reason,
      time: Date.now(),
      ...(overridable ? { overridable: true } : {}),
    };
  }

  async decide(
    conversationId: string,
    toolName: string,
    input: Record<string, unknown>,
    toolUseId: string,
    signal: AbortSignal,
  ): Promise<PermissionResult> {
    // A question is not an action: it goes straight to the owner, who answers it.
    if (toolName === ASK_TOOL) return this.askOwner(conversationId, input, signal);

    // One-time owner override for an exact previously blocked call.
    const override = this.takeOverride(conversationId, toolName, input);
    if (override) {
      const entry: CheckEntry = {
        ...this.newEntry(conversationId, toolName, input, toolUseId, override.reason),
        stage: "human",
        risk: "high",
        title: "Owner override (one-time)",
      };
      return this.finish(entry, "allowed", `Allowed once by you (overrode: ${override.reason})`, "high");
    }

    const policy = evaluatePolicy(toolName, input, this.policyCtx);
    if (policy.verdict === "allow") {
      // Not shown in the checker panel (too frequent), but on record.
      this.audit.append({ event: "tool.decision", conversation: conversationId, tool: toolName, summary: summarizeTool(toolName, input), stage: "policy", status: "allowed", reason: policy.reason });
      return { behavior: "allow" };
    }

    const entry = this.newEntry(conversationId, toolName, input, toolUseId, policy.reason);

    if (policy.verdict === "deny") {
      const overridable = policy.overridable !== false;
      const deniedEntry: CheckEntry = overridable ? { ...entry, overridable: true } : entry;
      if (overridable) {
        this.rememberDenied(entry.id, { conversationId, toolName, input, summary: entry.summary, stage: "policy", reason: policy.reason });
      }
      return this.finish(
        deniedEntry,
        "denied",
        policy.reason,
        "high",
        overridable
          ? `Blocked by HomeWarden (policy): ${policy.reason} Do not try to work around this; explain to the owner what you wanted to do. The owner can allow this exact call once in the Checker panel.`
          : undefined,
      );
    }

    const mustAsk = policy.verdict === "ask";
    const ruleTitle = mustAsk ? policy.reason.replace(/\.+$/, "") : undefined;

    // Always run the independent checker, even for policy "ask" rules: it can block outright
    // attacks and write a specific title and explanation of what the action actually does.
    this.hub.upsertCheck({
      ...entry,
      stage: "checker",
      risk: mustAsk ? "high" : undefined,
      title: ruleTitle,
      reason: "Checker is reviewing...",
    });
    // Only this chat's owner messages: approval given in one chat must not cover another.
    const verdict = await this.checker.review(this.hub.ownerMessages(conversationId), toolName, input);
    if (signal.aborted) return this.finish({ ...entry, stage: "checker", title: ruleTitle }, "denied", "Turn was interrupted.");
    const title = verdict.title?.trim() || ruleTitle;
    const risk = mustAsk && !verdict.title?.trim() ? "high" : verdict.risk;
    const checked: CheckEntry = { ...entry, stage: "checker", risk, title };
    if (verdict.decision === "deny") {
      this.rememberDenied(checked.id, { conversationId, toolName, input, summary: checked.summary, stage: "checker", reason: verdict.reason });
      return this.finish(
        { ...checked, overridable: true },
        "denied",
        verdict.reason,
        mustAsk ? "high" : verdict.risk,
        `Blocked by HomeWarden (checker): ${verdict.reason} Do not try to work around this; explain to the owner what you wanted to do. The owner can allow this exact call once in the Checker panel.`,
      );
    }

    const autoApprove = this.options.getAutoApprove?.() ?? "mid";
    // Secret guards (place_secret, sealed folder access) and checker errors/refusals always fail closed to human approval.
    const alwaysAsk = Boolean(policy.secretGuard) || Boolean(verdict.failed);
    const autoAllowed =
      !alwaysAsk &&
      ((autoApprove === "low" && !mustAsk && verdict.decision === "allow" && verdict.risk === "low") ||
        (autoApprove === "mid" && !mustAsk && verdict.decision === "allow" && (verdict.risk === "low" || verdict.risk === "medium")) ||
        (autoApprove === "high" && (verdict.decision === "allow" || verdict.decision === "ask")));

    if (autoAllowed) {
      const reason =
        mustAsk || verdict.decision === "ask"
          ? `${verdict.reason} (Auto-approved at High level.)`
          : verdict.reason;
      return this.finish(checked, "allowed", reason, risk);
    }

    if (mustAsk) {
      const reason = verdict.decision === "allow" ? `${verdict.reason} Rule requires your approval: ${policy.reason}` : verdict.reason;
      return this.askHuman(checked, reason, signal);
    }
    if (verdict.decision === "allow") {
      const suffix =
        autoApprove === "none"
          ? "Auto-approve is set to None."
          : `Risk (${verdict.risk}) exceeds Auto-approve (${autoApprove}).`;
      return this.askHuman(checked, `${verdict.reason} ${suffix}`, signal);
    }
    return this.askHuman(checked, verdict.reason, signal);
  }

  /**
   * Grants a one-time exact-call override for a previously denied check entry from this server run.
   * Returns details for auditing and nudging the agent to retry, or null if unknown/already used.
   */
  overrideDenied(id: string): OverrideGranted | null {
    const denied = this.deniedCalls.get(id);
    if (!denied) return null;
    this.deniedCalls.delete(id);
    const sig = callSignature(denied.conversationId, denied.toolName, denied.input);
    this.overrides.set(sig, {
      conversationId: denied.conversationId,
      reason: denied.reason,
      expiresAt: Date.now() + OVERRIDE_TTL_MS,
    });
    const existing = this.hub.findCheck(id);
    if (existing) {
      this.hub.upsertCheck({ ...existing, overridable: false, overridden: true });
    }
    return {
      conversationId: denied.conversationId,
      toolName: denied.toolName,
      summary: denied.summary,
      reason: denied.reason,
    };
  }

  /** Drops stored denied-call and override state for a deleted chat. */
  clearConversation(conversationId: string): void {
    for (const [id, d] of this.deniedCalls) {
      if (d.conversationId === conversationId) this.deniedCalls.delete(id);
    }
    for (const [k, o] of this.overrides) {
      if (o.conversationId === conversationId) this.overrides.delete(k);
    }
  }

  private rememberDenied(id: string, call: DeniedCall): void {
    this.deniedCalls.set(id, call);
    while (this.deniedCalls.size > LIMITS.maxChecks) {
      const oldest = this.deniedCalls.keys().next().value;
      if (oldest === undefined) break;
      this.deniedCalls.delete(oldest);
    }
  }

  private hasOverride(conversationId: string, toolName: string, input: Record<string, unknown>): boolean {
    const sig = callSignature(conversationId, toolName, input);
    const ov = this.overrides.get(sig);
    if (!ov) return false;
    if (ov.expiresAt <= Date.now()) {
      this.overrides.delete(sig);
      return false;
    }
    return true;
  }

  private takeOverride(conversationId: string, toolName: string, input: Record<string, unknown>): PendingOverride | null {
    const sig = callSignature(conversationId, toolName, input);
    const ov = this.overrides.get(sig);
    if (!ov) return null;
    this.overrides.delete(sig);
    if (ov.expiresAt <= Date.now()) return null;
    return ov;
  }

  /** Called when the owner taps approve or deny on the dashboard. */
  resolveApproval(id: string, decision: "allow" | "deny"): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    p.resolve(decision);
    return true;
  }

  /**
   * The owner's answers to a question card, or null to skip it. Every question needs a
   * non-empty answer; anything else (wrong chat, unknown question) is ignored.
   */
  answerQuestion(conversationId: string, itemId: string, answers: Record<string, string> | null): boolean {
    const p = this.questions.get(itemId);
    if (!p || p.conversationId !== conversationId) return false;
    if (answers === null) {
      p.resolve({ kind: "skipped" });
      return true;
    }
    const asked = new Set(p.questions.map((q) => q.question));
    const keys = Object.keys(answers);
    const complete =
      keys.length === asked.size && keys.every((k) => asked.has(k) && answers[k].trim().length > 0 && answers[k].length <= LIMITS.answerChars);
    if (!complete) return false;
    p.resolve({ kind: "answers", answers: Object.fromEntries(keys.map((k) => [k, answers[k].trim()])) });
    return true;
  }

  /**
   * The owner wrote in the chat while a question card was open: that message is the answer.
   * Returns false when nothing was waiting, so the caller sends it as a normal prompt.
   */
  replyInChat(conversationId: string, text: string): boolean {
    for (const p of this.questions.values()) {
      if (p.conversationId !== conversationId) continue;
      p.resolve({ kind: "replied", text });
      return true;
    }
    return false;
  }

  /** Deny everything still waiting in one chat (or in all), e.g. when it is stopped or deleted. */
  cancelAll(conversationId?: string): void {
    for (const [id, p] of this.pending) {
      if (conversationId && p.conversationId !== conversationId) continue;
      this.pending.delete(id);
      p.resolve("deny");
    }
    for (const p of [...this.questions.values()]) {
      if (conversationId && p.conversationId !== conversationId) continue;
      p.resolve({ kind: "cancelled" });
    }
  }

  hasPending(conversationId: string): boolean {
    for (const p of this.pending.values()) if (p.conversationId === conversationId) return true;
    for (const p of this.questions.values()) if (p.conversationId === conversationId) return true;
    return false;
  }

  private async askOwner(conversationId: string, input: Record<string, unknown>, signal: AbortSignal): Promise<PermissionResult> {
    const parsed = QuestionsSchema.safeParse(input);
    if (!parsed.success) {
      return { behavior: "deny", message: "HomeWarden could not show these questions (1-4 distinct questions with 2-4 options each). Ask in plain text instead." };
    }
    const questions: AgentQuestion[] = parsed.data.questions;
    const card: ChatItem = {
      id: crypto.randomUUID(),
      role: "question",
      text: "",
      time: Date.now(),
      ask: { questions, state: "open", expiresAt: Date.now() + this.approvalTimeoutMs },
    };
    this.hub.appendChat(conversationId, card);
    this.hub.setStatus(conversationId, "waiting-answer");
    this.audit.append({ event: "question.asked", conversation: conversationId, count: questions.length });

    const reply = await new Promise<QuestionReply>((resolve) => {
      const done = (r: QuestionReply) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.questions.delete(card.id);
        resolve(r);
      };
      const timer = setTimeout(() => done({ kind: "expired" }), this.approvalTimeoutMs);
      const onAbort = () => done({ kind: "cancelled" });
      signal.addEventListener("abort", onAbort, { once: true });
      this.questions.set(card.id, { conversationId, questions, resolve: done });
    });

    const state: QuestionState = reply.kind === "answers" ? "answered" : reply.kind;
    let answers: Record<string, string> | undefined;
    if (reply.kind === "answers") answers = reply.answers;
    if (reply.kind === "replied") {
      // One reply covers every question; the agent reads it in the first answer.
      answers = Object.fromEntries(
        questions.map((q, i) => [q.question, i === 0 ? `The owner replied in the chat instead of choosing: ${reply.text}` : "(see the owner's reply to the first question)"]),
      );
    }
    this.hub.updateChat(conversationId, { ...card, ask: { questions, state, answers } });
    this.audit.append({ event: "question.closed", conversation: conversationId, state });
    if (!this.hasPending(conversationId)) this.hub.setStatus(conversationId, state === "cancelled" ? "idle" : "working");

    if (answers) return { behavior: "allow", updatedInput: { ...input, answers } };
    const why: Record<string, string> = {
      skipped: "The owner skipped your questions. Do not ask them again right away; continue only where it is safe, or explain in plain text what you need.",
      expired: "The owner did not answer in time. Stop here and summarize what you need from them.",
      cancelled: "The turn was interrupted.",
    };
    return { behavior: "deny", message: why[state] };
  }

  private async askHuman(entry: CheckEntry, reason: string, signal: AbortSignal): Promise<PermissionResult> {
    const waiting: CheckEntry = {
      ...entry,
      status: "waiting",
      reason,
      expiresAt: Date.now() + this.approvalTimeoutMs,
    };
    const conversationId = entry.conversationId ?? "";
    this.hub.upsertCheck(waiting);
    this.hub.setStatus(conversationId, "waiting-approval");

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
        conversationId,
        resolve: (d) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(d);
        },
      });
    });

    if (!this.hasPending(conversationId)) this.hub.setStatus(conversationId, "working");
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
    this.audit.append({
      event: "tool.decision",
      conversation: entry.conversationId,
      tool: entry.tool,
      summary: entry.summary,
      stage: entry.stage,
      status,
      risk,
      ...(entry.title ? { title: entry.title } : {}),
      reason,
    });
    if (status === "allowed") return { behavior: "allow" };
    return {
      behavior: "deny",
      message: messageToAgent ?? `Blocked by HomeWarden (${entry.stage}): ${reason} Do not try to work around this; explain to the owner what you wanted to do.`,
    };
  }
}

/** Deterministic key for one exact tool call in one conversation. Ignores Bash `description`. */
function callSignature(conversationId: string, toolName: string, input: Record<string, unknown>): string {
  const normalized =
    toolName === "Bash" && typeof input.command === "string"
      ? Object.fromEntries(Object.entries(input).filter(([k]) => k !== "description"))
      : input;
  return `${conversationId}\0${toolName}\0${stableJson(normalized)}`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
