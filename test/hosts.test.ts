import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  fingerprintOf,
  HostInputSchema,
  Hosts,
  hostSetup,
  hostsPrompt,
  parseKeyscan,
  renderKnownHosts,
  renderSshConfig,
  setupCommands,
  setupScript,
} from "../src/server/hosts.js";

// Generated with ssh-keygen; the fingerprint is what `ssh-keygen -lf` prints for it.
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIUJJ5nKlogiHt3EjMAwU76YhQtD6zxEjDVgMoQZN1Iy";
const KEY_FP = "SHA256:hk4d4dGs0zpmYpmuwfjOhuxvIIpF+sh5SSkcWysaJQw";
const AGENT_KEY = `${KEY} homewarden@admin`;
const paths = { key: "/var/lib/homewarden/ssh/id_ed25519", config: "/var/lib/homewarden/ssh/config", knownHosts: "/var/lib/homewarden/ssh/known_hosts" };

describe("fingerprintOf", () => {
  it("matches ssh-keygen", () => {
    expect(fingerprintOf(KEY)).toBe(KEY_FP);
    expect(fingerprintOf(`${KEY} with comment`)).toBe(KEY_FP);
  });

  it("rejects malformed keys and type mismatches", () => {
    expect(fingerprintOf("ssh-ed25519 not*base64")).toBeNull();
    expect(fingerprintOf(KEY.replace("ssh-ed25519", "ssh-rsa"))).toBeNull();
    expect(fingerprintOf("")).toBeNull();
  });
});

describe("parseKeyscan", () => {
  it("takes the ed25519 key and ignores comments", () => {
    const out = `# 192.168.1.10:22 SSH-2.0-OpenSSH_10.0\n[192.168.1.10]:2222 ${KEY}\n`;
    expect(parseKeyscan(out)).toBe(KEY);
    expect(parseKeyscan("# nothing\n")).toBeNull();
  });
});

