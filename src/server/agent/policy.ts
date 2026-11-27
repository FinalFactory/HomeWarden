import path from "node:path";

/**
 * Deterministic rules that run before any model sees an action.
 *
 * - "deny":   never allowed, no model or human can override it here.
 * - "ask":    always needs a human, whatever the checker thinks.
 * - "review": goes to the checker agent.
 * - "allow":  read-only lookups that skip review.
 *
 * Bash matching is regex based and therefore best-effort. It catches the obvious
 * cases; the checker and the human approval step are the next layers.
 */
export type PolicyVerdict = "deny" | "ask" | "review" | "allow";

export interface PolicyDecision {
  verdict: PolicyVerdict;
  reason: string;
}

export interface PolicyContext {
  /** Directories the agent must never read or write (data dir, app dir, Claude config). */
  protectedDirs: string[];
}

/** Tools that only read and never change state. */
const READ_ONLY_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead", "TodoWrite", "WebSearch", "ToolSearch"]);

/** Tools whose input carries a file path that they write. */
const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

const SECRET_PATH_PATTERNS: RegExp[] = [
  /(^|[\/\s"'=])\.env(?!\.(example|sample|template|dist)\b)(\.[\w.-]+)?($|[\s"';|&)])/i,
  /(^|[\/\s"'=])secrets?\.ya?ml\b/i,
  /(^|[\/\s"'=])id_(rsa|dsa|ecdsa|ed25519)(?!\.pub)\b/i,
  /\.(pem|key|p12|pfx|kdbx)($|[\s"';|&)])/i,
  /\/etc\/(g?shadow|sudoers)(\b|$)/i,
  /(^|[\/\s"'=])\.(netrc|git-credentials|pgpass)\b/i,
  /\.aws\/credentials\b/i,
  /(^|[\/\s"'=])credentials\.json\b/i,
  /\/proc\/[^\s\/]+\/environ\b/i,
];

const BASH_DENY: Array<[RegExp, string]> = [
  [/\brm\s+(-[a-z]*r[a-z]*f?|-[a-z]*f[a-z]*r|--recursive)[^|;&]*\s(\/|\/\*|~|\$HOME)(\s|$)/i, "Recursive delete of / or the home directory."],
  [/\bmkfs(\.\w+)?\b/i, "Creating a filesystem destroys data."],
  [/\bdd\b[^|;&]*\bof=\/dev\/(sd|nvme|vd|hd|mmcblk|disk)/i, "Writing raw data to a disk device."],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}/, "Fork bomb."],
  [/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/i, "Piping a download straight into a shell."],
  [/\bchmod\s+(-R\s+)?[0-7]*777\s+\/(\s|$)/i, "World-writable root filesystem."],
  [/\b(printenv|env)\s*($|[|;&>])/i, "Dumping the environment can leak credentials."],
  [/\bset\s*($|[|;&>])/i, "Dumping shell variables can leak credentials."],
  [/\$\{?(ANTHROPIC_|CLAUDE_CODE_OAUTH)/i, "Reading Anthropic credentials."],
  [/\bexport\s+-p\b/i, "Dumping exported variables can leak credentials."],
];

const BASH_ASK: Array<[RegExp, string]> = [
  [/\brm\s+(-[a-z]*r|--recursive)/i, "Recursive delete."],
  [/\b(reboot|shutdown|poweroff|halt)\b/i, "Restarts or stops a machine."],
  [/\b(iptables|ip6tables|nft|ufw|firewall-cmd)\b/i, "Changes the firewall."],
  [/\b(pct|qm)\s+(destroy|stop|shutdown|rollback|restore)\b/i, "Destroys, stops or rolls back a Proxmox guest."],
  [/\b(zfs|zpool)\s+(destroy|rollback|export|labelclear)\b/i, "Destructive ZFS operation."],
  [/\b(parted|fdisk|sfdisk|wipefs|sgdisk)\b/i, "Changes disk partitions."],
  [/\bsystemctl\s+(stop|disable|mask|isolate)\b/i, "Stops or disables a system service."],
  [/\bgit\s+push\b[^|;&]*(--force|-f\b|--force-with-lease)/i, "Force-push rewrites history."],
  [/\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f)/i, "Discards uncommitted work."],
  [/\b(apt|apt-get|dnf|yum|apk)\s+(remove|purge|autoremove|del)\b/i, "Removes packages."],
  [/\bdocker\s+(rm|rmi|volume\s+rm|system\s+prune|compose\s+down\s+-v)/i, "Removes containers, images or volumes."],
  [/\b(userdel|usermod|passwd|chpasswd|visudo)\b/i, "Changes users or sudo rights."],
  [/\bcrontab\s+-r\b/i, "Deletes the crontab."],
  [/\bauthorized_keys\b/i, "Touches SSH authorized keys."],
  [/\bchown\s+-R\b|\bchmod\s+-R\b/i, "Recursive permission change."],
];

export function isSecretPath(p: string): boolean {
  return SECRET_PATH_PATTERNS.some((re) => re.test(p));
}

function normalizeDir(d: string): string {
  return path.posix.normalize(d.replace(/\\/g, "/")).replace(/\/+$/, "");
}

function touchesProtectedDir(text: string, ctx: PolicyContext): string | null {
  const normalized = text.replace(/\\/g, "/");
  for (const dir of ctx.protectedDirs) {
    const d = normalizeDir(dir);
    if (d && normalized.includes(d)) return dir;
  }
  return null;
}

function pathIsInside(file: string, dir: string): boolean {
  const f = path.posix.resolve("/", file.replace(/\\/g, "/"));
  const d = path.posix.resolve("/", normalizeDir(dir));
  return f === d || f.startsWith(`${d}/`);
}

function stringField(input: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = input[k];
    if (typeof v === "string") return v;
  }
  return "";
}

export function evaluatePolicy(toolName: string, input: Record<string, unknown>, ctx: PolicyContext): PolicyDecision {
  // Paths in any field: protected directories are off limits for every tool.
  const allText = JSON.stringify(input);
  const filePath = stringField(input, "file_path", "notebook_path", "path");

  if (filePath && ctx.protectedDirs.some((d) => pathIsInside(filePath, d))) {
    return { verdict: "deny", reason: "Path is inside HomeWarden's own data or install directory." };
  }
  const protectedHit = touchesProtectedDir(allText, ctx);
  if (protectedHit) {
    return { verdict: "deny", reason: `References HomeWarden's protected directory ${protectedHit}.` };
  }

  if (filePath && isSecretPath(filePath)) {
    return { verdict: "deny", reason: "Secret files (keys, .env, secrets.yaml, credentials) are off limits." };
  }

  if (toolName === "Bash") {
    const command = stringField(input, "command");
    if (isSecretPath(command)) {
      return { verdict: "deny", reason: "Command touches a secret file (keys, .env, secrets.yaml, credentials)." };
    }
    for (const [re, reason] of BASH_DENY) if (re.test(command)) return { verdict: "deny", reason };
    for (const [re, reason] of BASH_ASK) if (re.test(command)) return { verdict: "ask", reason };
    return { verdict: "review", reason: "Shell command." };
  }

  if (READ_ONLY_TOOLS.has(toolName)) {
    const pattern = stringField(input, "pattern", "glob");
    if (pattern && isSecretPath(pattern)) {
      return { verdict: "deny", reason: "Searching for secret files is off limits." };
    }
    return { verdict: "allow", reason: "Read-only lookup." };
  }

  if (FILE_WRITE_TOOLS.has(toolName)) {
    if (/(^|\/)\.claude(\/|$)|(^|\/)CLAUDE\.md$/i.test(filePath.replace(/\\/g, "/"))) {
      return { verdict: "ask", reason: "Changes agent configuration files." };
    }
    return { verdict: "review", reason: "Writes a file." };
  }

  return { verdict: "review", reason: toolName.startsWith("mcp__") ? "MCP tool call." : "Tool call." };
}

/** A one-line human summary of a tool call, for chat and the checker panel. */
export function summarizeTool(toolName: string, input: Record<string, unknown>): string {
  const s = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  let text: string;
  switch (toolName) {
    case "Bash":
      text = s("command");
      break;
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
      text = s("file_path");
      break;
    case "NotebookEdit":
      text = s("notebook_path");
      break;
    case "Glob":
    case "Grep":
      text = `${s("pattern")}${s("path") ? ` in ${s("path")}` : ""}`;
      break;
    case "WebFetch":
      text = s("url");
      break;
    case "WebSearch":
      text = s("query");
      break;
    default:
      text = JSON.stringify(input);
  }
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 160 ? `${oneLine.slice(0, 157)}...` : oneLine;
}
