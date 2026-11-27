import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore } from "../src/server/auth/sessions.js";

const HOUR = 3_600_000;
let dir: string;
let now: number;
const meta = { credentialId: "cred-1", deviceName: "Phone", userAgent: "ua", ip: "100.64.0.2" };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-sessions-"));
  now = 1_000_000_000_000;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const store = () => new SessionStore(dir, 12 * HOUR, 7 * 24 * HOUR, () => now);

describe("SessionStore", () => {
  it("never persists the raw token", () => {
    const { token } = store().create(meta);
    expect(fs.readFileSync(path.join(dir, "sessions.json"), "utf8")).not.toContain(token);
  });

  it("validates a fresh token and rejects unknown or oversized ones", () => {
    const s = store();
    const { token, session } = s.create(meta);
    expect(s.validate(token)?.id).toBe(session.id);
    expect(s.validate("nope")).toBeNull();
    expect(s.validate(undefined)).toBeNull();
    expect(s.validate("x".repeat(200))).toBeNull();
  });

  it("expires after the idle timeout but activity keeps it alive", () => {
    const s = store();
    const { token } = s.create(meta);
    now += 11 * HOUR;
    expect(s.validate(token)).not.toBeNull();
    now += 11 * HOUR;
    expect(s.validate(token)).not.toBeNull();
    now += 13 * HOUR;
    expect(s.validate(token)).toBeNull();
    expect(s.list()).toHaveLength(0);
  });

  it("expires at the absolute max age even with activity", () => {
    const s = store();
    const { token } = s.create(meta);
    for (let i = 0; i < 16; i++) {
      now += 11 * HOUR;
      s.validate(token);
    }
    expect(s.validate(token)).toBeNull();
  });

  it("revokes single sessions and by predicate", () => {
    const s = store();
    const a = s.create(meta);
    const b = s.create({ ...meta, credentialId: "cred-2" });
    s.revoke(a.session.id);
    expect(s.validate(a.token)).toBeNull();
    expect(s.validate(b.token)).not.toBeNull();
    expect(s.revokeWhere((x) => x.credentialId === "cred-2")).toBe(1);
    expect(s.validate(b.token)).toBeNull();
  });
});
