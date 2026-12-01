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
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * A small JSON document on disk. Writes are atomic (temp file + rename) and the file
 * is created with mode 0600. Reads always go to disk so a second process (the
 * `enroll` CLI) can update the same file.
 */
export class JsonFile<T> {
  constructor(
    private readonly file: string,
    private readonly fallback: () => T,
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
    writePrivateFile(this.file, JSON.stringify(value, null, 2));
  }

  update(fn: (value: T) => T | void): T {
    const current = this.read();
    const next = fn(current) ?? current;
    this.write(next);
    return next;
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
