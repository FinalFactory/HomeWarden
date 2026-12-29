import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SecretError, SecretVault, type SecretHosts } from "../src/server/agent/secrets.js";
import { Hub, migrateState } from "../src/server/hub.js";
import type { JsonLines } from "../src/server/store.js";
import type { AgentSettings, ChatItem } from "../src/shared/protocol.js";

const settings: AgentSettings = {
  worker: { model: "claude-opus-5-5", effort: "high" },
  checker: { model: "claude-opus-5-5", effort: "medium" },
  autoApprove: "mid",
};
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const VALUE = "sk-live-0123456789abcdef";

const dirs: string[] = [];
const hubs: Hub[] = [];
afterEach(() => {
  // Write pending state now, so no debounced save lands in a deleted directory.
  for (const h of hubs.splice(0)) h.flush();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Call {
  host: string;
  command: string;
  stdin?: string;
}

function setup(opts: { ttlMs?: number; requestTimeoutMs?: number; remoteFile?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-sec-"));
  dirs.push(dir);
  const dataDir = path.join(dir, "data");
  const files = path.join(dir, "files");
  fs.mkdirSync(dataDir);
  fs.mkdirSync(files);
  const hub = new Hub(dataDir, settings);
  hubs.push(hub);
  hub.ensure(A, "a");
  hub.ensure(B, "b");
  const audit: Record<string, unknown>[] = [];
  const calls: Call[] = [];
  const hosts: SecretHosts = {
    info: (name) => (name === "pve1" ? { user: "root", sudo: false } : name === "web" ? { user: "admin", sudo: true } : null),
    run: async (host, command, stdin) => {
      calls.push({ host, command, stdin });
      return command.includes("cat -- ") ? (opts.remoteFile ?? "") : "";
    },
  };
  const make = () =>
    new SecretVault(hub, { append: (e: Record<string, unknown>) => audit.push(e) } as unknown as JsonLines, {
      dataDir,
      isProtected: (p) => path.resolve(p).startsWith(dataDir + path.sep),
      requestTimeoutMs: opts.requestTimeoutMs ?? 60_000,
      ttlMs: opts.ttlMs ?? 60_000,
      hosts,
    });
  const vault = make();
  const cards = (id = A): ChatItem[] => hub.history(id).filter((m) => m.role === "secret");
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return { hub, vault, make, audit, calls, files, dataDir, cards, tick };
}

describe("SecretVault: getting secrets", () => {
  it("stores a secret from the owner without the value ever reaching chat, audit or the agent", () => {
    const { hub, vault, audit, cards, dataDir } = setup();
    expect(vault.provide(A, "frigate_api", `  ${VALUE}\n`)).toBe(true);

    expect(cards()[0].secret).toMatchObject({ name: "frigate_api", from: "owner", state: "held", placements: [] });
    const note = vault.takeNote(A)!;
    expect(note).toContain("frigate_api");
    expect(note).toContain("place_secret");
    expect(vault.takeNote(A)).toBeNull();
    hub.flush();
    for (const text of [JSON.stringify(hub.history(A)), JSON.stringify(audit), note, fs.readFileSync(path.join(dataDir, "state.json"), "utf8")]) {
      expect(text).not.toContain(VALUE);
    }
  });

  it("refuses bad names and values that are too short to hide reliably", () => {
    const { vault } = setup();
    expect(vault.provide(A, "1bad", VALUE)).toBe(false);
    expect(vault.provide(A, "ok", "short")).toBe(false);
  });

  it("asks the owner with a card and tells the agent only the name", async () => {
    const { hub, vault, cards, tick } = setup();
    const pending = vault.request(A, "ha_token", "Long-lived token for the HA REST sensor", new AbortController().signal);
    await tick();
    const card = cards()[0];
    expect(card.secret).toMatchObject({ name: "ha_token", from: "agent", state: "requested", reason: "Long-lived token for the HA REST sensor" });
    expect(hub.statusOf(A)).toBe("waiting-answer");

    // Another chat, a wrong id or a wrong name cannot answer it.
    expect(vault.provide(B, "ha_token", VALUE, card.id)).toBe(false);
    expect(vault.provide(A, "ha_token", VALUE, "nope")).toBe(false);
    expect(vault.provide(A, "ha_token", VALUE, card.id)).toBe(true);

    const result = await pending;
    expect(result).toContain("ha_token");
    expect(result).not.toContain(VALUE);
    expect(cards()[0].secret?.state).toBe("held");
    expect(cards()).toHaveLength(1);
    expect(hub.statusOf(A)).toBe("working");
    expect(vault.takeNote(A)).toBeNull(); // the tool result already told the agent
  });

  it("lets the key button answer an open request with the same name", async () => {
    const { vault, cards, tick } = setup();
    const pending = vault.request(A, "ha_token", "for HA", new AbortController().signal);
    await tick();
    expect(vault.provide(A, "ha_token", VALUE)).toBe(true);
    expect(await pending).toContain("stored");
    expect(cards()).toHaveLength(1);
    expect(cards()[0].secret?.state).toBe("held");
  });

  it("answers at once when the secret is already held", async () => {
    const { vault, cards } = setup();
    vault.provide(A, "ha_token", VALUE);
    expect(await vault.request(A, "ha_token", "again", new AbortController().signal)).toContain("already");
    expect(cards()).toHaveLength(1);
  });

  it("tells the agent when the owner skips, the request expires or the turn stops", async () => {
    const { vault, cards, tick } = setup({ requestTimeoutMs: 30 });
    const skipped = vault.request(A, "a_key", "x", new AbortController().signal);
    await tick();
    expect(vault.skip(A, cards()[0].id)).toBe(true);
    expect(await skipped).toMatch(/did not provide/i);
    expect(cards()[0].secret?.state).toBe("skipped");

    expect(await vault.request(A, "b_key", "x", new AbortController().signal)).toMatch(/did not provide/i);
    expect(cards()[1].secret?.state).toBe("expired");

    const ac = new AbortController();
    const aborted = vault.request(A, "c_key", "x", ac.signal);
    await tick();
    ac.abort();
    await aborted;
    expect(cards()[2].secret?.state).toBe("cancelled");
  });

  it("forgets a value when asked, when replaced, after its time limit and when the chat is deleted", async () => {
    const { vault, cards, files } = setup({ ttlMs: 30 });
    const file = path.join(files, "t.txt");
    vault.provide(A, "one", VALUE);
    vault.forget(A, cards()[0].id);
    expect(cards()[0].secret?.state).toBe("forgotten");
    await expect(vault.place(A, { secret: "one", path: file, content: "{{secret:one}}" })).rejects.toThrow(SecretError);

    vault.provide(A, "two", VALUE);
    vault.provide(A, "two", `${VALUE}-new`);
    expect(cards().map((c) => c.secret?.state)).toEqual(["forgotten", "replaced", "held"]);

    await new Promise((r) => setTimeout(r, 60));
    expect(cards()[2].secret?.state).toBe("expired");

    vault.provide(B, "three", VALUE);
    vault.drop(B);
    expect(vault.findIn({ x: VALUE })).toBeNull();
  });

  it("closes secret cards that were open or held when the server stopped", () => {
    const card = (state: "requested" | "held"): ChatItem => ({
      id: state,
      role: "secret",
      text: "",
      time: 1,
      secret: { name: "k", from: "agent", state, placements: [], expiresAt: 5 },
    });
    const state = migrateState({ version: 2, conversations: [{ id: A, title: "a", createdAt: 1, updatedAt: 1, agentSessionId: null, usage: {}, chat: [card("requested"), card("held")] }], docs: [], checks: [] } as never);
    expect(state.conversations[0].chat.map((m) => m.secret?.state)).toEqual(["cancelled", "expired"]);
  });
});

describe("SecretVault: placing secrets", () => {
  it("writes a whole file from a template, creating it private", async () => {
    const { vault, files, cards } = setup();
    vault.provide(A, "frigate_api", VALUE);
    const file = path.join(files, "frigate.env");
    const result = await vault.place(A, { secret: "frigate_api", path: file, content: "FRIGATE_API_KEY={{secret:frigate_api}}\n" });

    expect(fs.readFileSync(file, "utf8")).toBe(`FRIGATE_API_KEY=${VALUE}\n`);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(result).not.toContain(VALUE);
    expect(cards()[0].secret?.placements.map((p) => p.target)).toEqual([file]);
  });

  it("appends to a file and fills placeholders inside an existing one", async () => {
    const { vault, files } = setup();
    vault.provide(A, "k", VALUE);
    const env = path.join(files, "app.env");
    fs.writeFileSync(env, "A=1\n");
    await vault.place(A, { secret: "k", path: env, content: "KEY={{secret:k}}\n", append: true });
    expect(fs.readFileSync(env, "utf8")).toBe(`A=1\nKEY=${VALUE}\n`);

    const cfg = path.join(files, "config.yml");
    fs.writeFileSync(cfg, "api:\n  key: {{secret:k}}\n  again: {{secret:k}}\n");
    await vault.place(A, { secret: "k", path: cfg });
    expect(fs.readFileSync(cfg, "utf8")).toBe(`api:\n  key: ${VALUE}\n  again: ${VALUE}\n`);
  });

  it("refuses unclear or unsafe placements", async () => {
    const { vault, files, dataDir } = setup();
    vault.provide(A, "k", VALUE);
    const file = path.join(files, "x.txt");
    fs.writeFileSync(file, "no placeholder here\n");
    const bad = [
      { secret: "missing", path: file, content: "{{secret:missing}}" },
      { secret: "k", path: "relative/x.txt", content: "{{secret:k}}" },
      { secret: "k", path: file, content: "no placeholder" },
      { secret: "k", path: file },
      { secret: "k", path: path.join(dataDir, "sessions.json"), content: "{{secret:k}}" },
      { secret: "k", path: path.join(files, "nope", "x"), content: "{{secret:k}}" },
    ];
    for (const args of bad) await expect(vault.place(A, args), JSON.stringify(args)).rejects.toThrow(SecretError);
    // Secrets of one chat are not usable from another.
    await expect(vault.place(B, { secret: "k", path: path.join(files, "y"), content: "{{secret:k}}" })).rejects.toThrow(SecretError);
  });

  it("refuses files git would commit, allows ignored ones", async () => {
    const { vault, files } = setup();
    vault.provide(A, "k", VALUE);
    execFileSync("git", ["init", "-q", files]);
    fs.writeFileSync(path.join(files, ".gitignore"), "secrets.yaml\n");
    await expect(vault.place(A, { secret: "k", path: path.join(files, "config.yaml"), content: "{{secret:k}}" })).rejects.toThrow(/git/);
    await vault.place(A, { secret: "k", path: path.join(files, "secrets.yaml"), content: "token: {{secret:k}}\n" });

    // Tracked files are committed even when .gitignore lists them.
    const tracked = path.join(files, "tracked.env");
    fs.writeFileSync(tracked, "K={{secret:k}}\n");
    execFileSync("git", ["-C", files, "add", "-f", "tracked.env"]);
    fs.appendFileSync(path.join(files, ".gitignore"), "tracked.env\n");
    await expect(vault.place(A, { secret: "k", path: tracked })).rejects.toThrow(/git/);
  });

  it("refuses links, so the approved path is the file that gets the secret", async () => {
    const { vault, files } = setup();
    vault.provide(A, "k", VALUE);
    const real = path.join(files, "real.txt");
    fs.writeFileSync(real, "x={{secret:k}}\n");
    fs.linkSync(real, path.join(files, "hard.txt"));
    await expect(vault.place(A, { secret: "k", path: path.join(files, "hard.txt") })).rejects.toThrow(/hard links/);
    if (process.platform !== "win32") {
      const other = path.join(files, "other.txt");
      fs.writeFileSync(other, "y={{secret:k}}\n");
      fs.symlinkSync(other, path.join(files, "soft.txt"));
      await expect(vault.place(A, { secret: "k", path: path.join(files, "soft.txt") })).rejects.toThrow(/symbolic link/);
    }
  });

  it.skipIf(process.platform === "win32")("keeps an existing file's mode when it fills it, and leaves no temp file", async () => {
    const { vault, files } = setup();
    vault.provide(A, "k", VALUE);
    const cfg = path.join(files, "cfg.yml");
    fs.writeFileSync(cfg, "key: {{secret:k}}\n");
    fs.chmodSync(cfg, 0o640);
    const result = await vault.place(A, { secret: "k", path: cfg });
    expect(fs.statSync(cfg).mode & 0o777).toBe(0o640);
    expect(result).toMatch(/chmod 600/);
    expect(fs.readdirSync(files)).toEqual(["cfg.yml"]);
  });

  it("writes on SSH hosts through stdin, with sudo for non-root users", async () => {
    const { vault, calls } = setup({ remoteFile: "key: {{secret:k}}\n" });
    vault.provide(A, "k", VALUE);
    await vault.place(A, { secret: "k", host: "pve1", path: "/opt/app/.env", content: "KEY={{secret:k}}\n" });
    await vault.place(A, { secret: "k", host: "web", path: "/etc/app/it's.yml" });

    expect(calls[0]).toEqual({ host: "pve1", command: `sh -c 'umask 077; cat > "$1"' sh '/opt/app/.env'`, stdin: `KEY=${VALUE}\n` });
    expect(calls[1]).toEqual({ host: "web", command: `sudo -n cat -- '/etc/app/it'\\''s.yml'` });
    expect(calls[2]).toEqual({ host: "web", command: `sudo -n sh -c 'umask 077; cat > "$1"' sh '/etc/app/it'\\''s.yml'`, stdin: `key: ${VALUE}\n` });
    for (const c of calls) expect(c.command).not.toContain(VALUE);

    await expect(vault.place(A, { secret: "k", host: "unknown", path: "/x", content: "{{secret:k}}" })).rejects.toThrow(/host/);
  });

  it("seals what it wrote, persistently, until the owner unseals it", async () => {
    const { vault, make, files } = setup();
    vault.provide(A, "k", VALUE);
    const file = path.join(files, "t.env");
    await vault.place(A, { secret: "k", path: file, content: "{{secret:k}}" });
    await vault.place(A, { secret: "k", host: "pve1", path: "/opt/app/.env", content: "{{secret:k}}" });

    const again = make();
    expect(again.sealedPaths().sort()).toEqual([file, "/opt/app/.env"].sort());
    expect(again.listSealed().map((s) => s.target)).toContain("pve1:/opt/app/.env");
    expect(again.isSealed(file)).toBe(true);
    expect(again.isSealed(path.join(files, "other.env"))).toBe(false);
    expect(again.unseal("pve1:/opt/app/.env")).toBe(true);
    expect(again.sealedPaths()).toEqual([file]);
  });
});

describe("SecretVault: keeping values away from the agent", () => {
  it("hides held values anywhere in a tool result and counts it on the card", () => {
    const { vault, cards } = setup();
    vault.provide(A, "k", VALUE);
    const output = { stdout: `line\nKEY=${VALUE}\n`, nested: [{ text: VALUE }], n: 3 };
    const { value, names } = vault.redact(output);
    expect(JSON.stringify(value)).not.toContain(VALUE);
    expect(JSON.stringify(value)).toContain("[secret k hidden by HomeWarden]");
    expect(names).toEqual(["k"]);
    vault.noteRedaction(names);
    expect(cards()[0].secret?.redactions).toBe(1);

    const clean = { stdout: "nothing" };
    expect(vault.redact(clean).value).toBe(clean);
    expect(vault.findIn({ command: `echo ${VALUE}` })).toBe("k");
    expect(vault.findIn({ command: "echo hi" })).toBeNull();
  });

  it("hides values in live documents", () => {
    const { vault } = setup();
    vault.provide(A, "k", VALUE);
    const doc = vault.redactDoc({ id: "d", path: "/x", before: null, after: `k=${VALUE}`, source: "filesystem", time: 1 });
    expect(doc.after).toBe("k=[secret k hidden by HomeWarden]");
  });
});
