import crypto from "node:crypto";
import path from "node:path";
import { JsonFile, digestEquals, sha256 } from "../store.js";

interface EnrollEntry {
  hash: string;
  expiresAt: number;
  issuedBy: string;
}

interface EnrollFile {
  codes: EnrollEntry[];
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

/**
 * One-time enrollment codes that authorize registering a new passkey.
 * 25 symbols from a 32-symbol alphabet = 125 bits. Only hashes are stored.
 * The file is shared with the `enroll` CLI so codes can be issued from a root shell.
 */
export class EnrollmentCodes {
  private readonly file: JsonFile<EnrollFile>;

  constructor(dataDir: string, private readonly now: () => number = Date.now) {
    this.file = new JsonFile(path.join(dataDir, "enroll.json"), () => ({ codes: [] }));
  }

  issue(ttlMs: number, issuedBy: string): { code: string; expiresAt: number } {
    const bytes = crypto.randomBytes(25);
    const raw = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
    const code = raw.match(/.{5}/g)!.join("-");
    const expiresAt = this.now() + ttlMs;
    this.file.update((f) => {
      f.codes = f.codes.filter((c) => c.expiresAt > this.now());
      f.codes.push({ hash: sha256(normalize(code)), expiresAt, issuedBy });
    });
    return { code, expiresAt };
  }

  /** True if the code is currently valid; does not consume it. */
  isValid(code: string): boolean {
    return this.find(code) !== undefined;
  }

  /** Validates and removes the code. Returns false if it was unknown or expired. */
  consume(code: string): boolean {
    const entry = this.find(code);
    if (!entry) return false;
    this.file.update((f) => {
      f.codes = f.codes.filter((c) => c.hash !== entry.hash && c.expiresAt > this.now());
    });
    return true;
  }

  private find(code: string): EnrollEntry | undefined {
    const normalized = normalize(code);
    if (normalized.length !== 25) return undefined;
    const hash = sha256(normalized);
    const t = this.now();
    return this.file.read().codes.find((c) => c.expiresAt > t && digestEquals(c.hash, hash));
  }
}

function normalize(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
