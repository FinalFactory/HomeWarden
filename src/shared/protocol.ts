/**
 * Wire protocol shared by the server and the dashboard.
 * Every message over the WebSocket is one of these shapes, JSON-encoded.
 */

export type AgentStatus = "idle" | "thinking" | "working" | "waiting-approval" | "waiting-answer" | "error";

export type ChatRole = "user" | "assistant" | "tool" | "system" | "question" | "secret";

/** One multiple-choice question the agent asks the owner (its AskUserQuestion tool). */
export interface AgentQuestion {
  question: string;
  /** Short chip label. */
  header: string;
  options: { label: string; description: string }[];
  multiSelect: boolean;
}

/**
 * open: waiting for the owner. answered: picked in the card. replied: the owner wrote a chat
 * message instead, which is the answer. skipped / expired / cancelled: the agent got no answer.
 */
export type QuestionState = "open" | "answered" | "replied" | "skipped" | "expired" | "cancelled";

export interface QuestionCard {
  questions: AgentQuestion[];
  state: QuestionState;
  /** Question text -> answer; multi-select answers are comma-separated. */
  answers?: Record<string, string>;
  /** Deadline (epoch ms) while open. */
  expiresAt?: number;
}

export interface ChatItem {
  id: string;
  role: ChatRole;
  text: string;
  time: number;
  /** True while assistant text is still streaming in. */
  streaming?: boolean;
  /** Set for role "tool": which tool ran, a one-line summary and the full input (capped). */
  tool?: { name: string; summary: string; toolUseId: string; detail?: string };
  /** Set for role "question". */
  ask?: QuestionCard;
  /** Set for role "secret". Never carries the value. */
  secret?: SecretCard;
}

/**
 * requested: the agent asked, waiting for the owner. held: HomeWarden holds the value in memory.
 * skipped / cancelled: no value was given. expired / forgotten / replaced: the value is gone
 * (time limit, restart, the owner's Forget, or a newer secret with the same name).
 */
export type SecretState = "requested" | "held" | "skipped" | "cancelled" | "expired" | "forgotten" | "replaced";

export interface SecretCard {
  /** Identifier the agent uses in place_secret and in {{secret:NAME}} placeholders. */
  name: string;
  /** Who started it: the agent (request_secret) or the owner (key button). */
  from: "agent" | "owner";
  /** The agent's explanation of a request. Written by the agent, shown as such. */
  reason?: string;
  state: SecretState;
  /** Request deadline while requested; when the value is forgotten while held (epoch ms). */
  expiresAt?: number;
  /** Where it was written: "/path" or "host:/path". */
  placements: { target: string; time: number }[];
  /** How often its value was hidden from a tool result before the agent saw it. */
  redactions?: number;
}

/** A file holding a placed secret; the agent may not read or change it until the owner unseals it. */
export interface SealedFile {
  /** "/path" or "host:/path". */
  target: string;
  host: string | null;
  path: string;
  secret: string;
  time: number;
}

/** Secret names: also the placeholder in files, {{secret:NAME}}. */
export const SECRET_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/;

/** tool: the agent's tool call. filesystem: the workspace watcher. owner: an edit in the dashboard. */
export type DocSource = "tool" | "filesystem" | "owner";

export interface DocChange {
  id: string;
  path: string;
  /** Content before the change; null when the file did not exist or was unknown. */
  before: string | null;
  /** Content after the change; null when the file was deleted. */
  after: string | null;
  source: DocSource;
  tool?: string;
  /** Chat whose tool made the change; unset for changes seen by the workspace watcher. */
  conversationId?: string;
  time: number;
}

export type CheckStage = "policy" | "checker" | "human";
export type CheckStatus = "reviewing" | "waiting" | "allowed" | "denied";
export type Risk = "low" | "medium" | "high";

export interface CheckEntry {
  id: string;
  /** Chat whose agent proposed the action. */
  conversationId?: string;
  toolUseId: string;
  tool: string;
  summary: string;
  /** Pretty-printed tool input, truncated for display. */
  detail: string;
  stage: CheckStage;
  status: CheckStatus;
  risk?: Risk;
  /** Short headline of what the action does, shown above `reason` on the card. */
  title?: string;
  reason: string;
  time: number;
  decidedAt?: number;
  /** Deadline for a human decision (epoch ms) while status is "waiting". */
  expiresAt?: number;
  /** True when the owner may press-and-hold to override this blocked call once (current run only). */
  overridable?: boolean;
  /** True after the owner granted a one-time override for this denied call. */
  overridden?: boolean;
}

