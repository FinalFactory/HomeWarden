import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { LIMITS, SECRET_NAME_RE, type ChatItem, type DocChange, type SealedFile, type SecretCard, type SecretState } from "../../shared/protocol.js";
import type { Hub } from "../hub.js";
import { JsonFile, type JsonLines } from "../store.js";

const execFileAsync = promisify(execFile);

/** In-process MCP server with the agent's secret tools; tool names are mcp__<server>__<tool>. */
export const SECRET_SERVER = "homewarden";
export const REQUEST_SECRET_TOOL = `mcp__${SECRET_SERVER}__request_secret`;
export const PLACE_SECRET_TOOL = `mcp__${SECRET_SERVER}__place_secret`;

/** How long a provided value stays in memory. */
export const SECRET_TTL_MS = 60 * 60_000;
const MAX_TEMPLATE_CHARS = 64 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;

export const placeholder = (name: string) => `{{secret:${name}}}`;

/** A refusal the agent gets to read: never contains a value. */
export class SecretError extends Error {}

/** What the vault needs from the SSH host list. `run` returns stdout and throws on failure. */
export interface SecretHosts {
  /** Login user and sudo flag of a verified host, or null for unknown/unverified names. */
  info(name: string): { user: string; sudo: boolean } | null;
  run(name: string, command: string, stdin?: string): Promise<string>;
}

export interface PlaceArgs {
  secret: string;
  path: string;
  host?: string;
  /** Template for the whole file (or the appended part) with {{secret:NAME}} in it. */
  content?: string;
  append?: boolean;
}

interface Held {
  conversationId: string;
  name: string;
  value: string;
  itemId: string;
  timer: NodeJS.Timeout;
}

type RequestOutcome = "provided" | "skipped" | "expired" | "cancelled";

interface PendingRequest {
  conversationId: string;
  name: string;
  resolve: (outcome: RequestOutcome) => void;
}

/**
 * Secrets the owner gives the agent to use but never to read.
 *
 * Values live only in this process's memory, for `ttlMs` at most, and never go into the chat,
 * the audit log, the persisted state or the agent's context. The agent refers to them by name
 * and writes them into files with `place()` (approved by the owner through the gate). Files it
 * wrote are sealed: the rules keep the agent out of them until the owner unseals them. Any
 * held value that shows up in a tool result or a live document is replaced before anyone sees it.
 */
export class SecretVault {
  private readonly held = new Map<string, Held>();
  private readonly requests = new Map<string, PendingRequest>();
  private readonly notes = new Map<string, string[]>();
  private readonly sealed: JsonFile<{ sealed: SealedFile[] }>;

  constructor(
    private readonly hub: Hub,
    private readonly audit: JsonLines,
    private readonly opts: {
      dataDir: string;
      isProtected: (file: string) => boolean;
      requestTimeoutMs: number;
      ttlMs: number;
      hosts: SecretHosts;
    },
  ) {
    this.sealed = new JsonFile(path.join(opts.dataDir, "sealed.json"), () => ({ sealed: [] }));
  }

  /* ---------- getting secrets ---------- */

  /**
   * The owner's secret. With `requestId` it answers the agent's request card (same chat and
   * name); otherwise it is a new card, and the agent hears about it with the next message.
   */
  provide(conversationId: string, name: string, rawValue: string, requestId?: string): boolean {
    const value = rawValue.trim();
    if (!SECRET_NAME_RE.test(name) || value.length < LIMITS.secretMinChars || value.length > LIMITS.secretMaxChars) return false;
    if (!this.hub.has(conversationId)) return false;

    // The key button with the name the agent is waiting for answers that request.
    if (requestId === undefined) {
      requestId = [...this.requests.entries()].find(([, r]) => r.conversationId === conversationId && r.name === name)?.[0];
    }
    if (requestId !== undefined) {
      const req = this.requests.get(requestId);
      if (!req || req.conversationId !== conversationId || req.name !== name) return false;
      this.hold(conversationId, name, value, requestId);
      req.resolve("provided");
      return true;
    }

    const card: ChatItem = {
      id: crypto.randomUUID(),
      role: "secret",
      text: "",
      time: Date.now(),
      secret: { name, from: "owner", state: "held", placements: [] },
    };
    this.hub.appendChat(conversationId, card);
    this.hold(conversationId, name, value, card.id);
    this.notes.set(conversationId, [...(this.notes.get(conversationId) ?? []).filter((n) => n !== name), name]);
    return true;
  }

