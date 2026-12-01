import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LIMITS, type DocChange, type DocSource } from "../../shared/protocol.js";
import { isSecretPath } from "./policy.js";

const execFileAsync = promisify(execFile);

const IGNORED_SEGMENTS = new Set([".git", "node_modules", ".cache", "__pycache__", ".venv", "dist", "build"]);
const WATCH_DEBOUNCE_MS = 250;

/**
 * Tracks the content of files the agent changes and reports each change once,
 * with before/after content, for the live documents panel.
 *
 * Sources:
 *  - tool hooks: `seed()` before Edit/Write, `observe()` after,
 *  - a recursive watcher on the workspace, which also catches shell edits.
 * Both funnel into `observe()`, which only emits when the content really changed,
 * so one edit never shows up twice.
 */
export class DocTracker {
  private readonly known = new Map<string, string | null>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private watcher: fs.FSWatcher | null = null;

  constructor(
    private readonly onChange: (change: DocChange) => void,
    private readonly isProtected: (file: string) => boolean,
  ) {}

  /** Remember the current content of a file right before a tool changes it. */
  seed(file: string): void {
    const real = this.realTrackable(file);
    if (!real) return;
    const content = readText(real);
    if (content !== undefined) this.known.set(file, content);
  }

  /** Read the file now and report a change if it differs from what we knew. */
  async observe(file: string, source: DocSource, tool?: string, conversationId?: string): Promise<void> {
    const real = this.realTrackable(file);
    if (!real) return;
    const after = readText(real);
    if (after === undefined) return; // directory, binary or too large
    const before = this.known.has(file) ? (this.known.get(file) ?? null) : await gitHeadVersion(file);
    this.known.set(file, after);
    if (before === after) return;
    this.onChange({
      id: crypto.randomUUID(),
      path: file,
      before,
      after,
      source,
      tool,
      conversationId,
      time: Date.now(),
    });
  }

  watch(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
    try {
      this.watcher = fs.watch(dir, { recursive: true }, (_event, name) => {
        if (!name) return;
        const rel = name.toString();
        if (rel.split(/[\\/]/).some((seg) => IGNORED_SEGMENTS.has(seg))) return;
        const file = path.join(dir, rel);
        const pending = this.timers.get(file);
        if (pending) clearTimeout(pending);
        this.timers.set(
          file,
          setTimeout(() => {
            this.timers.delete(file);
            void this.observe(file, "filesystem");
          }, WATCH_DEBOUNCE_MS),
        );
      });
    } catch (err) {
      console.warn(`[docs] workspace watcher unavailable: ${(err as Error).message}`);
    }
  }

  close(): void {
    this.watcher?.close();
    for (const t of this.timers.values()) clearTimeout(t);
  }

  private trackable(file: string): boolean {
    return path.isAbsolute(file) && !isSecretPath(file) && !this.isProtected(file);
  }

  /**
   * The file's real path if both the path as given and the place it really points to may be
   * shown. A symlink in the workspace must not turn a protected or secret file into a "doc".
   */
  private realTrackable(file: string): string | null {
    if (!this.trackable(file)) return null;
    let real: string;
    try {
      real = fs.realpathSync(file);
    } catch {
      // Deleted or not created yet: check where its directory really is.
      try {
        real = path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
      } catch {
        return file; // the directory is gone too: nothing left to read through a link
      }
    }
    return this.trackable(real) ? real : null;
  }
}

/**
 * Returns text content, null if the file does not exist, or undefined if it is a
 * directory, binary, or larger than the display limit.
 */
function readText(file: string): string | null | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > LIMITS.docBytes) return undefined;
  const buf = fs.readFileSync(file);
  if (buf.includes(0)) return undefined;
  return buf.toString("utf8");
}

/** The committed version of a file, so the first change to a tracked file has a baseline. */
async function gitHeadVersion(file: string): Promise<string | null> {
  try {
    const dir = path.dirname(file);
    const { stdout: top } = await execFileAsync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { timeout: 3_000 });
    const rel = path.relative(top.trim(), file).split(path.sep).join("/");
    const { stdout } = await execFileAsync("git", ["-C", top.trim(), "show", `HEAD:${rel}`], {
      timeout: 3_000,
      maxBuffer: LIMITS.docBytes * 2,
    });
    return stdout;
  } catch {
    return null;
  }
}