export type TerminalStatus = "running" | "done" | "error" | "interrupted";

export interface TerminalEntry {
  id: string;
  /** Chat whose agent ran the command. */
  conversationId: string;
  toolUseId: string;
  /** Connection tab: SSH host alias (e.g. "pve1"), "user@host", or "local". */
  connection: string;
  /** Exact Bash command input proposed by the agent. */
  command: string;
  /** Unwrapped remote command when the call was a single `ssh <host> '<cmd>'`. */
  remoteCommand?: string;
  /** Captured stdout (redacted of held secrets, capped). */
  stdout: string;
  /** Captured stderr (redacted of held secrets, capped). */
  stderr: string;
  status: TerminalStatus;
  exitCode?: number;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
}

export interface UsageInfo {
  costUsd: number;
  turns: number;
}

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/** How much the checker may auto-approve without asking the owner. */
export const AUTO_APPROVE_LEVELS = ["none", "low", "mid", "high"] as const;
export type AutoApproveLevel = (typeof AUTO_APPROVE_LEVELS)[number];

export interface AgentChoice {
  model: string;
  effort: Effort;
}

/** Model, effort, and checker auto-approve level; editable in the dashboard. */
export interface AgentSettings {
  worker: AgentChoice;
  checker: AgentChoice;
  autoApprove: AutoApproveLevel;
}

/** One chat: its own agent session, history, status and cost. */
export interface ConversationInfo {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  status: AgentStatus;
  usage: UsageInfo;
}

/**
 * Initial state for a dashboard. Chat histories are not included; the client asks for
 * the one it shows (conversation.open) and receives live events for all chats.
 */
export interface Snapshot {
  conversations: ConversationInfo[];
  docs: DocChange[];
  checks: CheckEntry[];
  terminals: TerminalEntry[];
  settings: AgentSettings;
}

/** What kind of machine a host is; decides the setup steps and what the agent is told. */
export const HOST_KINDS = ["linux", "proxmox", "lxc", "unraid", "haos", "other"] as const;
export type HostKind = (typeof HOST_KINDS)[number];

/** A machine the agent may reach over SSH. The host key is pinned once the owner confirms it. */
export interface HostInfo {
  id: string;
  kind: HostKind;
  /** SSH alias the agent uses: `ssh <name> ...`. */
  name: string;
  address: string;
  port: number;
  user: string;
  /** For a non-root user: whether the setup command grants passwordless sudo. */
  sudo: boolean;
  /** Proxmox container ID; set (and required) for kind "lxc". */
  ctid: number | null;
  description: string;
  /** SHA256 fingerprint of the pinned host key; null until verified. */
  fingerprint: string | null;
  verifiedAt: number | null;
  createdAt: number;
}

/**
 * Markdown notes about one host, kept by the agent and the owner: what runs there, paths, how
 * to update it. Hints, not facts: the agent checks them before relying on them.
 */
export interface HostNote {
  hostId: string;
  /** Empty once cleared; the record stays so the revision keeps counting. */
  content: string;
  /** Bumped on every save. A save names the revision it started from, so no edit is lost. */
  revision: number;
  updatedAt: number;
  updatedBy: "agent" | "owner";
  /** Chat whose agent wrote it last. */
  conversationId?: string;
}

export interface SetupBlock {
  /** Where to paste or run it, e.g. "On the Proxmox host"; omitted for a single block. */
  label?: string;
  code: string;
}

export interface SetupStep {
  title: string;
  body: string;
  /** Alternatives: the owner uses one of them. */
  blocks: SetupBlock[];
}

export interface UpdateCommit {
  sha: string;
  shortSha: string;
  date: string;
  author: string;
  subject: string;
  body: string;
}

export interface UpdateFileStat {
  path: string;
  insertions: number;
  deletions: number;
}

export type UpdateFindingSeverity = "info" | "warn" | "high";

export interface UpdateFinding {
  severity: UpdateFindingSeverity;
  file: string;
  title: string;
  detail: string;
}

export type UpdateReviewVerdict = "clean" | "caution" | "suspicious";

export interface UpdateReview {
  /** Exact commit SHA this review inspected; install is pinned to this SHA. */
  targetSha: string;
  verdict: UpdateReviewVerdict;
  summary: string;
  /** User-facing changelog bullets derived from the inspected diff. */
  highlights: string[];
  findings: UpdateFinding[];
  /** True when the diff exceeded the review size cap (fail-closed: never "clean"). */
  truncated: boolean;
  reviewedAt: number;
  model: string;
}

export type UpdateApplyPhase = "idle" | "queued" | "fetching" | "installing" | "building" | "restarting" | "done" | "failed";