  /** The agent's request_secret: shows a card and waits for the owner. Returns the tool result. */
  async request(conversationId: string, name: string, reason: string, signal: AbortSignal): Promise<string> {
    if (!SECRET_NAME_RE.test(name)) return `"${name}" is not a valid secret name (letters, digits, _ . -; starts with a letter; up to 48 characters).`;
    if (this.held.has(key(conversationId, name))) return `The secret "${name}" is already stored. ${howToPlace(name)}`;

    const card: ChatItem = {
      id: crypto.randomUUID(),
      role: "secret",
      text: "",
      time: Date.now(),
      secret: {
        name,
        from: "agent",
        reason: reason.trim().slice(0, LIMITS.secretReasonChars),
        state: "requested",
        expiresAt: Date.now() + this.opts.requestTimeoutMs,
        placements: [],
      },
    };
    this.hub.appendChat(conversationId, card);
    this.hub.setStatus(conversationId, "waiting-answer");
    this.audit.append({ event: "secret.requested", conversation: conversationId, name });

    const outcome = await new Promise<RequestOutcome>((resolve) => {
      const done = (o: RequestOutcome) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.requests.delete(card.id);
        resolve(o);
      };
      const timer = setTimeout(() => done("expired"), this.opts.requestTimeoutMs);
      const onAbort = () => done("cancelled");
      signal.addEventListener("abort", onAbort, { once: true });
      this.requests.set(card.id, { conversationId, name, resolve: done });
    });

