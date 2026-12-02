import crypto from "node:crypto";
import path from "node:path";
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { LIMITS, type DocChange, type HostInfo, type HostNote } from "../shared/protocol.js";
import { guarded, type AgentTool } from "./agent/tools.js";
import { JsonFile } from "./store.js";

/** A refusal the caller (agent or dashboard) gets to read. */
export class NoteError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** What the notes need from the host list. */
export interface NoteHosts {
  list(): HostInfo[];
}

export type NoteAuthor = { by: "owner" } | { by: "agent"; conversationId: string };

/** Where an agent's note edit shows up in Live documents. */
export const notePath = (hostName: string) => `host-notes/${hostName}.md`;

const MAX_OVERVIEW_HEADINGS = 15;

/**
 * One Markdown note per SSH host, written by the agent and by the owner in Settings → Hosts.
 *
 * Notes live in HW_DATA_DIR (the agent reaches them only through its two tools), keyed by host
 * id so a renamed host keeps its note. Every save names the revision it started from; a save
 * based on an older revision is refused, so the agent never overwrites the owner's edit (or
 * another chat's) without reading it first.
 */
export class HostNotes {
  private readonly file: JsonFile<{ notes: HostNote[] }>;

  constructor(
    dataDir: string,
    private readonly hosts: NoteHosts,
    /** Every content change, for Live documents. */
    private readonly onChange: (change: DocChange) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.file = new JsonFile(path.join(dataDir, "host-notes.json"), () => ({ notes: [] }));
  }

  /** The note of a host, or null if it never had one. */
  get(hostId: string): HostNote | null {
    return this.file.read().notes.find((n) => n.hostId === hostId) ?? null;
  }

  /** Ids of hosts whose note has content. */
  withContent(): string[] {
    const ids = new Set(this.hosts.list().map((h) => h.id));
    return this.file
      .read()
      .notes.filter((n) => n.content && ids.has(n.hostId))
      .map((n) => n.hostId);
  }

  /**
   * Replaces a host's note. `baseRevision` is the revision the writer last saw (0 for none).
   * Returns the saved note, or the current one (null if none) when nothing changed.
   */
  save(hostId: string, content: string, baseRevision: number, author: NoteAuthor): HostNote | null {
    const hosts = this.hosts.list();
    const host = hosts.find((h) => h.id === hostId);
    if (!host) throw new NoteError("Unknown host.", 404);
    const text = content.replace(/\r\n?/g, "\n").trim();
    if (text.length > LIMITS.hostNoteChars) {
      throw new NoteError(`A host note holds at most ${LIMITS.hostNoteChars} characters (this one has ${text.length}). Keep it to the facts that save searching.`);
    }

    // Read and write without anything in between: one process, synchronous file calls.
    const { notes } = this.file.read();
    const before = notes.find((n) => n.hostId === hostId) ?? null;
    const revision = before?.revision ?? 0;
    if (baseRevision !== revision) {
      const by = before ? ` (${describe(before, this.now())})` : "";
      throw new NoteError(`The note for ${host.name} changed since revision ${baseRevision}: it is at revision ${revision} now${by}.`, 409);
    }
    if ((before?.content ?? "") === text) return before;
    const note: HostNote = {
      hostId,
      content: text,
      revision: revision + 1,
      updatedAt: this.now(),
      updatedBy: author.by,
      ...(author.by === "agent" ? { conversationId: author.conversationId } : {}),
    };
    // Notes of removed hosts go with the next save.
    const existing = new Set(hosts.map((h) => h.id));
    this.file.write({ notes: [...notes.filter((n) => n.hostId !== hostId && existing.has(n.hostId)), note] });
    this.onChange({
      id: crypto.randomUUID(),
      path: notePath(host.name),
      before: before?.content || null,
      after: note.content || null,
      source: author.by === "agent" ? "tool" : "owner",
      tool: author.by === "agent" ? "write_host_note" : undefined,
      conversationId: note.conversationId,
      time: note.updatedAt,
    });
    return note;
  }

  remove(hostId: string): void {
    this.file.update((s) => {
      s.notes = s.notes.filter((n) => n.hostId !== hostId);
    });
  }

  /**
   * Hosts whose note changed after `since` by someone other than this chat's agent, so the
   * agent can be told to read them again.
   */
  changedSince(since: number, conversationId: string): Array<{ host: string; by: "owner" | "another chat" }> {
    const names = new Map(this.hosts.list().map((h) => [h.id, h.name]));
    return this.file
      .read()
      .notes.filter((n) => n.updatedAt > since && names.has(n.hostId) && !(n.updatedBy === "agent" && n.conversationId === conversationId))
      .map((n) => ({ host: names.get(n.hostId)!, by: n.updatedBy === "owner" ? "owner" : "another chat" }));
  }

  /* ---------- the agent's view ---------- */

