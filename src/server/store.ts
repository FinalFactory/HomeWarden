import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** Creates a directory readable only by the service user. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Writes a file atomically (temp file + rename) with mode 0600. */
export function writePrivateFile(file: string, content: string): void {
  const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* best effort cleanup */
    }
    throw err;
  }
}

export interface JsonFileOptions {
  /** Omit pretty-printing whitespace (smaller & faster for large state files). */
  compact?: boolean;
}

/**
 * A small JSON document on disk. Writes are atomic (temp file + rename) and the file
 * is created with mode 0600. Reads always go to disk so a second process (the
 * `enroll` CLI) can update the same file.
 */
export class JsonFile<T> {
  private generation = 0;
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly fallback: () => T,
    private readonly opts: JsonFileOptions = {},
  ) {
    ensurePrivateDir(path.dirname(file));
  }

  read(): T {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8")) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return this.fallback();
      throw err;
    }
  }

  write(value: T): void {
    const content = this.serialize(value);
    this.generation++;
    writePrivateFile(this.file, content);
  }

  /**
   * Atomic async write with serialized ordering and generation tracking, so a stale
   * in-flight async write can never overwrite a newer async or synchronous write.
   */
  writeAsync(value: T): Promise<void> {
    const content = this.serialize(value);
    const gen = ++this.generation;
    const run = this.pending.then(async () => {
      if (gen !== this.generation) return;
      const tmp = `${this.file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      try {
        await fs.promises.writeFile(tmp, content, { mode: 0o600 });
        if (gen !== this.generation) {
          await fs.promises.unlink(tmp).catch(() => {});
          return;
        }
        // Synchronous rename right after the generation check prevents a concurrent
        // synchronous `write()` from racing with an in-flight libuv rename.
        fs.renameSync(tmp, this.file);
      } catch (err) {
        await fs.promises.unlink(tmp).catch(() => {});
        throw err;
      }
    });
    this.pending = run.catch(() => {});
    return run;
  }

  update(fn: (value: T) => T | void): T {
    const current = this.read();
    const next = fn(current) ?? current;
    this.write(next);
    return next;
  }

  private serialize(value: T): string {
    return this.opts.compact ? JSON.stringify(value) : JSON.stringify(value, null, 2);
  }
}

/** Append-only JSON-lines log (audit trail). */
export class JsonLines {
  constructor(private readonly file: string) {
    ensurePrivateDir(path.dirname(file));
  }

  append(entry: Record<string, unknown>): void {
    fs.appendFileSync(this.file, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  }
}

export function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Constant-time comparison of two hex digests. */
export function digestEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