    if (outcome !== "provided") this.updateCard(conversationId, card.id, { state: outcome, expiresAt: undefined });
    if (outcome !== "cancelled") this.hub.setStatus(conversationId, "working");
    switch (outcome) {
      case "provided":
        return `The owner stored the secret "${name}". You cannot see its value, and you don't need to. ${howToPlace(name)}`;
      case "skipped":
      case "expired":
        return `The owner did not provide the secret "${name}" (${outcome === "skipped" ? "skipped" : "no answer in time"}). Don't ask for it again right away; tell the owner what you need it for.`;
      case "cancelled":
        return "The turn was interrupted.";
    }
  }

  /** Skips an open request card. */
  skip(conversationId: string, itemId: string): boolean {
    const req = this.requests.get(itemId);
    if (!req || req.conversationId !== conversationId) return false;
    req.resolve("skipped");
    return true;
  }

  /** Drops a held value now. */
  forget(conversationId: string, itemId: string): boolean {
    for (const h of this.held.values()) {
      if (h.conversationId === conversationId && h.itemId === itemId) {
        this.release(h, "forgotten");
        this.audit.append({ event: "secret.forgotten", conversation: conversationId, name: h.name });
        return true;
      }
    }
    return false;
  }

  /** Ends open requests, e.g. when the turn is interrupted. Held values stay. */
  cancel(conversationId: string): void {
    for (const r of [...this.requests.values()]) if (r.conversationId === conversationId) r.resolve("cancelled");
  }

  /** The chat is deleted: requests end and its values are dropped. */
  drop(conversationId: string): void {
    this.cancel(conversationId);
    for (const h of [...this.held.values()]) if (h.conversationId === conversationId) this.release(h, "forgotten");
    this.notes.delete(conversationId);
  }

  /** A note for the agent about secrets the owner stored since its last message, once. */
  takeNote(conversationId: string): string | null {
    const names = (this.notes.get(conversationId) ?? []).filter((n) => this.held.has(key(conversationId, n)));
    this.notes.delete(conversationId);
    if (names.length === 0) return null;
    const list = names.map((n) => `"${n}"`).join(", ");
    return `[HomeWarden system note, not written by the owner: the owner stored ${names.length > 1 ? "secrets" : "a secret"} for this chat: ${list}. You cannot read the value${names.length > 1 ? "s" : ""}. ${names.map(howToPlace).join(" ")}]`;
  }

  /* ---------- placing secrets ---------- */

  /** Writes a held secret into a file. Only called after the owner approved the call. */
  async place(conversationId: string, args: PlaceArgs): Promise<string> {
    const h = this.held.get(key(conversationId, args.secret));
    if (!h) throw new SecretError(`No secret named "${args.secret}" is held for this chat. Ask the owner for it with request_secret.`);
    const ph = placeholder(h.name);
    const target = this.validateTarget(args);
    if (args.content !== undefined) {
      if (args.content.length > MAX_TEMPLATE_CHARS) throw new SecretError("content is too long (64 KiB at most).");
      if (!args.content.includes(ph)) throw new SecretError(`content must contain the placeholder ${ph}.`);
    } else if (args.append) {
      throw new SecretError("append needs content.");
    }
    const fill = (text: string) => text.split(ph).join(h.value);
    const mode = args.content === undefined ? "replace" : args.append ? "append" : "write";
    let sealAlso: string | null = null;
    let note = "";

    if (args.host) {
      if (this.opts.isProtected(args.path)) throw new SecretError("That path is inside HomeWarden's own directories.");
      const host = this.opts.hosts.info(args.host);
      if (!host) throw new SecretError(`Unknown or unverified host "${args.host}". Use a name from your host list.`);
      const sudo = host.user !== "root" && host.sudo ? "sudo -n " : "";
      const q = shellQuote(args.path);
      try {
        if (mode === "replace") {
          const current = await this.opts.hosts.run(args.host, `${sudo}cat -- ${q}`);
          if (!current.includes(ph)) throw new SecretError(`${target} does not contain the placeholder ${ph}. Write it there first.`);
          await this.opts.hosts.run(args.host, `${sudo}sh -c 'umask 077; cat > "$1"' sh ${q}`, fill(current));
        } else {
          await this.opts.hosts.run(args.host, `${sudo}sh -c 'umask 077; cat ${mode === "append" ? ">>" : ">"} "$1"' sh ${q}`, fill(args.content!));
        }
      } catch (err) {
        if (err instanceof SecretError) throw err;
        throw new SecretError(`Writing ${target} failed: ${String((err as Error).message).split("\n")[0].slice(0, 300)}`);
      }
    } else {
      const realFile = await this.checkLocal(args.path);
      // Sealed as written and as resolved, in case a folder on the way is a link.
      if (realFile !== args.path) sealAlso = realFile;
      try {
        const existing = fs.existsSync(args.path) ? fs.statSync(args.path) : null;
        if (existing && existing.mode & 0o077) {
          note = ` Note: the file is readable by others (mode ${(existing.mode & 0o777).toString(8)}); suggest chmod 600 to the owner if only its owner needs it.`;
        }
        if (mode === "replace") {
          if (!existing?.isFile() || existing.size > MAX_FILE_BYTES) throw new SecretError(`${target} is not a regular file up to 1 MiB.`);
          const current = readNoFollow(args.path);
          if (!current.includes(ph)) throw new SecretError(`${target} does not contain the placeholder ${ph}. Write it there first.`);
          replaceFile(args.path, fill(current), existing);
        } else if (mode === "append") {
          writeNoFollow(args.path, fill(args.content!), "append");
        } else if (existing) {
          replaceFile(args.path, fill(args.content!), existing);
        } else {
          writeNoFollow(args.path, fill(args.content!), "create");
        }
      } catch (err) {
        if (err instanceof SecretError) throw err;
        throw new SecretError(`Writing ${target} failed: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
      }
    }

    const time = Date.now();
    this.seal({ target, host: args.host ?? null, path: args.path, secret: h.name, time });
    if (sealAlso) this.seal({ target: sealAlso, host: null, path: sealAlso, secret: h.name, time });
    const card = this.card(conversationId, h.itemId);
    if (card) this.updateCard(conversationId, h.itemId, { placements: [...card.placements, { target, time }] });
    this.audit.append({ event: "secret.placed", conversation: conversationId, name: h.name, target, mode });
    const how = { write: "Wrote", append: "Appended to", replace: "Filled the placeholder in" }[mode];
    return `${how} ${target} with the secret "${h.name}". HomeWarden sealed that file: you can no longer read or change it (the owner can unseal it in Settings → Secrets). Don't print, copy or commit it.${note}`;
  }

  private validateTarget(args: PlaceArgs): string {
    const p = args.path;
    if (!p || p.length > 1024 || /[\0\n\r]/.test(p)) throw new SecretError("Invalid path.");
    if (args.host) {
      if (!p.startsWith("/")) throw new SecretError("path must be absolute on the host.");
      return `${args.host}:${p}`;
    }
    if (!path.isAbsolute(p)) throw new SecretError("path must be absolute.");
    return p;
  }

  /**
   * Local targets: no links (the owner approves the path they see, and the seal must cover the
   * real file), never HomeWarden's own directories, never a file git would commit.
   * Returns the resolved path.
   */
  private async checkLocal(file: string): Promise<string> {
    const dir = path.dirname(file);
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      throw new SecretError(`The directory ${dir} does not exist.`);
    }
    const realFile = path.join(realDir, path.basename(file));
    const link = fs.lstatSync(realFile, { throwIfNoEntry: false });
    if (link?.isSymbolicLink()) throw new SecretError(`${file} is a symbolic link. Give the path of the real file.`);
    if (link && link.nlink > 1) throw new SecretError(`${file} has other hard links, so the secret would also be readable under another name.`);
    if ([file, realFile].some((f) => this.opts.isProtected(f))) throw new SecretError("That path is inside HomeWarden's own directories.");
    const git = await gitStatus(realFile);
    if (git === "tracked") {
      throw new SecretError(`${file} is in a git repository and not ignored, so the secret would be committed. Put it in a file listed in .gitignore.`);
    }
    if (git === "unknown") throw new SecretError(`${file} is inside a git repository, but git could not tell whether the file is ignored.`);
    return realFile;
  }

  /** Whether a local file is sealed (as written or resolved); DocTracker skips these. */
  isSealed(file: string): boolean {
    const local = this.listSealed().filter((e) => e.host === null);
    if (local.length === 0) return false;
    const forms = new Set([path.resolve(file)]);
    try {
      forms.add(fs.realpathSync(file));
    } catch {
      // gone or not yet there: the path as written is enough
    }
    return local.some((e) => forms.has(path.resolve(e.path)));
  }

  /* ---------- sealed files ---------- */

  private seal(entry: SealedFile): void {
    this.sealed.update((s) => {
      s.sealed = [...s.sealed.filter((e) => e.target !== entry.target), entry];
    });
  }

  listSealed(): SealedFile[] {
    return this.sealed.read().sealed;
  }

  /** Paths the rules keep the agent out of. */
  sealedPaths(): string[] {
    return [...new Set(this.listSealed().map((e) => e.path))];
  }

  unseal(target: string): boolean {
    let found = false;
    this.sealed.update((s) => {
      found = s.sealed.some((e) => e.target === target);
      s.sealed = s.sealed.filter((e) => e.target !== target);
    });
    if (found) this.audit.append({ event: "secret.unsealed", target });
    return found;
  }

  /* ---------- keeping values away from the agent ---------- */

  /** Replaces every held value in strings anywhere inside `value`. Unchanged input is returned as is. */
  redact<T>(value: T): { value: T; names: string[] } {
    const needles = this.needles();
    const names = new Set<string>();
    if (needles.length === 0) return { value, names: [] };
    const walk = (v: unknown): unknown => {
      if (typeof v === "string") {
        let out = v;
        for (const [needle, name] of needles) {
          if (out.includes(needle)) {
            out = out.split(needle).join(`[secret ${name} hidden by HomeWarden]`);
            names.add(name);
          }
        }
        return out;
      }
      if (Array.isArray(v)) {
        const next = v.map(walk);
        return next.some((x, i) => x !== v[i]) ? next : v;
      }
      if (v && typeof v === "object") {
        let changed = false;
        const next: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v)) {
          next[k] = walk(x);
          if (next[k] !== x) changed = true;
        }
        return changed ? next : v;
      }
      return v;
    };
    const out = walk(value) as T;
    return { value: out, names: [...names] };
  }

  /** The name of a held secret whose value appears in `value`, if any. */
  findIn(value: unknown): string | null {
    const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    for (const [needle, name] of this.needles()) if (text.includes(needle)) return name;
    return null;
  }

  /** Counts a hidden value on its cards. */
  noteRedaction(names: string[]): void {
    for (const h of this.held.values()) {
      if (!names.includes(h.name)) continue;
      const card = this.card(h.conversationId, h.itemId);
      if (card) this.updateCard(h.conversationId, h.itemId, { redactions: (card.redactions ?? 0) + 1 });
    }
  }

  redactDoc(change: DocChange): DocChange {
    const { value } = this.redact({ before: change.before, after: change.after });
    return value.before === change.before && value.after === change.after ? change : { ...change, ...value };
  }

  /** Values as written and as they appear inside JSON strings, longest first. */
  private needles(): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    for (const h of this.held.values()) {
      out.push([h.value, h.name]);
      const escaped = JSON.stringify(h.value).slice(1, -1);
      if (escaped !== h.value) out.push([escaped, h.name]);
    }
    return out.sort((a, b) => b[0].length - a[0].length);
  }

  /* ---------- internals ---------- */

  private hold(conversationId: string, name: string, value: string, itemId: string): void {
    const k = key(conversationId, name);
    const old = this.held.get(k);
    if (old) this.release(old, "replaced");
    const expiresAt = Date.now() + this.opts.ttlMs;
    const timer = setTimeout(() => {
      const h = this.held.get(k);
      if (h?.itemId === itemId) this.release(h, "expired");
    }, this.opts.ttlMs);
    timer.unref();
    this.held.set(k, { conversationId, name, value, itemId, timer });
    this.updateCard(conversationId, itemId, { state: "held", expiresAt });
    this.audit.append({ event: "secret.stored", conversation: conversationId, name });
  }

  private release(h: Held, state: SecretState): void {
    clearTimeout(h.timer);
    this.held.delete(key(h.conversationId, h.name));
    this.updateCard(h.conversationId, h.itemId, { state, expiresAt: undefined });
  }

  private card(conversationId: string, itemId: string): SecretCard | undefined {
    return this.hub.findChat(conversationId, itemId)?.secret;
  }

  private updateCard(conversationId: string, itemId: string, patch: Partial<SecretCard>): void {
    const item = this.hub.findChat(conversationId, itemId);
    if (!item?.secret) return;
    this.hub.updateChat(conversationId, { ...item, secret: { ...item.secret, ...patch } });
  }
}