describe("HostInputSchema", () => {
  it("applies defaults", () => {
    expect(HostInputSchema.parse({ name: "Pve1", address: "192.168.1.10" })).toEqual({
      kind: "linux",
      name: "pve1",
      address: "192.168.1.10",
      port: 22,
      user: "root",
      sudo: true,
      ctid: null,
      description: "",
    });
  });

  it("requires a container ID for an LXC and drops fields other types don't use", () => {
    expect(HostInputSchema.safeParse({ kind: "lxc", name: "web", address: "192.168.1.5" }).success).toBe(false);
    expect(HostInputSchema.parse({ kind: "lxc", name: "web", address: "192.168.1.5", ctid: 105 }).ctid).toBe(105);
    expect(HostInputSchema.parse({ kind: "linux", name: "web", address: "x", ctid: 105 }).ctid).toBeNull();
    expect(HostInputSchema.parse({ kind: "haos", name: "ha", address: "x", user: "hassio", sudo: true }).sudo).toBe(false);
    expect(HostInputSchema.safeParse({ kind: "windows", name: "w", address: "x" }).success).toBe(false);
  });

  it("logs in to Unraid as root, the only user with a shell there", () => {
    const h = HostInputSchema.parse({ kind: "unraid", name: "tower", address: "192.168.1.30", user: "admin", sudo: true, ctid: 105 });
    expect(h).toMatchObject({ user: "root", sudo: false, ctid: null });
  });

  it("rejects values that could break the ssh_config file", () => {
    for (const bad of [
      { name: "a b", address: "x" },
      { name: "a\nProxyCommand sh", address: "x" },
      { name: "ok", address: "10.0.0.1 -oProxyCommand=x" },
      { name: "ok", address: "-oProxyCommand=x" },
      { name: "ok", address: "x", user: "root;id" },
    ]) {
      expect(HostInputSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("ssh files", () => {
  it("renders config only for managed aliases, with strict host key checking", () => {
    const cfg = renderSshConfig([{ name: "pve1", address: "192.168.1.10", port: 22, user: "root" }], paths);
    expect(cfg).toContain("Host pve1\n  HostName 192.168.1.10\n  Port 22\n  User root\n  HostKeyAlias pve1");
    expect(cfg).toContain("Host pve1\n  IdentityFile");
    expect(cfg).toContain("StrictHostKeyChecking yes");
    expect(cfg).not.toMatch(/^Host \*$/m);
    expect(renderSshConfig([], paths)).not.toContain("IdentityFile");
  });

  it("pins only verified hosts under their alias", () => {
    expect(renderKnownHosts([{ name: "pve1", hostKey: KEY }, { name: "new", hostKey: null }])).toBe(`pve1 ${KEY}\n`);
  });
});

describe("setup commands", () => {
  it("installs the key for root without user or sudo changes", () => {
    const script = setupScript({ user: "root", sudo: true }, AGENT_KEY);
    expect(script).toContain(`K="${AGENT_KEY}"`);
    expect(script).toContain("H=/root");
    expect(script).not.toContain("useradd");
    expect(script).not.toContain("sudoers");
  });

  it("creates a user and optional sudo rights otherwise", () => {
    const withSudo = setupScript({ user: "homewarden", sudo: true }, AGENT_KEY);
    expect(withSudo).toContain("useradd -m");
    expect(withSudo).toContain("NOPASSWD: ALL");
    expect(setupScript({ user: "homewarden", sudo: false }, AGENT_KEY)).not.toContain("sudoers");
  });

  it("wraps the script for the host and for pct exec", () => {
    const { command, pctCommand } = setupCommands({ user: "root", sudo: false, ctid: 105 }, AGENT_KEY);
    expect(command.startsWith("sh -c '\n")).toBe(true);
    expect(command.endsWith("\n'")).toBe(true);
    expect(pctCommand?.startsWith("pct exec 105 -- sh -c '\n")).toBe(true);
    expect(command.slice(7, -2)).not.toContain("'");
    expect(setupCommands({ user: "root", sudo: false, ctid: null }, AGENT_KEY).pctCommand).toBeNull();
  });

  it("installs a missing OpenSSH server and refuses to run in the Home Assistant terminal add-on", () => {
    const script = setupScript({ user: "root", sudo: false }, AGENT_KEY);
    expect(script).toContain("apt-get install -y -qq openssh-server");
    expect(script).toContain("apk add -q openssh");
    // The guard comes before anything that changes the system.
    expect(script.indexOf("SUPERVISOR_TOKEN")).toBeLessThan(script.indexOf("apt-get"));
    expect(script.indexOf("SUPERVISOR_TOKEN")).toBeLessThan(script.indexOf("authorized_keys"));
  });

  it("refuses to run on Unraid, where the key would be lost on reboot", () => {
    const script = setupScript({ user: "root", sudo: false }, AGENT_KEY);
    expect(script).toContain("/etc/unraid-version");
    expect(script.indexOf("/etc/unraid-version")).toBeLessThan(script.indexOf("apt-get"));
    expect(script.indexOf("/etc/unraid-version")).toBeLessThan(script.indexOf("authorized_keys"));
  });
});

describe("hostSetup", () => {
  const base = { name: "box", user: "root", sudo: false, ctid: null, port: 22 };
  const allCode = (setup: ReturnType<typeof hostSetup>) => setup.steps.flatMap((s) => s.blocks.map((b) => b.code)).join("\n");

  it("gives an LXC the pct command first", () => {
    const setup = hostSetup({ ...base, kind: "lxc", ctid: 105 }, AGENT_KEY);
    expect(setup.steps[0].blocks.map((b) => b.label)).toEqual(["On the Proxmox host", "Inside CT 105"]);
    expect(setup.steps[0].blocks[0].code.startsWith("pct exec 105 -- sh -c '")).toBe(true);
    expect(setup.fingerprintCommand).toBeNull();
  });

  it("gives Linux and Proxmox hosts the plain command", () => {
    for (const kind of ["linux", "proxmox"] as const) {
      const setup = hostSetup({ ...base, kind }, AGENT_KEY);
      expect(setup.steps).toHaveLength(1);
      expect(allCode(setup).startsWith("sh -c '")).toBe(true);
    }
  });

  it("sets up Home Assistant OS through the SSH add-on, without a shell script", () => {
    const setup = hostSetup({ ...base, kind: "haos", user: "hassio", port: 2222 }, AGENT_KEY);
    const code = allCode(setup);
    expect(code).toContain(`ssh:\n  username: hassio\n  password: ""\n  authorized_keys:\n    - ${AGENT_KEY}`);
    expect(code).toContain(`authorized_keys:\n  - ${AGENT_KEY}\npassword: ""`);
    expect(code).not.toContain("sh -c");
    expect(setup.steps.map((s) => s.body).join(" ")).toContain("SSH port to 2222");
    expect(setup.fingerprintCommand).toContain("ssh-keygen -lf");
  });

  it("uses hassio for the Advanced add-on when the login user is still root", () => {
    const setup = hostSetup({ ...base, kind: "haos" }, AGENT_KEY);
    expect(setup.steps[1].blocks[0].code).toContain("username: hassio");
  });

  it("sets up Unraid: turn on SSH, then store the key on the flash drive", () => {
    const setup = hostSetup({ ...base, kind: "unraid" }, AGENT_KEY);
    expect(setup.steps.map((s) => s.title)).toEqual(["Turn on SSH", "Install the agent's key"]);
    expect(setup.steps[0].blocks).toEqual([]);
    expect(setup.steps[0].body).toContain("Management Access");
    const code = allCode(setup);
    expect(code.startsWith("sh -c '\n")).toBe(true);
    expect(code.slice(7, -2)).not.toContain("'");
    expect(code).toContain(`K="${AGENT_KEY}"`);
    expect(code).toContain("P=/boot/config/ssh/root\n");
    expect(code).toContain('echo "$K" >> "$P/authorized_keys"');
    // Only Unraid, and nothing installed: it has no package manager.
    expect(code.indexOf("/etc/unraid-version")).toBeLessThan(code.indexOf("authorized_keys"));
    expect(code).not.toContain("apt-get");
    expect(code).not.toContain("useradd");
    expect(code).toContain("Host key fingerprint");
    expect(setup.fingerprintCommand).toBeNull();
  });

  it("gives other devices an authorized_keys line for the login user", () => {
    const setup = hostSetup({ ...base, kind: "other", user: "admin" }, AGENT_KEY);
    expect(setup.steps[0].blocks[0].label).toBe("As admin on box");
    expect(setup.steps[0].blocks[0].code).toContain(`echo "${AGENT_KEY}" >> ~/.ssh/authorized_keys`);
  });
});

describe("hostsPrompt", () => {
  const base = { kind: "linux" as const, port: 22, sudo: true, ctid: null, description: "", hostKey: KEY };
  it("lists verified hosts with their type and names the unfinished ones", () => {
    const text = hostsPrompt([
      { ...base, kind: "lxc", name: "pihole", address: "192.168.1.5", user: "root", ctid: 105, description: "DNS\nfilter" },
      { ...base, name: "web", address: "10.0.0.5", user: "homewarden", port: 2222 },
      { ...base, kind: "haos", name: "ha", address: "192.168.2.2", user: "hassio", sudo: false },
      { ...base, kind: "unraid", name: "tower", address: "192.168.1.30", user: "root", sudo: false },
      { ...base, name: "pending", address: "10.0.0.6", user: "root", hostKey: null },
    ]);
    expect(text).toContain("- pihole: root@192.168.1.5 (Proxmox LXC 105) — DNS filter");
    expect(text).toContain("- web: homewarden@10.0.0.5:2222 (Linux, passwordless sudo)");
    expect(text).toMatch(/^- ha: hassio@192\.168\.2\.2 \(Home Assistant OS via the SSH add-on: .*`ha` CLI.*\)$/m);
    expect(text).toMatch(/^- tower: root@192\.168\.1\.30 \(Unraid: .*\/mnt\/user.*\)$/m);
    expect(text).toContain("not set up yet (connections will fail until the owner finishes setup): pending.");
  });

  it("tells the agent where hosts are added when there are none", () => {
    expect(hostsPrompt([])).toContain("Settings → Hosts");
  });
});

describe("Hosts store", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const freshDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-hosts-"));
    dirs.push(dir);
    return dir;
  };
  const fresh = () => new Hosts(freshDir());
  const input = (over: object = {}) => HostInputSchema.parse({ name: "pve1", address: "192.168.1.10", ...over });

  it("writes ssh files on change and bumps the version", () => {
    const hosts = fresh();
    const v = hosts.version;
    hosts.create(input());
    expect(hosts.version).toBe(v + 1);
    expect(fs.readFileSync(hosts.paths.config, "utf8")).toContain("Host pve1");
    expect(() => hosts.create(input())).toThrow(/already exists/);
  });

  it("drops trust when the address changes and refuses unscanned trust", async () => {
    const hosts = fresh();
    const host = hosts.create(input());
    await expect(hosts.trust(host.id, KEY_FP)).rejects.toThrow(/Check the host again/);
    const moved = hosts.update(host.id, input({ address: "192.168.1.11" }));
    expect(moved.fingerprint).toBeNull();
    hosts.remove(host.id);
    expect(hosts.list()).toEqual([]);
  });

  it("treats hosts saved before types existed as Linux, or LXC with a container ID", () => {
    const dir = freshDir();
    const legacy = (name: string, ctid: number | null) => ({
      id: crypto.randomUUID(),
      name,
      address: "10.0.0.1",
      port: 22,
      user: "root",
      sudo: true,
      ctid,
      description: "",
      fingerprint: null,
      verifiedAt: null,
      createdAt: 1,
      hostKey: null,
    });
    fs.writeFileSync(path.join(dir, "hosts.json"), JSON.stringify({ hosts: [legacy("a", null), legacy("b", 105)] }));
    expect(new Hosts(dir).list().map((h) => h.kind)).toEqual(["linux", "lxc"]);
  });

  it("does not hand out setup commands without a key", () => {
    const hosts = fresh();
    const host = hosts.create(input());
    expect(() => hosts.setup(host.id)).toThrow(/no SSH key/);
  });
});