  /** read_host_note: one host's note, or without a host an overview of all of them. */
  agentRead(name?: string): string {
    const now = this.now();
    if (name === undefined || name.trim() === "") {
      const hosts = this.hosts.list();
      if (hosts.length === 0) return "No hosts are set up, so there are no host notes.";
      const notes = this.file.read().notes;
      const lines = ["Host notes (hints from earlier work; they may be out of date). Read one with read_host_note and its host.", ""];
      for (const h of hosts) {
        const note = notes.find((n) => n.hostId === h.id);
        lines.push(note?.content ? `- ${h.name} (revision ${note.revision}, ${describe(note, now)}): ${outline(note.content)}` : `- ${h.name}: no note yet`);
      }
      return lines.join("\n");
    }
    const host = this.byName(name);
    const note = this.get(host.id);
    if (!note?.content) {
      return `${host.name} has no note yet (revision ${note?.revision ?? 0}). When you find out something worth keeping about it, write one with write_host_note.`;
    }
    return [
      `Note for ${host.name}, revision ${note.revision}, ${describe(note, now)}:`,
      "",
      "--- note ---",
      note.content,
      "--- end of note ---",
      "",
      `A hint, not a fact: the host may have changed since. Check what you rely on before acting on it, and fix the note when it is wrong (write_host_note with revision ${note.revision}, the whole note).`,
    ].join("\n");
  }

  /** write_host_note: replaces the whole note. */
  agentWrite(conversationId: string, name: string, content: string, revision: number): string {
    const host = this.byName(name);
    let note: HostNote | null;
    try {
      note = this.save(host.id, content, revision, { by: "agent", conversationId });
    } catch (err) {
      if (err instanceof NoteError && err.status === 409) {
        throw new NoteError(`${err.message} Read it again with read_host_note and merge your change into it.`, 409);
      }
      throw err;
    }
    if (!note || note.revision === revision) return `The note for ${host.name} already says exactly that (revision ${revision}).`;
    return `Saved the note for ${host.name} (revision ${note.revision}). The owner sees it in Settings → Hosts.`;
  }

  private byName(name: string): HostInfo {
    const hosts = this.hosts.list();
    const host = hosts.find((h) => h.name === name.trim().toLowerCase());
    if (!host) {
      throw new NoteError(`Unknown host "${name}". Hosts: ${hosts.map((h) => h.name).join(", ") || "none"}.`);
    }
    return host;
  }
}

/** "written by the agent 2 days ago" */
function describe(note: HostNote, now: number): string {
  return `${note.updatedBy === "owner" ? "edited by the owner" : "written by the agent"} ${ago(now - note.updatedAt)}`;
}

function ago(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} days ago`;
}

/** The headings of a note, or its first line when it has none. */
export function outline(content: string): string {
  const headings = content
    .split("\n")
    .map((l) => /^#{1,6}\s+(.+)$/.exec(l.trim())?.[1]?.trim())
    .filter((h): h is string => Boolean(h));
  if (headings.length === 0) {
    const first = content.split("\n").find((l) => l.trim())?.trim() ?? "";
    return first.length > 100 ? `${first.slice(0, 97)}...` : first;
  }
  const shown = headings.slice(0, MAX_OVERVIEW_HEADINGS).join(" · ");
  return headings.length > MAX_OVERVIEW_HEADINGS ? `${shown} · (${headings.length - MAX_OVERVIEW_HEADINGS} more)` : shown;
}

/* ---------- the agent's tools ---------- */

const READ_DESCRIPTION = `Read the note HomeWarden keeps for an SSH host: what runs there (containers, LXC/VM IDs, services), paths, how to update or restart things, quirks. You and the owner both write these notes. Without a host you get an overview: every host with the headings of its note, to find where a service runs. Notes are hints from earlier work and can be out of date; check before relying on them.`;

const WRITE_DESCRIPTION = `Replace the note for an SSH host with new Markdown content (the whole note, at most ${LIMITS.hostNoteChars} characters). Pass the revision you read with read_host_note (0 when the host has no note); if the note changed since, the write is refused and you read it again. Keep it short and factual, one "## " section per service or guest, e.g. "## CT 105 – Paperless": where it runs, config path, how to update. Never put secrets or passwords in a note; the owner reads and edits it in the dashboard.`;

/** The host note tools for one chat's agent. */
export function hostNoteTools(notes: HostNotes, conversationId: string): AgentTool[] {
  return [
    tool(
      "read_host_note",
      READ_DESCRIPTION,
      { host: z.string().optional().describe("SSH host name from your host list; omit for an overview of all notes.") },
      async (args) => guarded(NoteError, () => notes.agentRead(args.host)),
    ),
    tool(
      "write_host_note",
      WRITE_DESCRIPTION,
      {
        host: z.string().describe("SSH host name from your host list."),
        content: z.string().describe("The whole note in Markdown. Empty clears it."),
        revision: z.number().int().min(0).describe("Revision you read the note at; 0 if it had none."),
      },
      async (args) => guarded(NoteError, () => notes.agentWrite(conversationId, args.host, args.content, args.revision)),
    ),
  ];
}
