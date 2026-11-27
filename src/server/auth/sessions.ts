import crypto from "node:crypto";
import path from "node:path";
import { JsonFile, sha256 } from "../store.js";

export interface SessionRecord {
  id: string;
  /** sha256 of the bearer token; the token itself is never stored. */
  tokenHash: string;
  credentialId: string;
  deviceName: string;
  userAgent: string;
  ip: string;
  createdAt: number;
  lastSeenAt: number;
}

interface SessionFile {
  sessions: SessionRecord[];
}

/** Only persist lastSeen updates this often, to avoid a disk write per request. */
const TOUCH_INTERVAL_MS = 60_000;

export class SessionStore {
  private readonly file: JsonFile<SessionFile>;

  constructor(
    dataDir: string,
    private readonly idleMs: number,
    private readonly maxMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.file = new JsonFile(path.join(dataDir, "sessions.json"), () => ({ sessions: [] }));
  }

  create(meta: Pick<SessionRecord, "credentialId" | "deviceName" | "userAgent" | "ip">): { token: string; session: SessionRecord } {
    const token = crypto.randomBytes(32).toString("base64url");
    const t = this.now();
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      tokenHash: sha256(token),
      createdAt: t,
      lastSeenAt: t,
      ...meta,
    };
    this.file.update((f) => {
      f.sessions = f.sessions.filter((s) => this.isAlive(s, t));
      f.sessions.push(session);
    });
    return { token, session };
  }

  /** Returns the live session for a token, refreshing its idle timer, or null. */
  validate(token: string | undefined): SessionRecord | null {
    if (!token || token.length > 128) return null;
    const hash = sha256(token);
    const t = this.now();
    const found = this.file.read().sessions.find((s) => s.tokenHash === hash);
    if (!found) return null;
    if (!this.isAlive(found, t)) {
      this.revoke(found.id);
      return null;
    }
    if (t - found.lastSeenAt > TOUCH_INTERVAL_MS) {
      this.file.update((f) => {
        const s = f.sessions.find((x) => x.id === found.id);
        if (s) s.lastSeenAt = t;
      });
      found.lastSeenAt = t;
    }
    return found;
  }

  list(): SessionRecord[] {
    const t = this.now();
    return this.file.read().sessions.filter((s) => this.isAlive(s, t));
  }

  revoke(id: string): void {
    this.file.update((f) => {
      f.sessions = f.sessions.filter((s) => s.id !== id);
    });
  }

  revokeWhere(pred: (s: SessionRecord) => boolean): number {
    let removed = 0;
    this.file.update((f) => {
      const before = f.sessions.length;
      f.sessions = f.sessions.filter((s) => !pred(s));
      removed = before - f.sessions.length;
    });
    return removed;
  }

  private isAlive(s: SessionRecord, t: number): boolean {
    return t - s.lastSeenAt < this.idleMs && t - s.createdAt < this.maxMs;
  }
}
