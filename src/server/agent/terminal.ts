import { LIMITS } from "../../shared/protocol.js";

/** OpenSSH short flags that take a separate argument token (e.g. `-p 2222`, `-o BatchMode=yes`). */
const SSH_VALUE_FLAGS = new Set(["B", "b", "c", "D", "E", "e", "F", "I", "i", "J", "L", "l", "m", "O", "o", "p", "Q", "R", "S", "W", "w"]);

/** Shell tokens at top level (outside quotes). */
interface Token {
  raw: string;
  value: string;
  operator: boolean;
}

/**
 * Splits a shell command into tokens while keeping track of top-level operators (`&&`, `||`, `;`, `|`, `&`, newlines).
 * Best-effort POSIX lexer for routing commands to the right SSH connection tab.
 */
function tokenizeShell(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    // Skip spaces and tabs (not newlines, which act as command separators).
    while (i < n && (input[i] === " " || input[i] === "\t" || input[i] === "\r")) i++;
    if (i >= n) break;

    const ch = input[i];
    if (ch === "\n" || ch === ";") {
      tokens.push({ raw: ch, value: ch, operator: true });
      i++;
      continue;
    }
    if ((ch === "&" || ch === "|") && input[i + 1] === ch) {
      const op = ch + ch;
      tokens.push({ raw: op, value: op, operator: true });
      i += 2;
      continue;
    }
    if (ch === "|" || ch === "&") {
      tokens.push({ raw: ch, value: ch, operator: true });
      i++;
      continue;
    }

    const start = i;
    let value = "";
    while (i < n) {
      const c = input[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "|" || c === "&") break;
      if (c === "'") {
        i++;
        while (i < n && input[i] !== "'") {
          value += input[i++];
        }
        if (i < n && input[i] === "'") i++;
      } else if (c === '"') {
        i++;
        while (i < n && input[i] !== '"') {
          if (input[i] === "\\" && i + 1 < n && /["\\$`\n]/.test(input[i + 1])) {
            value += input[i + 1];
            i += 2;
          } else {
            value += input[i++];
          }
        }
        if (i < n && input[i] === '"') i++;
      } else if (c === "\\" && i + 1 < n) {
        if (input[i + 1] === "\n") {
          i += 2;
        } else {
          value += input[i + 1];
          i += 2;
        }
      } else {
        value += c;
        i++;
      }
    }
    tokens.push({ raw: input.slice(start, i), value, operator: false });
  }
  return tokens;
}

/** Splits tokens into simple commands separated by top-level shell operators. */
function splitSegments(tokens: Token[]): Token[][] {
  const segments: Token[][] = [];
  let current: Token[] = [];
  for (const t of tokens) {
    if (t.operator) {
      if (current.length) segments.push(current);
      current = [];
    } else {
      current.push(t);
    }
  }
  if (current.length) segments.push(current);
  return segments;
}

/** Drops leading env assignments (`FOO=bar`), `env`, and `sudo [flags]` to find the real executable. */
function stripWrappers(seg: Token[]): Token[] {
  let idx = 0;
  while (idx < seg.length) {
    const v = seg[idx].value;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(v)) {
      idx++;
      continue;
    }
    if (v === "env") {
      idx++;
      continue;
    }
    if (v === "sudo") {
      idx++;
      while (idx < seg.length && seg[idx].value.startsWith("-")) {
        const flag = seg[idx].value;
        idx++;
        if ((flag === "-u" || flag === "-g" || flag === "-C" || flag === "-p") && idx < seg.length) idx++;
      }
      continue;
    }
    break;
  }
  return seg.slice(idx);
}

function normalizeHostTarget(rawTarget: string, knownSet: ReadonlySet<string>): string | null {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\s/\\]/.test(trimmed)) return null;
  const hostPart = trimmed.includes("@") ? trimmed.slice(trimmed.lastIndexOf("@") + 1) : trimmed;
  if (!hostPart) return null;
  if (knownSet.has(hostPart)) return hostPart;
  return trimmed.slice(0, LIMITS.connectionChars);
}

interface SshParse {
  connection: string;
  remoteCommand?: string;
}

function parseSshSegment(seg: Token[], knownSet: ReadonlySet<string>): SshParse | null {
  const words = stripWrappers(seg);
  if (words.length < 2) return null;
  const exe = words[0].value;
  if (exe !== "ssh" && !exe.endsWith("/ssh")) return null;

  let i = 1;
  while (i < words.length) {
    const w = words[i].value;
    if (w === "--") {
      i++;
      break;
    }
    if (!w.startsWith("-") || w === "-") break;
    // Short flags: walk characters; if one takes a value and nothing follows it in this token, consume next token.
    const flags = w.slice(1);
    let tookInlineValue = false;
    for (let j = 0; j < flags.length; j++) {
      if (SSH_VALUE_FLAGS.has(flags[j])) {
        if (j === flags.length - 1) i++;
        tookInlineValue = true;
        break;
      }
    }
    void tookInlineValue;
    i++;
  }

  if (i >= words.length) return null;
  const connection = normalizeHostTarget(words[i].value, knownSet);
  if (!connection) return null;

  const rest = words.slice(i + 1).filter((t) => !t.raw.startsWith("<<"));
  const remoteCommand =
    rest.length === 0
      ? undefined
      : rest.length === 1
        ? rest[0].value.trim() || undefined
        : rest.map((t) => t.raw).join(" ").trim() || undefined;
  return { connection, remoteCommand };
}

