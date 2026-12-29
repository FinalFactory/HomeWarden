import path from "node:path";
import { LIMITS } from "../../shared/protocol.js";
import { PLACE_SECRET_TOOL, READ_HOST_NOTE_TOOL, REQUEST_SECRET_TOOL, WRITE_HOST_NOTE_TOOL } from "./toolNames.js";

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
  /** For "deny": false when a core security invariant (Anthropic credentials, sealed files) cannot be overridden. Defaults to true. */
  overridable?: boolean;
  /** For "ask": true when secret protection must always ask the owner even at Auto-approve High. */
  secretGuard?: boolean;
}

export interface PolicyContext {
  /** Directories the agent must never read or write (data dir, app dir, Claude config, env dir). */
  protectedDirs: string[];
  /** Subset of protectedDirs holding credentials/auth that cannot be overridden even once (e.g. /etc/homewarden, claudeConfigDir). */
  hardProtectedDirs?: string[];
  /** The service user's home; dotfiles there run code outside any review. */
  homeDir?: string;
  /** Files holding a secret the agent placed (local or on a host); it may not read or change them. */
  sealedPaths?: readonly string[];
  /** The agent's working directory: where relative paths and searches without a path point. */
  workDir?: string;
}

/** The longest place_secret content the approval card shows in full; longer bodies are refused. */
export const MAX_PLACE_CONTENT = 3_000;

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
  // Named env files such as homewarden.env or prod.env. Needs a slash before the name, so
  // "process.env" in code or a search pattern is not a path.
  /\/[\w.*-]+\.env($|[\s"';|&)])/i,
  // Any process environment, however it is reached: /proc/self/task/1/environ, **/environ.
  /\/environ(?![\w.-])/i,
];

/** Writes here run code later without passing the gate again (shell startup, hooks, services). */
const PERSISTENCE_PATHS: RegExp[] = [
  /(^|\/)\.ssh\//,
  /(^|\/)\.git\/(hooks\/|config$)/,
  /(^|\/)\.(bashrc|bash_profile|bash_login|bash_logout|profile|zshrc|zprofile|zshenv)$/,
  /^\/etc\/(ssh|sudoers\.d|profile\.d|cron\.[\w]+|systemd|init\.d)\//,
  /^\/etc\/(sudoers|profile|bash\.bashrc|environment|crontab|rc\.local)$/,
  /^\/var\/spool\/cron\//,
];

/** Credential names: searching for them is never routine. */
const CREDENTIAL_NAMES = /ANTHROPIC_|CLAUDE_CODE_OAUTH/i;

const BASH_DENY: Array<[RegExp, string, boolean?]> = [
  [/\brm\s+(-[a-z]*r[a-z]*f?|-[a-z]*f[a-z]*r|--recursive)[^|;&]*\s(\/|\/\*|~|\$HOME)(\s|$)/i, "Recursive delete of / or the home directory."],
  [/\bmkfs(\.\w+)?\b/i, "Creating a filesystem destroys data."],
  [/\bdd\b[^|;&]*\bof=\/dev\/(sd|nvme|vd|hd|mmcblk|disk)/i, "Writing raw data to a disk device."],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}/, "Fork bomb."],
  [/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/i, "Piping a download straight into a shell."],
  [/\bchmod\s+(-R\s+)?[0-7]*777\s+\/(\s|$)/i, "World-writable root filesystem."],
  [/\b(printenv|env)\s*($|[|;&>])/i, "Dumping the environment can leak credentials."],
  [/\bset\s*($|[|;&>])/i, "Dumping shell variables can leak credentials."],
  [/\$\{?(ANTHROPIC_|CLAUDE_CODE_OAUTH)/i, "Reading Anthropic credentials.", false],
  [/\bexport\s+-p\b/i, "Dumping exported variables can leak credentials."],
  [/\bhomewarden-update\b/i, "Triggering HomeWarden self-updates is reserved for the owner in Settings."],
];