const key = (conversationId: string, name: string) => `${conversationId}\0${name}`;

function howToPlace(name: string): string {
  return `To use "${name}", call place_secret with secret "${name}" and write the placeholder ${placeholder(name)} where the value belongs.`;
}

/** Single-quoted for a POSIX shell. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Whether git would commit this file. "tracked": already tracked, or not ignored (so `git add -A`
 * picks it up). "unknown": inside a repository, but git is missing or failed; callers refuse.
 */
export async function gitStatus(file: string): Promise<"tracked" | "ignored" | "none" | "unknown"> {
  const dir = path.dirname(file);
  let inRepo = false;
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) {
      inRepo = true;
      break;
    }
    if (path.dirname(d) === d) break;
  }
  if (!inRepo) return "none";
  const git = (...args: string[]) => execFileAsync("git", ["-C", dir, ...args], { timeout: 5_000 });
  const exitCode = (err: unknown) => (err as { code?: unknown }).code;
  try {
    await git("ls-files", "--error-unmatch", "--", path.basename(file));
    return "tracked"; // ignore rules don't apply to files git already tracks
  } catch (err) {
    if (exitCode(err) !== 1) return "unknown";
  }
  try {
    await git("check-ignore", "-q", "--", path.basename(file));
    return "ignored";
  } catch (err) {
    return exitCode(err) === 1 ? "tracked" : "unknown";
  }
}

