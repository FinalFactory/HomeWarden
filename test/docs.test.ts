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
});
