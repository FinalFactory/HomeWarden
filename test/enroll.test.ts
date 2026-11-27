import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EnrollmentCodes } from "../src/server/auth/enroll.js";

let dir: string;
let now: number;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-enroll-"));
  now = 1_000_000_000_000;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const codes = () => new EnrollmentCodes(dir, () => now);

describe("EnrollmentCodes", () => {
  it("issues grouped codes without ambiguous characters and stores only hashes", () => {
    const { code } = codes().issue(60_000, "test");
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{5}(-[A-HJ-NP-Z2-9]{5}){4}$/);
    expect(fs.readFileSync(path.join(dir, "enroll.json"), "utf8")).not.toContain(code.replace(/-/g, ""));
  });

  it("is single use, and checking does not consume", () => {
    const c = codes();
    const { code } = c.issue(60_000, "test");
    expect(c.isValid(code)).toBe(true);
    expect(c.isValid(code)).toBe(true);
    expect(c.consume(code)).toBe(true);
    expect(c.consume(code)).toBe(false);
    expect(c.isValid(code)).toBe(false);
  });

  it("accepts lower case and other separators", () => {
    const c = codes();
    const { code } = c.issue(60_000, "test");
    expect(c.consume(code.toLowerCase().replace(/-/g, " "))).toBe(true);
  });

  it("expires", () => {
    const c = codes();
    const { code } = c.issue(60_000, "test");
    now += 60_001;
    expect(c.consume(code)).toBe(false);
  });

  it("rejects wrong codes and keeps other codes valid", () => {
    const c = codes();
    const a = c.issue(60_000, "test");
    const b = c.issue(60_000, "test");
    expect(c.consume("AAAAA-AAAAA-AAAAA-AAAAA-AAAAA")).toBe(false);
    expect(c.consume("short")).toBe(false);
    expect(c.consume(a.code)).toBe(true);
    expect(c.isValid(b.code)).toBe(true);
  });
});
