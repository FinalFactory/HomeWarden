import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DocTracker } from "../src/server/agent/docs.js";
import type { DocChange } from "../src/shared/protocol.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hw-docs-"));
  dirs.push(root);
  const workspace = path.join(root, "workspace");
  const secret = path.join(root, "data");
  fs.mkdirSync(workspace);
  fs.mkdirSync(secret);
  fs.writeFileSync(path.join(secret, "sessions.json"), "top secret");
  const changes: DocChange[] = [];
  const tracker = new DocTracker(
    (c) => changes.push(c),
    (file) => path.resolve(file).startsWith(secret + path.sep),
  );
  return { workspace, secret, changes, tracker };
}

describe("DocTracker", () => {
  it("shows ordinary workspace files", async () => {
    const { workspace, changes, tracker } = setup();
    const file = path.join(workspace, "notes.md");
    fs.writeFileSync(file, "hello");
    await tracker.observe(file, "filesystem");
    expect(changes.map((c) => c.after)).toEqual(["hello"]);
  });

  it("does not follow a link from the workspace into a protected directory", async () => {
    const { workspace, secret, changes, tracker } = setup();
    // A junction needs no extra rights on Windows; on Linux the type is ignored.
    const link = path.join(workspace, "link");
    fs.symlinkSync(secret, link, "junction");
    await tracker.observe(path.join(link, "sessions.json"), "filesystem");
    tracker.seed(path.join(link, "sessions.json"));
    expect(changes).toEqual([]);
  });

  it("does not follow a file symlink to a secret", async () => {
    const { workspace, changes, tracker } = setup();
    const target = path.join(workspace, "..", "prod.env");
    fs.writeFileSync(target, "TOKEN=x");
    const link = path.join(workspace, "harmless.txt");
    try {
      fs.symlinkSync(target, link, "file");
    } catch {
      return; // Windows without symlink rights; the junction test covers the logic.
    }
    await tracker.observe(link, "filesystem");
    expect(changes).toEqual([]);
  });

  it("evicts oldest known entries in LRU order when exceeding the entry cap", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hw-docs-"));
    dirs.push(root);
    const changes: DocChange[] = [];
    const tracker = new DocTracker(
      (c) => changes.push(c),
      () => false,
      { maxKnownEntries: 2 },
    );

    const f1 = path.join(root, "a.txt");
    const f2 = path.join(root, "b.txt");
    const f3 = path.join(root, "c.txt");
    fs.writeFileSync(f1, "one");
    fs.writeFileSync(f2, "two");
    fs.writeFileSync(f3, "three");

    tracker.seed(f1);
    tracker.seed(f2);
    // Touch f1 via observe (unchanged, so no diff emitted) to promote it ahead of f2.
    await tracker.observe(f1, "filesystem");
    expect(changes).toEqual([]);

    // Adding f3 evicts the LRU entry (f2), keeping f1 and f3.
    tracker.seed(f3);

    // f1 is still known -> no diff emitted when unchanged.
    await tracker.observe(f1, "filesystem");
    expect(changes).toEqual([]);

    // f2 was evicted -> observing it treats before as null (no git repo) and emits a change.
    await tracker.observe(f2, "filesystem");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ path: f2, before: null, after: "two" });
  });

  it("evicts oldest known entries when exceeding the total character cap", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hw-docs-"));
    dirs.push(root);
    const changes: DocChange[] = [];
    const tracker = new DocTracker(
      (c) => changes.push(c),
      () => false,
      { maxKnownEntries: 10, maxKnownChars: 10 },
    );

    const f1 = path.join(root, "big1.txt");
    const f2 = path.join(root, "big2.txt");
    fs.writeFileSync(f1, "123456"); // 6 chars
    fs.writeFileSync(f2, "abcdef"); // 6 chars -> total 12 > 10

    tracker.seed(f1);
    tracker.seed(f2); // evicts f1

    // f2 is retained -> unchanged observe emits nothing.
    await tracker.observe(f2, "filesystem");
    expect(changes).toEqual([]);

    // f1 was evicted -> unchanged observe treats before as null and emits a change.
    await tracker.observe(f1, "filesystem");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ path: f1, before: null, after: "123456" });
  });
});