export interface UpdateApplyState {
  phase: UpdateApplyPhase;
  targetSha: string | null;
  previousSha: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  message: string;
  log: string;
}

export interface UpdateInfo {
  supported: boolean;
  unsupportedReason?: string;
  version: string;
  branch: string;
  remoteUrl: string;
  currentSha: string;
  currentShortSha: string;
  latestSha: string | null;
  latestShortSha: string | null;
  behind: number;
  ahead: number;
  upToDate: boolean;
  commits: UpdateCommit[];
  files: UpdateFileStat[];
  checkedAt: number | null;
  /** True when the root systemd helper (homewarden-update.path) is installed. */
  helperInstalled: boolean;
  /** Copyable root update command pinned to latestSha when the helper is absent. */
  manualCommand: string | null;
  /** Latest AI security review when it matches both currentSha and latestSha. */
  review: UpdateReview | null;
  /** Live status written by the root update helper. */
  apply: UpdateApplyState;
}

/** Ready-made setup instructions for one host, built by the server per host kind. */
export interface HostSetup {
  steps: SetupStep[];
  /** Where the owner finds the host key fingerprint to compare before trusting. */
  fingerprintHint: string;
  fingerprintCommand: string | null;
}

/** Shared input rules so the form and the server agree. Names end up in an ssh_config file. */
export const HOST_PATTERNS = {
  name: /^[a-z0-9][a-z0-9-]{0,31}$/,
  address: /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/,
  user: /^[a-z_][a-z0-9_-]{0,31}$/,
} as const;

export type ServerEvent =
  | { type: "snapshot"; state: Snapshot }
  | { type: "conversation.upsert"; conversation: ConversationInfo }
  | { type: "conversation.remove"; id: string }
  | { type: "conversation.history"; id: string; chat: ChatItem[] }
  | { type: "chat.append"; conversationId: string; item: ChatItem }
  | { type: "chat.delta"; conversationId: string; id: string; text: string }
  | { type: "chat.update"; conversationId: string; item: ChatItem }
  | { type: "doc.change"; change: DocChange }
  | { type: "doc.remove"; paths: string[] }
  | { type: "docs.clear" }
  | { type: "check.upsert"; entry: CheckEntry }
  | { type: "terminal.upsert"; entry: TerminalEntry }
  | { type: "terminal.remove"; connection: string }
  | { type: "terminals.clear" }
  | { type: "settings"; settings: AgentSettings };

/** Conversation ids are UUIDs chosen by the client, so a new chat exists from its first message. */
export type ClientEvent =
  | { type: "chat.send"; conversationId: string; text: string }
  | { type: "conversation.open"; id: string }
  | { type: "conversation.rename"; id: string; title: string }
  | { type: "conversation.delete"; id: string }
  | { type: "approval"; id: string; decision: "allow" | "deny" }
  /** Grant a one-time override for a previously blocked (denied) check entry and ask the agent to retry it. */
  | { type: "approval.override"; id: string }
  /** Answers to a question card (chat item id); null skips the questions. */
  | { type: "question.answer"; conversationId: string; id: string; answers: Record<string, string> | null }
  | { type: "agent.interrupt"; conversationId: string }
  /** A secret for the agent to place but never read. `requestId` answers the agent's request card. */
  | { type: "secret.provide"; conversationId: string; name: string; value: string; requestId?: string }
  /** Skip a request card, or forget a held secret now. */
  | { type: "secret.skip" | "secret.forget"; conversationId: string; id: string }
  | { type: "doc.close"; path: string }
  | { type: "docs.clear" }
  | { type: "terminal.close"; connection: string }
  | { type: "terminals.clear" };

/** Limits shared by both sides so validation matches the UI. */
export const LIMITS = {
  chatMessageChars: 20_000,
  docBytes: 512 * 1024,
  detailChars: 4_000,
  /** Tool input kept in the chat history; smaller than checker details since every call is stored. */
  toolDetailChars: 2_000,
  titleChars: 80,
  answerChars: 2_000,
  /** Secrets: long enough that hiding them in tool output can't hit ordinary words. */
  secretMinChars: 8,
  secretMaxChars: 16_384,
  secretReasonChars: 300,
  /** One host note; the agent reads it whole, so keep it to a page or two. */
  hostNoteChars: 8_000,
  maxChat: 500,
  maxChecks: 300,
  maxDocs: 100,
  maxTerminals: 200,
  terminalOutputChars: 64 * 1024,
  connectionChars: 128,
  maxConversations: 100,
  pathChars: 1_024,
} as const;