/** Reads a file, refusing a link swapped in after the checks. */
function readNoFollow(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** Creates (0600, must not exist) or appends, never through a link. */
function writeNoFollow(file: string, data: string, how: "create" | "append"): void {
  const flags =
    how === "create"
      ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW
      : fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW;
  const fd = fs.openSync(file, flags, 0o600);
  try {
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Replaces a file's content in one step: a 0600 temp file next to it, then a rename, so an
 * interrupted write never leaves half a config. Keeps the old mode. A file owned by someone
 * else is written in place instead, which keeps its owner.
 */
function replaceFile(file: string, data: string, old: fs.Stats): void {
  if (typeof process.getuid === "function" && old.uid !== process.getuid()) {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_TRUNC | NOFOLLOW);
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
    return;
  }
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.hw-${crypto.randomBytes(4).toString("hex")}`);
  writeNoFollow(tmp, data, "create");
  try {
    fs.chmodSync(tmp, old.mode & 0o7777);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/* ---------- the agent's tools ---------- */

const REQUEST_DESCRIPTION = `Ask the owner for a secret (API key, token, password). The owner pastes it into HomeWarden, which keeps it in memory for an hour. You never see the value, and it never appears in the chat. Returns once it is stored; then use place_secret. Never ask the owner to paste a secret into the chat itself.`;

const PLACE_DESCRIPTION = `Write a stored secret into a file, on this machine or on an SSH host from your host list, without seeing it. The owner approves each call. Write ${placeholder("NAME")} where the value belongs. Three ways:
- content: the whole file (created with mode 0600, or overwritten).
- content + append: true: appended to the file.
- no content: fills the placeholder inside an existing file (write it there first).
Prefer a dedicated secrets file (.env, Home Assistant secrets.yaml, a token file) and reference it from configs: afterwards the file is sealed, so you can no longer read or edit it. Files git would commit are refused.`;

/** The secret tools for one chat's agent. */
export function secretTools(vault: SecretVault, conversationId: string) {
  return createSdkMcpServer({
    name: SECRET_SERVER,
    version: "1.0.0",
    alwaysLoad: true,
    tools: [
      tool(
        "request_secret",
        REQUEST_DESCRIPTION,
        {
          name: z.string().regex(SECRET_NAME_RE).describe("Identifier, e.g. frigate_api_key. Letters, digits, _ . -"),
          reason: z.string().max(LIMITS.secretReasonChars).describe("One sentence for the owner: what it is for and where it will go."),
        },
        async (args, extra) => text(await vault.request(conversationId, args.name, args.reason, signalOf(extra))),
      ),
      tool(
        "place_secret",
        PLACE_DESCRIPTION,
        {
          secret: z.string().regex(SECRET_NAME_RE).describe("Name of a stored secret."),
          path: z.string().describe("Absolute path of the file."),
          host: z.string().optional().describe("SSH host name from your host list; omit for this machine."),
          content: z.string().optional().describe(`File content with ${placeholder("NAME")} in it.`),
          append: z.boolean().optional().describe("Append content instead of replacing the file."),
        },
        async (args) => {
          try {
            return text(await vault.place(conversationId, args));
          } catch (err) {
            if (err instanceof SecretError) return { content: [{ type: "text" as const, text: err.message }], isError: true };
            throw err;
          }
        },
      ),
    ],
  });
}

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}

function signalOf(extra: unknown): AbortSignal {
  const s = (extra as { signal?: unknown } | undefined)?.signal;
  return s instanceof AbortSignal ? s : new AbortController().signal;
}
