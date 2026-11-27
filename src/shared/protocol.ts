/**
 * Wire protocol shared by the server and the dashboard.
 * Every message over the WebSocket is one of these shapes, JSON-encoded.
 */

export type AgentStatus = "idle" | "thinking" | "working" | "waiting-approval" | "error";

export type ChatRole = "user" | "assistant" | "tool" | "system";

export interface ChatItem {
  id: string;
  role: ChatRole;
  text: string;
  time: number;
  /** True while assistant text is still streaming in. */
  streaming?: boolean;
  /** Set for role "tool": which tool ran and a one-line summary. */
  tool?: { name: string; summary: string; toolUseId: string };
}

export type DocSource = "tool" | "filesystem";

export interface DocChange {
  id: string;
  path: string;
  /** Content before the change; null when the file did not exist or was unknown. */
  before: string | null;
  /** Content after the change; null when the file was deleted. */
  after: string | null;
  source: DocSource;
  tool?: string;
  time: number;
}

export type CheckStage = "policy" | "checker" | "human";
export type CheckStatus = "reviewing" | "waiting" | "allowed" | "denied";
export type Risk = "low" | "medium" | "high";

export interface CheckEntry {
  id: string;
  toolUseId: string;
  tool: string;
  summary: string;
  /** Pretty-printed tool input, truncated for display. */
  detail: string;
  stage: CheckStage;
  status: CheckStatus;
  risk?: Risk;
  reason: string;
  time: number;
  decidedAt?: number;
  /** Deadline for a human decision (epoch ms) while status is "waiting". */
  expiresAt?: number;
}

export interface UsageInfo {
  costUsd: number;
  turns: number;
}

export interface Snapshot {
  chat: ChatItem[];
  docs: DocChange[];
  checks: CheckEntry[];
  status: AgentStatus;
  usage: UsageInfo;
  models: { worker: string; checker: string };
}

export type ServerEvent =
  | { type: "snapshot"; state: Snapshot }
  | { type: "chat.append"; item: ChatItem }
  | { type: "chat.delta"; id: string; text: string }
  | { type: "chat.update"; item: ChatItem }
  | { type: "doc.change"; change: DocChange }
  | { type: "check.upsert"; entry: CheckEntry }
  | { type: "status"; status: AgentStatus }
  | { type: "usage"; usage: UsageInfo }
  | { type: "reset" };

export type ClientEvent =
  | { type: "chat.send"; text: string }
  | { type: "approval"; id: string; decision: "allow" | "deny" }
  | { type: "agent.interrupt" }
  | { type: "agent.reset" };

/** Limits shared by both sides so validation matches the UI. */
export const LIMITS = {
  chatMessageChars: 20_000,
  docBytes: 512 * 1024,
  detailChars: 4_000,
} as const;
