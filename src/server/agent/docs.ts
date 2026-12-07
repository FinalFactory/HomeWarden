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
const DEFAULT_MAX_KNOWN_ENTRIES = 200;
const DEFAULT_MAX_KNOWN_CHARS = 16 * 1024 * 1024;

export interface DocTrackerOptions {
  maxKnownEntries?: number;
  maxKnownChars?: number;
}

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
  private knownChars = 0;
  private readonly maxKnownEntries: number;
  private readonly maxKnownChars: number;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private watcher: fs.FSWatcher | null = null;

  constructor(
    private readonly onChange: (change: DocChange) => void,
    private readonly isProtected: (file: string) => boolean,
    opts?: DocTrackerOptions,
  ) {
    this.maxKnownEntries = opts?.maxKnownEntries ?? DEFAULT_MAX_KNOWN_ENTRIES;
    this.maxKnownChars = opts?.maxKnownChars ?? DEFAULT_MAX_KNOWN_CHARS;
  }

  /** Remember the current content of a file right before a tool changes it. */
  seed(file: string): void {
    const real = this.realTrackable(file);
    if (!real) return;
    const content = readText(real);
    if (content !== undefined) this.setKnown(file, content);
  }

  /** Read the file now and report a change if it differs from what we knew. */
  async observe(file: string, source: DocSource, tool?: string, conversationId?: string): Promise<void> {
    const real = this.realTrackable(file);
    if (!real) return;
    const after = readText(real);
    if (after === undefined) return; // directory, binary or too large
    const knownBefore = this.getKnown(file);
    const before = knownBefore !== undefined ? knownBefore : await gitHeadVersion(file);
    this.setKnown(file, after);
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

  private getKnown(file: string): string | null | undefined {
    if (!this.known.has(file)) return undefined;
    const val = this.known.get(file)!;
    // Refresh recency in Map iteration order (LRU).
    this.known.delete(file);
    this.known.set(file, val);
    return val;
  }

  private setKnown(file: string, content: string | null): void {
    if (this.known.has(file)) {
      const prev = this.known.get(file);
      this.knownChars -= prev?.length ?? 0;
      this.known.delete(file);
    }
    this.known.set(file, content);
    this.knownChars += content?.length ?? 0;
    while (this.known.size > this.maxKnownEntries || (this.known.size > 1 && this.knownChars > this.maxKnownChars)) {
      const oldest = this.known.keys().next().value;
      if (oldest === undefined) break;
      const oldVal = this.known.get(oldest);
      this.knownChars -= oldVal?.length ?? 0;
      this.known.delete(oldest);
    }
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