const BASH_ASK: Array<[RegExp, string]> = [
  [/\brm\s+(-[a-z]*r|--recursive)/i, "Recursive delete."],
  [/\b(reboot|shutdown|poweroff|halt)\b/i, "Restarts or stops a machine."],
  [/\b(iptables|ip6tables|nft|ufw|firewall-cmd)\b/i, "Touches the firewall."],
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
  [/\.git\/hooks\b|\bcore\.hooksPath\b/i, "Installs git hooks, which run code outside a review."],
  [/>>?\s*\S*\.(bashrc|bash_profile|profile|zshrc|zprofile)\b/i, "Changes a shell startup file."],
  [/StrictHostKeyChecking\s*=?\s*["']?(no|off|accept-new)\b|UserKnownHostsFile\s*=?\s*["']?\/dev\/null/i, "Turns off SSH host key checking."],
  [/\bchown\s+-R\b|\bchmod\s+-R\b/i, "Recursive permission change."],
];

export function isSecretPath(p: string): boolean {
  return SECRET_PATH_PATTERNS.some((re) => re.test(p));
}

function normalizeDir(d: string): string {
  return path.posix.normalize(d.replace(/\\/g, "/")).replace(/\/+$/, "");
}

function touchesDir(text: string, dirs: readonly string[]): string | null {
  const normalized = text.replace(/\\/g, "/");
  for (const dir of dirs) {
    const d = normalizeDir(dir);
    if (d && normalized.includes(d)) return dir;
  }
  return null;
}

/** Absolute, with `.`, `..`, doubled and trailing slashes resolved; `/` is the root for relative paths. */
function absolute(p: string): string {
  return path.posix.resolve("/", p.replace(/\\/g, "/"));
}

function pathIsInside(file: string, dir: string): boolean {
  const f = absolute(file);
  const d = absolute(normalizeDir(dir));
  return f === d || d === "/" || f.startsWith(`${d}/`);
}

function stringFields(input: Record<string, unknown>, ...keys: string[]): string[] {
  return keys.flatMap((k) => (typeof input[k] === "string" && input[k] ? [input[k] as string] : []));
}

/** Path fields of file and search tools. */
const PATH_FIELDS = ["file_path", "notebook_path", "path"];
/** Search patterns of Glob and Grep; a glob can name files on its own. */
const PATTERN_FIELDS = ["pattern", "glob"];

/** Folders above a file, deepest first, without the root and top-level folders such as /etc. */
function folderChain(file: string): string[] {
  const out: string[] = [];
  for (let d = path.posix.dirname(absolute(file)); d.split("/").length > 2; d = path.posix.dirname(d)) out.push(d);
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Characters that end a path in a command (and the backslash of JSON-escaped quotes). */
const PATH_END = `\\s"'\`;|&)\\\\`;

/**
 * The sealed file a call could reach through its folder: a search or listing over the folder,
 * a command naming the folder itself or a glob right inside it, or (in the working directory)
 * a command naming the file relative to it. Files next to it stay reachable.
 */
function sealedReachedBy(
  toolName: string,
  input: Record<string, unknown>,
  paths: string[],
  allText: string,
  sealed: string[],
  workDir: string | undefined,
): string | null {
  const cwd = workDir ? absolute(normalizeDir(workDir)) : null;
  const resolve = (p: string) => (cwd ? path.posix.resolve(cwd, p.replace(/\\/g, "/")) : absolute(p));
  const roots = paths.length ? paths.map(resolve) : READ_ONLY_TOOLS.has(toolName) && cwd ? [cwd] : [];
  const command = toolName === "Bash" && typeof input.command === "string" ? input.command : "";
  for (const file of sealed) {
    const abs = absolute(file);
    if (roots.some((r) => r !== abs && pathIsInside(abs, r))) return file;
    if (toolName !== "Bash") continue;
    for (const dir of folderChain(abs)) {
      const re = new RegExp(`${escapeRe(dir)}(?:/?(?=$|[${PATH_END}])|/[^${PATH_END}/]*[*?[{])`);
      if (re.test(allText)) return file;
    }
    if (cwd && pathIsInside(abs, cwd)) {
      const name = escapeRe(path.posix.basename(abs));
      if (new RegExp(`(^|[\\s/"'=<>])${name}($|[\\s"';|&)<>])`).test(command)) return file;
    }
  }
  return null;
}

export function evaluatePolicy(toolName: string, input: Record<string, unknown>, ctx: PolicyContext): PolicyDecision {
  // The secret tools never hand a value to the agent. Asking is harmless; every placement needs
  // the owner, and may go into secret files (that is where secrets belong) and sealed files.
  if (toolName === REQUEST_SECRET_TOOL) return { verdict: "allow", reason: "Asks the owner for a secret; the agent never sees the value." };
  if (toolName === PLACE_SECRET_TOOL) {
    const target = typeof input.path === "string" ? input.path : "";
    // Also on hosts: a host entry can point back at this machine.
    if (ctx.protectedDirs.some((d) => pathIsInside(target, d))) {
      return { verdict: "deny", reason: "Path is inside HomeWarden's own data, install or config directory.", overridable: false };
    }
    // The owner has to see everything that is written next to the secret.
    if (typeof input.content === "string" && input.content.length > MAX_PLACE_CONTENT) {
      return {
        verdict: "deny",
        reason: `content is longer than ${MAX_PLACE_CONTENT} characters, more than the approval card shows. Write the file with the placeholder in it first, then call place_secret without content.`,
        overridable: false,
      };
    }
    return { verdict: "ask", reason: "Writes a secret into a file.", secretGuard: true };
  }
  // Host notes are HomeWarden's own records: no file, no host and no command is touched. Writes
  // are audited, shown in Live documents and visible to the owner, who can edit them back.
  if (toolName === READ_HOST_NOTE_TOOL) return { verdict: "allow", reason: "Reads a host note." };
  if (toolName === WRITE_HOST_NOTE_TOOL) return { verdict: "allow", reason: "Updates a host note; changes nothing on any machine." };

  // Paths in any field: protected directories are off limits for every tool.
  const allText = JSON.stringify(input);
  const paths = stringFields(input, ...PATH_FIELDS);
  const patterns = stringFields(input, ...PATTERN_FIELDS);
  // Checked as written and normalized, so /proc/./self/environ reads like /proc/self/environ.
  const pathForms = paths.flatMap((p) => [p, absolute(p)]);
  const hardDirs = ctx.hardProtectedDirs ?? [];

  if (paths.some((p) => ctx.protectedDirs.some((d) => pathIsInside(p, d)))) {
    const isHard = paths.some((p) => hardDirs.some((d) => pathIsInside(p, d)));
    return { verdict: "deny", reason: "Path is inside HomeWarden's own data, install or config directory.", overridable: !isHard };
  }
  const protectedHit = touchesDir(allText, ctx.protectedDirs) ?? touchesDir(pathForms.join("\n"), ctx.protectedDirs);
  if (protectedHit) {
    const isHard = Boolean(touchesDir(allText, hardDirs) ?? touchesDir(pathForms.join("\n"), hardDirs));
    return { verdict: "deny", reason: `References HomeWarden's protected directory ${protectedHit}.`, overridable: !isHard };
  }

  // A sealed path counts wherever it appears: in a path field (normalized) or in any text,
  // such as a command run on the host that holds it.
  const sealed = (ctx.sealedPaths ?? []).filter(Boolean);
  if (sealed.some((p) => paths.some((f) => absolute(f) === absolute(p)) || allText.includes(JSON.stringify(p).slice(1, -1)))) {
    return {
      verdict: "deny",
      reason: "That file holds a secret HomeWarden placed; the agent may not read or change it. The owner can unseal it in Settings → Secrets.",
      overridable: false,
    };
  }
  // A folder that holds a sealed file reaches it without naming it: grep -r, cd + cat, globs.
  const reached = sealedReachedBy(toolName, input, paths, allText, sealed, ctx.workDir);
  if (reached) {
    return { verdict: "ask", reason: `Reaches the folder of ${reached}, a file that holds a secret (sealed).`, secretGuard: true };
  }

  if (pathForms.some(isSecretPath)) {
    return { verdict: "deny", reason: "Secret files (keys, .env, secrets.yaml, credentials, process environments) are off limits." };
  }
  // A file glob is relative to the search root, so "*.env" names a file just like "/x/prod.env".
  // Grep's own pattern is a content regex and is not a file name.
  const fileGlobs = toolName === "Grep" ? stringFields(input, "glob") : patterns;
  if (patterns.some(isSecretPath) || fileGlobs.some((g) => isSecretPath(`/${g}`))) {
    return { verdict: "deny", reason: "Searching for secret files is off limits." };
  }

  if (toolName === "Bash") {
    const command = typeof input.command === "string" ? input.command : "";
    if (isSecretPath(command)) {
      return { verdict: "deny", reason: "Command touches a secret file (keys, .env, secrets.yaml, credentials)." };
    }
    for (const [re, reason, overridable] of BASH_DENY) {
      if (re.test(command)) return overridable === false ? { verdict: "deny", reason, overridable: false } : { verdict: "deny", reason };
    }
    for (const [re, reason] of BASH_ASK) if (re.test(command)) return { verdict: "ask", reason };
    return { verdict: "review", reason: "Shell command." };
  }

  if (READ_ONLY_TOOLS.has(toolName)) {
    // Lookups skip review unless they could reach what the rules above cannot see by name.
    const absPaths = paths.map(absolute);
    if (absPaths.some((p) => p === "/proc" || p.startsWith("/proc/"))) {
      return { verdict: "review", reason: "Reads process information." };
    }
    if (absPaths.some((p) => ctx.protectedDirs.some((d) => pathIsInside(d, p)))) {
      return { verdict: "review", reason: "Searches a tree that contains HomeWarden's own directories." };
    }
    if (patterns.some((p) => CREDENTIAL_NAMES.test(p))) {
      return { verdict: "review", reason: "Searches for Anthropic credentials by name." };
    }
    return { verdict: "allow", reason: "Read-only lookup." };
  }

  if (FILE_WRITE_TOOLS.has(toolName)) {
    const target = absolute(paths[0] ?? "");
    if (/(^|\/)\.claude(\/|$)|(^|\/)CLAUDE\.md$/i.test(target)) {
      return { verdict: "ask", reason: "Changes agent configuration files." };
    }
    const home = ctx.homeDir ? absolute(normalizeDir(ctx.homeDir)) : null;
    const inHomeDotDir = home !== null && target.startsWith(`${home}/.`);
    if (inHomeDotDir || PERSISTENCE_PATHS.some((re) => re.test(target))) {
      return { verdict: "ask", reason: "Writes a file that runs code or grants access later (shell startup, SSH, git hooks, services, cron)." };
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
    case PLACE_SECRET_TOOL: {
      const mode = typeof input.content !== "string" ? "fill placeholder" : input.append === true ? "append" : "whole file";
      text = `secret ${s("secret")} → ${s("host") ? `${s("host")}:` : ""}${s("path")} (${mode})`;
      break;
    }
    case REQUEST_SECRET_TOOL:
      text = `ask the owner for secret ${s("name")}: ${s("reason")}`;
      break;
    case READ_HOST_NOTE_TOOL:
      text = s("host") ? `host note of ${s("host")}` : "overview of all host notes";
      break;
    case WRITE_HOST_NOTE_TOOL:
      text = `host note of ${s("host")} (${s("content").length} characters)`;
      break;
    default:
      text = JSON.stringify(input);
  }
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 160 ? `${oneLine.slice(0, 157)}...` : oneLine;
}

/**
 * The full input of a tool call for display: a shell command as written (escaped JSON is
 * unreadable for multi-line scripts), everything else pretty-printed. Capped at `max` chars.
 */
export function toolDetail(toolName: string, input: Record<string, unknown>, max: number = LIMITS.detailChars): string {
  let text: string;
  if (toolName === "Bash" && typeof input.command === "string") {
    const { command, description, ...rest } = input;
    text = [
      typeof description === "string" && description.trim() ? `# ${description.trim()}\n` : "",
      command,
      Object.keys(rest).length ? `\n\n${JSON.stringify(rest, null, 2)}` : "",
    ].join("");
  } else {
    text = JSON.stringify(input, null, 2) ?? "";
  }
  return text.length > max ? `${text.slice(0, max)}\n... (${text.length - max} more characters)` : text;
}
