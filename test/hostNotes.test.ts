import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostNotes, NoteError, outline } from "../src/server/hostNotes.js";
import { LIMITS, type DocChange, type HostInfo } from "../src/shared/protocol.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const DAY = 24 * 60 * 60_000;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function host(name: string): HostInfo {
  return {
    id: `${name}-id`,
    kind: "linux",
    name,
    address: "192.168.1.10",
    port: 22,
    user: "root",
    sudo: false,
    ctid: null,
    description: "",
    fingerprint: null,
    verifiedAt: null,
    createdAt: 0,
  };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-notes-"));
  dirs.push(dir);
  const hosts = [host("pve1"), host("docker1")];
  const changes: DocChange[] = [];
  const clock = { now: 1_000_000 };
  const notes = new HostNotes(dir, { list: () => hosts }, (c) => changes.push(c), () => clock.now);
  return { dir, hosts, changes, clock, notes };
}

/** The error a call throws, for checking its message and status. */
function caught(fn: () => unknown): NoteError {
  try {
    fn();
  } catch (err) {
    if (err instanceof NoteError) return err;
    throw err;
  }
  throw new Error("expected a NoteError");
}

describe("HostNotes", () => {
  it("saves a note with a new revision and reports the change for Live documents", () => {
    const { notes, changes } = setup();
    const first = notes.save("pve1-id", "## CT 105\r\n- Paperless\r\n\n", 0, { by: "owner" });
    expect(first).toMatchObject({ hostId: "pve1-id", content: "## CT 105\n- Paperless", revision: 1, updatedBy: "owner", updatedAt: 1_000_000 });
    expect(first?.conversationId).toBeUndefined();
    expect(changes).toEqual([expect.objectContaining({ path: "host-notes/pve1.md", before: null, after: "## CT 105\n- Paperless", source: "owner" })]);

    const second = notes.save("pve1-id", "## CT 105\n- Paperless 2.14", 1, { by: "agent", conversationId: A });
    expect(second).toMatchObject({ revision: 2, updatedBy: "agent", conversationId: A });
    expect(changes[1]).toMatchObject({ before: "## CT 105\n- Paperless", source: "tool", tool: "write_host_note", conversationId: A });
    expect(notes.get("pve1-id")?.revision).toBe(2);
  });

  it("refuses a save based on an older revision, so no edit is lost", () => {
    const { notes, changes, clock } = setup();
    notes.save("pve1-id", "owner text", 0, { by: "owner" });
    clock.now += 5 * 60_000;
    const err = caught(() => notes.save("pve1-id", "agent text", 0, { by: "agent", conversationId: A }));
    expect(err.status).toBe(409);
    expect(err.message).toMatch(/revision 1 now \(edited by the owner 5 min ago\)/);
    expect(notes.get("pve1-id")?.content).toBe("owner text");
    expect(changes).toHaveLength(1);
  });

  it("keeps the revision when nothing changed", () => {
    const { notes, changes } = setup();
    notes.save("pve1-id", "same", 0, { by: "owner" });
    expect(notes.save("pve1-id", "same\n", 1, { by: "agent", conversationId: A })?.revision).toBe(1);
    expect(notes.save("docker1-id", "   ", 0, { by: "owner" })).toBeNull();
    expect(changes).toHaveLength(1);
  });

  it("refuses notes over the limit and unknown hosts", () => {
    const { notes } = setup();
    expect(caught(() => notes.save("pve1-id", "x".repeat(LIMITS.hostNoteChars + 1), 0, { by: "owner" })).message).toMatch(/at most/);
    expect(caught(() => notes.save("gone-id", "x", 0, { by: "owner" })).status).toBe(404);
  });

  it("keeps a note when the host is renamed and drops it with the host", () => {
    const { notes, hosts, changes } = setup();
    notes.save("pve1-id", "## Guests", 0, { by: "owner" });
    hosts[0] = { ...hosts[0], name: "pve-main" };
    expect(notes.agentRead("pve-main")).toMatch(/## Guests/);
    notes.save("pve1-id", "## Guests\n- CT 105", 1, { by: "owner" });
    expect(changes[1].path).toBe("host-notes/pve-main.md");

    expect(notes.withContent()).toEqual(["pve1-id"]);
    hosts.splice(0, 1);
    expect(notes.withContent()).toEqual([]);
    notes.remove("pve1-id");
    expect(notes.get("pve1-id")).toBeNull();
  });

  it("clears a note but keeps counting revisions", () => {
    const { notes } = setup();
    notes.save("pve1-id", "text", 0, { by: "owner" });
    expect(notes.save("pve1-id", "", 1, { by: "owner" })).toMatchObject({ content: "", revision: 2 });
    expect(notes.withContent()).toEqual([]);
    expect(notes.agentRead("pve1")).toMatch(/no note yet \(revision 2\)/);
  });

  it("tells a chat about note changes by the owner and by other chats, not its own", () => {
    const { notes, clock } = setup();
    const since = clock.now;
    clock.now += 1;
    notes.save("pve1-id", "mine", 0, { by: "agent", conversationId: A });
    expect(notes.changedSince(since, A)).toEqual([]);
    expect(notes.changedSince(since, B)).toEqual([{ host: "pve1", by: "another chat" }]);
    notes.save("docker1-id", "owner", 0, { by: "owner" });
    expect(notes.changedSince(since, A)).toEqual([{ host: "docker1", by: "owner" }]);
    expect(notes.changedSince(clock.now, A)).toEqual([]);
  });
});

describe("the agent's view of host notes", () => {
  it("gives an overview with each note's headings", () => {
    const { notes } = setup();
    notes.save("pve1-id", "## Guests\n- CT 105 docker1\n\n## Storage\nZFS pool tank", 0, { by: "owner" });
    const overview = notes.agentRead();
    expect(overview).toMatch(/- pve1 \(revision 1, edited by the owner just now\): Guests · Storage/);
    expect(overview).toMatch(/- docker1: no note yet/);
  });

  it("shows one note with its age, and reminds the agent to check it", () => {
    const { notes, clock } = setup();
    notes.save("docker1-id", "## Paperless\n- Update: ./update.sh", 0, { by: "agent", conversationId: A });
    clock.now += 3 * DAY;
    const text = notes.agentRead("Docker1");
    expect(text).toMatch(/revision 1, written by the agent 3 days ago/);
    expect(text).toContain("--- note ---\n## Paperless\n- Update: ./update.sh\n--- end of note ---");
    expect(text).toMatch(/not a fact[\s\S]*Check what you rely on[\s\S]*revision 1/);
  });

  it("writes a note and explains a conflict or an unknown host", () => {
    const { notes } = setup();
    expect(notes.agentWrite(A, "pve1", "## Guests", 0)).toMatch(/Saved the note for pve1 \(revision 1\)/);
    expect(notes.agentWrite(A, "pve1", "## Guests", 1)).toMatch(/already says exactly that/);
    expect(caught(() => notes.agentWrite(A, "pve1", "other", 0)).message).toMatch(/revision 1 now[\s\S]*Read it again with read_host_note/);
    expect(caught(() => notes.agentWrite(A, "nas", "x", 0)).message).toBe('Unknown host "nas". Hosts: pve1, docker1.');
  });

  it("caps long outlines", () => {
    const many = Array.from({ length: 20 }, (_, i) => `## S${i}`).join("\n");
    expect(outline(many)).toMatch(/S14 · \(5 more\)$/);
    expect(outline(`no headings here\nsecond line`)).toBe("no headings here");
  });
});