function parseCopySegment(seg: Token[], knownSet: ReadonlySet<string>): string | null {
  const words = stripWrappers(seg);
  if (words.length < 2) return null;
  const exe = words[0].value;
  const isCopy = exe === "scp" || exe === "rsync" || exe.endsWith("/scp") || exe.endsWith("/rsync");
  if (!isCopy) return null;

  for (const w of words.slice(1)) {
    const v = w.value;
    if (v.startsWith("-")) continue;
    const colon = v.indexOf(":");
    if (colon <= 0) continue;
    // Avoid matching URLs like https://... or Windows drive letters C:\...
    if (v.slice(colon, colon + 3) === "://" || (colon === 1 && /^[A-Za-z]$/.test(v[0]))) continue;
    const candidate = v.slice(0, colon);
    const host = normalizeHostTarget(candidate, knownSet);
    if (host) return host;
  }
  return null;
}

export interface ParsedTerminalCommand {
  connection: string;
  remoteCommand?: string;
}

/**
 * Classifies a Bash command into its target connection tab:
 * - Single `ssh <host> '<cmd>'` -> `{ connection: host, remoteCommand: cmd }`
 * - Compound command or `scp`/`rsync` touching one SSH host -> `{ connection: host }`
 * - Everything else (pure local commands or multi-host pipelines) -> `{ connection: "local" }`
 */
export function parseTerminalCommand(command: string, knownHosts: readonly string[] = []): ParsedTerminalCommand {
  const trimmed = command.trim();
  if (!trimmed) return { connection: "local" };

  const knownSet = new Set(knownHosts);
  const tokens = tokenizeShell(trimmed);
  const segments = splitSegments(tokens);

  if (segments.length === 1) {
    const ssh = parseSshSegment(segments[0], knownSet);
    if (ssh) return ssh;
    const copyHost = parseCopySegment(segments[0], knownSet);
    if (copyHost) return { connection: copyHost };
    return { connection: "local" };
  }

  const hosts = new Set<string>();
  for (const seg of segments) {
    const ssh = parseSshSegment(seg, knownSet);
    if (ssh) {
      hosts.add(ssh.connection);
      continue;
    }
    const copyHost = parseCopySegment(seg, knownSet);
    if (copyHost) hosts.add(copyHost);
  }
  if (hosts.size === 1) {
    const [only] = hosts;
    return { connection: only };
  }
  return { connection: "local" };
}

export function capTerminalText(text: string, maxChars: number = LIMITS.terminalOutputChars): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `[... ${omitted} earlier characters truncated ...]\n${text.slice(-maxChars)}`;
}

export interface ExtractedBashOutput {
  stdout: string;
  stderr: string;
  exitCode?: number;
  interrupted?: boolean;
}

/** Extracts stdout, stderr, exit code, and interrupt flag from Claude Agent SDK Bash tool responses. */
export function extractBashOutput(toolResponse: unknown, maxChars: number = LIMITS.terminalOutputChars): ExtractedBashOutput {
  if (typeof toolResponse === "string") {
    return { stdout: capTerminalText(toolResponse, maxChars), stderr: "" };
  }
  if (toolResponse && typeof toolResponse === "object") {
    const r = toolResponse as Record<string, unknown>;
    if (typeof r.stdout === "string" || typeof r.stderr === "string") {
      const stdout = typeof r.stdout === "string" ? capTerminalText(r.stdout, maxChars) : "";
      const stderr = typeof r.stderr === "string" ? capTerminalText(r.stderr, maxChars) : "";
      const rawCode = r.exitCode ?? r.exit_code ?? r.code;
      const exitCode = typeof rawCode === "number" && Number.isInteger(rawCode) ? rawCode : undefined;
      const interrupted = typeof r.interrupted === "boolean" ? r.interrupted : undefined;
      return { stdout, stderr, ...(exitCode !== undefined ? { exitCode } : {}), ...(interrupted ? { interrupted } : {}) };
    }
    if (Array.isArray(r.content)) {
      const text = r.content
        .flatMap((block) =>
          block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string"
            ? [(block as { text: string }).text]
            : [],
        )
        .join("\n");
      return { stdout: capTerminalText(text, maxChars), stderr: "" };
    }
    const serialized = JSON.stringify(toolResponse, null, 2);
    if (serialized && serialized !== "{}") {
      return { stdout: capTerminalText(serialized, maxChars), stderr: "" };
    }
  }
  return { stdout: "", stderr: "" };
}
