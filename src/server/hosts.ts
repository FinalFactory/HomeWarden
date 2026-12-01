import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { HOST_KINDS, HOST_PATTERNS, type HostInfo, type HostKind, type HostSetup, type SetupStep } from "../shared/protocol.js";
import { ensurePrivateDir, JsonFile, writePrivateFile } from "./store.js";

const exec = promisify(execFile);
const REMOTE_TIMEOUT_MS = 30_000;
const REMOTE_MAX_OUTPUT = 2 * 1024 * 1024;

/**
 * Machines the agent may reach over SSH.
 *
 * HomeWarden owns one ed25519 key and writes an ssh_config plus a known_hosts file into
 * HW_DATA_DIR/ssh (off limits to the agent). A root-owned drop-in in /etc/ssh/ssh_config.d
 * includes that file for the service user (set up by install.sh). Host keys are pinned after the
 * owner compares the fingerprint, and StrictHostKeyChecking stays on, so the agent can
 * never silently trust a new or changed machine.
 */

/** Kinds set up with the shell script (they run a normal OpenSSH server). */
const SCRIPT_KINDS: ReadonlySet<HostKind> = new Set(["linux", "proxmox", "lxc"]);

export const HostInputSchema = z
  .object({
  kind: z.enum(HOST_KINDS).default("linux"),
  name: z.string().trim().toLowerCase().regex(HOST_PATTERNS.name, "Name: lowercase letters, digits and dashes."),
  address: z.string().trim().regex(HOST_PATTERNS.address, "Address: a hostname or IP address."),
  port: z.coerce.number().int().min(1).max(65535).default(22),
  user: z.string().trim().regex(HOST_PATTERNS.user, "User: a Linux user name.").default("root"),
  sudo: z.boolean().default(true),
  ctid: z.coerce.number().int().min(100).max(999_999_999).nullable().default(null),
  description: z.string().trim().max(500).default(""),
  })
  .transform((h, ctx) => {
    if (h.kind === "lxc" && h.ctid === null) {
      ctx.addIssue({ code: "custom", path: ["ctid"], message: "Proxmox LXC: enter the container ID." });
      return z.NEVER;
    }
    // A container ID only means something for an LXC; sudo only for hosts the script sets up.
    // Unraid accounts other than root have no shell.
    return {
      ...h,
      user: h.kind === "unraid" ? "root" : h.user,
      ctid: h.kind === "lxc" ? h.ctid : null,
      sudo: SCRIPT_KINDS.has(h.kind) ? h.sudo : false,
    };
  });
export type HostInput = z.infer<typeof HostInputSchema>;

interface HostRecord extends HostInfo {
  /** Pinned public host key, "ssh-ed25519 AAAA...". */
  hostKey: string | null;
}

export class HostError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface SshPaths {
  key: string;
  config: string;
  knownHosts: string;
}

const PENDING_TTL_MS = 10 * 60_000;
const SUDOERS_FILE = "/etc/sudoers.d/homewarden-agent";

export class Hosts {
  private readonly file: JsonFile<{ hosts: HostRecord[] }>;
  readonly paths: SshPaths;
  private readonly pending = new Map<string, { hostKey: string; fingerprint: string; at: number }>();
  private pubKey: string | null = null;
  private changes = 0;

  constructor(dataDir: string) {
    const dir = path.join(dataDir, "ssh");
    ensurePrivateDir(dir);
    this.file = new JsonFile(path.join(dataDir, "hosts.json"), () => ({ hosts: [] }));
    this.paths = { key: path.join(dir, "id_ed25519"), config: path.join(dir, "config"), knownHosts: path.join(dir, "known_hosts") };
  }

  /** Creates the agent key if needed and (re)writes the ssh files. */
  async init(): Promise<void> {
    try {
      if (!fs.existsSync(this.paths.key)) {
        const comment = `homewarden@${os.hostname().replace(/[^A-Za-z0-9.-]/g, "") || "host"}`;
        await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", this.paths.key], { timeout: 15_000 });
      }
      const pub = fs.readFileSync(`${this.paths.key}.pub`, "utf8").trim();
      this.pubKey = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( [A-Za-z0-9@._-]+)?$/.test(pub) ? pub : null;
    } catch (err) {
      console.warn(`[hosts] no SSH key (is openssh-client installed?): ${(err as Error).message}`);
    }
    this.writeFiles(this.records());
  }

  /** Bumped on every change so the worker can tell the agent about new hosts. */
  get version(): number {
    return this.changes;
  }

  publicKey(): string | null {
    return this.pubKey;
  }

  list(): HostInfo[] {
    return this.records().map(toInfo);
  }

  create(input: HostInput): HostInfo {
    const records = this.records();
    if (records.some((h) => h.name === input.name)) throw new HostError(`A host named "${input.name}" already exists.`);
    const record: HostRecord = {
      ...input,
      id: crypto.randomUUID(),
      fingerprint: null,
      verifiedAt: null,
      createdAt: Date.now(),
      hostKey: null,
    };
    this.save([...records, record]);
    return toInfo(record);
  }

  update(id: string, input: HostInput): HostInfo {
    const records = this.records();
    const current = records.find((h) => h.id === id);
    if (!current) throw new HostError("Unknown host.", 404);
    if (records.some((h) => h.id !== id && h.name === input.name)) throw new HostError(`A host named "${input.name}" already exists.`);
    const moved = current.address !== input.address || current.port !== input.port;
    const next: HostRecord = {
      ...current,
      ...input,
      // A different address or port is a different machine as far as trust goes.
      ...(moved ? { hostKey: null, fingerprint: null, verifiedAt: null } : {}),
    };
    this.save(records.map((h) => (h.id === id ? next : h)));
    return toInfo(next);
  }

  remove(id: string): void {
    const records = this.records();
    if (!records.some((h) => h.id === id)) throw new HostError("Unknown host.", 404);
    this.pending.delete(id);
    this.save(records.filter((h) => h.id !== id));
  }

  setup(id: string): HostSetup {
    if (!this.pubKey) throw new HostError("HomeWarden has no SSH key yet. Install openssh-client on its LXC and restart it.", 503);
    return hostSetup(this.get(id), this.pubKey);
  }

  /** Reads the host's ed25519 key over the network; the owner confirms it with trust(). */
  async scan(id: string): Promise<{ fingerprint: string }> {
    const host = this.get(id);
    let stdout: string;
    try {
      ({ stdout } = await exec("ssh-keyscan", ["-T", "5", "-t", "ed25519", "-p", String(host.port), host.address], { timeout: 15_000 }));
    } catch (err) {
      throw new HostError(`Could not reach ${host.address}:${host.port} (${shortError(err)}).`, 502);
    }
    const hostKey = parseKeyscan(stdout);
    const fingerprint = hostKey ? fingerprintOf(hostKey) : null;
    if (!hostKey || !fingerprint) {
      throw new HostError(`No SSH server answered on ${host.address}:${host.port}, or it has no ed25519 host key.`, 502);
    }
    this.pending.set(id, { hostKey, fingerprint, at: Date.now() });
    return { fingerprint };
  }

  /** Pins the key from the last scan if the owner confirmed exactly that fingerprint. */
  async trust(id: string, fingerprint: string): Promise<{ host: HostInfo; test: TestResult }> {
    const pending = this.pending.get(id);
    if (!pending || Date.now() - pending.at > PENDING_TTL_MS) throw new HostError("Check the host again first.");
    if (pending.fingerprint !== fingerprint) throw new HostError("The fingerprint changed. Check the host again.");
    this.pending.delete(id);
    const records = this.records();
    const current = records.find((h) => h.id === id);
    if (!current) throw new HostError("Unknown host.", 404);
    const next: HostRecord = { ...current, hostKey: pending.hostKey, fingerprint, verifiedAt: Date.now() };
    this.save(records.map((h) => (h.id === id ? next : h)));
    return { host: toInfo(next), test: await this.test(id) };
  }

  /** Logs in with the agent's key exactly like the agent would. */
  async test(id: string): Promise<TestResult> {
    const host = this.get(id);
    if (!host.hostKey) return { ok: false, message: "Not verified yet." };
    try {
      const { stdout } = await exec("ssh", ["-F", this.paths.config, host.name, "id -un; hostname"], { timeout: 20_000 });
      const [user, hostname] = stdout.trim().split(/\r?\n/);
      return { ok: true, message: `Connected as ${user ?? "?"} on ${hostname ?? host.address}.` };
    } catch (err) {
      return { ok: false, message: explainSshError(shortError(err)) };
    }
  }

  /** Login user and sudo flag of a verified host by its SSH name; null for unknown or unverified hosts. */
  info(name: string): { user: string; sudo: boolean } | null {
    const host = this.records().find((h) => h.name === name);
    return host?.hostKey ? { user: host.user, sudo: host.sudo } : null;
  }

  /**
   * Runs one command on a verified host as the agent's SSH user, feeding `stdin` to it.
   * Used by HomeWarden itself (placing secrets), never handed to the agent.
   */
  run(name: string, command: string, stdin?: string): Promise<string> {
    if (!this.info(name)) return Promise.reject(new HostError(`"${name}" is not a verified host.`));
    return new Promise((resolve, reject) => {
      const child = spawn("ssh", ["-F", this.paths.config, "-o", "BatchMode=yes", name, command], { stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      const fail = (message: string) => {
        child.kill("SIGKILL");
        reject(new HostError(message));
      };
      const timer = setTimeout(() => fail(`ssh ${name}: timed out.`), REMOTE_TIMEOUT_MS);
      child.stdout.on("data", (b: Buffer) => {
        size += b.length;
        if (size > REMOTE_MAX_OUTPUT) fail(`ssh ${name}: output too large.`);
        else out.push(b);
      });
      child.stderr.on("data", (b: Buffer) => {
        if (err.reduce((n, x) => n + x.length, 0) < 4_096) err.push(b);
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(new HostError(`ssh ${name}: ${e.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
        else reject(new HostError(explainSshError(Buffer.concat(err).toString("utf8").trim().slice(0, 300) || `exit code ${code}`)));
      });
      child.stdin.on("error", () => {});
      child.stdin.end(stdin ?? "");
    });
  }

  /** The part of the worker's system prompt that lists reachable machines. */
  prompt(): string {
    return hostsPrompt(this.records());
  }

  private get(id: string): HostRecord {
    const host = this.records().find((h) => h.id === id);
    if (!host) throw new HostError("Unknown host.", 404);
    return host;
  }

  private records(): HostRecord[] {
    // Hosts saved before types existed: an LXC if they had a container ID.
    return this.file.read().hosts.map((h) => (h.kind ? h : { ...h, kind: h.ctid === null ? "linux" : "lxc" }));
  }

  private save(records: HostRecord[]): void {
    this.file.write({ hosts: records });
    this.writeFiles(records);
    this.changes += 1;
  }

  private writeFiles(records: HostRecord[]): void {
    writePrivateFile(this.paths.config, renderSshConfig(records, this.paths));
    writePrivateFile(this.paths.knownHosts, renderKnownHosts(records));
  }
}

export interface TestResult {
  ok: boolean;
  message: string;
}

function toInfo({ hostKey: _k, ...info }: HostRecord): HostInfo {
  return info;
}

/** ssh_config for the managed aliases only, so other SSH use (e.g. git) is unaffected. */
export function renderSshConfig(hosts: Pick<HostRecord, "name" | "address" | "port" | "user">[], paths: SshPaths): string {
  const lines = ["# Managed by HomeWarden. Edit hosts in the dashboard, not here.", ""];
  for (const h of hosts) {
    lines.push(`Host ${h.name}`, `  HostName ${h.address}`, `  Port ${h.port}`, `  User ${h.user}`, `  HostKeyAlias ${h.name}`, "");
  }
  if (hosts.length) {
    lines.push(
      `Host ${hosts.map((h) => h.name).join(" ")}`,
      `  IdentityFile "${paths.key}"`,
      "  IdentitiesOnly yes",
      `  UserKnownHostsFile "${paths.knownHosts}"`,
      "  GlobalKnownHostsFile /dev/null",
      "  StrictHostKeyChecking yes",
      "  UpdateHostKeys no",
      "  BatchMode yes",
      "  ConnectTimeout 10",
      "  ServerAliveInterval 30",
      "",
    );
  }
  return lines.join("\n");
}

export function renderKnownHosts(hosts: Pick<HostRecord, "name" | "hostKey">[]): string {
  return hosts.flatMap((h) => (h.hostKey ? [`${h.name} ${h.hostKey}`] : [])).join("\n") + "\n";
}

/** First ed25519 key from `ssh-keyscan` output, as "ssh-ed25519 <base64>". */
export function parseKeyscan(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const [, type, b64] = line.trim().split(/\s+/);
    if (type === "ssh-ed25519" && b64 && fingerprintOf(`${type} ${b64}`)) return `${type} ${b64}`;
  }
  return null;
}

/** OpenSSH-style SHA256 fingerprint of a public key line; null if the line is malformed. */
export function fingerprintOf(publicKey: string): string | null {
  const [type, b64] = publicKey.trim().split(/\s+/);
  if (!type || !b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const blob = Buffer.from(b64, "base64");
  if (blob.length < 4) return null;
  const len = blob.readUInt32BE(0);
  if (blob.subarray(4, 4 + len).toString("latin1") !== type) return null;
  return `SHA256:${crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/**
 * The copy-paste command that installs the agent's key on a host. Plain POSIX sh that
 * works on Debian and Alpine, idempotent, and free of single quotes so it can be wrapped
 * in `sh -c '...'` and `pct exec <id> -- sh -c '...'`.
 */
export function setupScript(host: Pick<HostInfo, "user" | "sudo">, publicKey: string): string {
  const root = host.user === "root";
  const lines = [
    "set -e",
    `U=${host.user}`,
    `K="${publicKey}"`,
    // The Home Assistant terminal add-on is an Alpine container: an SSH server installed there
    // is lost on restart. HAOS hosts use the SSH add-on instead (host type "Home Assistant OS").
    "if [ -n \"${SUPERVISOR_TOKEN:-}\" ] || command -v ha >/dev/null 2>&1; then",
    "  echo \"This looks like the Home Assistant terminal add-on. Nothing was changed. In HomeWarden, edit the host and choose the type Home Assistant OS.\"; exit 1",
    "fi",
    // Unraid runs from RAM: a key in /root/.ssh only survives a reboot when stored on the flash drive.
    "if [ -f /etc/unraid-version ]; then",
    "  echo \"This is Unraid. Nothing was changed. In HomeWarden, edit the host and choose the type Unraid.\"; exit 1",
    "fi",
    "if [ ! -f /etc/ssh/ssh_host_ed25519_key.pub ]; then",
    "  echo \"Installing the OpenSSH server...\"",
    "  if command -v apt-get >/dev/null 2>&1; then",
    "    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-server >/dev/null",
    "  elif command -v apk >/dev/null 2>&1; then",
    "    apk add -q openssh && rc-update add sshd default >/dev/null && rc-service sshd start",
    "  fi",
    "fi",
    "if [ ! -f /etc/ssh/ssh_host_ed25519_key.pub ]; then",
    "  echo \"No OpenSSH server found and none could be installed. Install openssh-server and run this again.\"; exit 1",
    "fi",
  ];
  if (root) {
    lines.push("H=/root");
  } else {
    lines.push(
      "if ! id \"$U\" >/dev/null 2>&1; then",
      "  if command -v useradd >/dev/null 2>&1; then useradd -m -s /bin/sh \"$U\"; else adduser -D -s /bin/sh \"$U\"; fi",
      // A fresh account is locked ("!"), which OpenSSH without PAM (Alpine) refuses even for keys.
      "  if command -v usermod >/dev/null 2>&1; then usermod -p \"*\" \"$U\"; else sed -i \"s/^$U:!/$U:*/\" /etc/shadow; fi",
      "fi",
      "H=$(awk -F: -v u=\"$U\" \"\\$1 == u { print \\$6 }\" /etc/passwd)",
    );
  }
  lines.push(
    "mkdir -p \"$H/.ssh\"",
    "touch \"$H/.ssh/authorized_keys\"",
    "grep -qxF \"$K\" \"$H/.ssh/authorized_keys\" || echo \"$K\" >> \"$H/.ssh/authorized_keys\"",
    "chmod 700 \"$H/.ssh\"",
    "chmod 600 \"$H/.ssh/authorized_keys\"",
    "chown -R \"$U:$(id -gn \"$U\")\" \"$H/.ssh\"",
  );
  if (!root && host.sudo) {
    lines.push(
      "if [ -d /etc/sudoers.d ]; then",
      `  echo "$U ALL=(ALL) NOPASSWD: ALL" > ${SUDOERS_FILE}`,
      `  chmod 440 ${SUDOERS_FILE}`,
      "else",
      "  echo \"Note: sudo is not installed, so $U has no root rights.\"",
      "fi",
    );
  }
  lines.push("echo \"HomeWarden key installed for $U.\"", ...PRINT_FINGERPRINT);
  return noSingleQuotes(lines.join("\n"));
}

const PRINT_FINGERPRINT = [
  "if command -v ssh-keygen >/dev/null 2>&1; then",
  "  echo \"Host key fingerprint: $(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | cut -d\" \" -f2)\"",
  "fi",
];

function noSingleQuotes(script: string): string {
  if (script.includes("'")) throw new Error("setup script must not contain single quotes");
  return script;
}

/**
 * Unraid runs from RAM and only keeps /boot (the flash drive) across reboots. Since 6.9,
 * /root/.ssh links to /boot/config/ssh/root; on older versions the key is also put in
 * /root/.ssh and the owner is told it will not survive a reboot.
 */
export function unraidScript(publicKey: string): string {
  return noSingleQuotes(
    [
      "set -e",
      `K="${publicKey}"`,
      "if [ ! -f /etc/unraid-version ]; then",
      "  echo \"This is not Unraid. Nothing was changed. In HomeWarden, choose the type that fits this machine.\"; exit 1",
      "fi",
      "if [ ! -f /etc/ssh/ssh_host_ed25519_key.pub ]; then",
      "  echo \"SSH is off. Turn it on under Settings > Management Access, then run this again.\"; exit 1",
      "fi",
      "P=/boot/config/ssh/root",
      "mkdir -p \"$P\"",
      "touch \"$P/authorized_keys\"",
      "grep -qxF \"$K\" \"$P/authorized_keys\" || echo \"$K\" >> \"$P/authorized_keys\"",
      // The flash drive is FAT: permission changes may fail there and do not matter.
      "chmod 600 \"$P/authorized_keys\" 2>/dev/null || true",
      "if [ \"$(readlink -f /root/.ssh)\" = \"$P\" ]; then",
      "  echo \"HomeWarden key installed for root and kept on the flash drive.\"",
      "else",
      "  mkdir -p /root/.ssh && chmod 700 /root/.ssh",
      "  touch /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys",
      "  grep -qxF \"$K\" /root/.ssh/authorized_keys || echo \"$K\" >> /root/.ssh/authorized_keys",
      "  echo \"HomeWarden key installed for root. This Unraid version does not keep /root/.ssh across reboots: run this again after a reboot, or update to Unraid 6.9 or later.\"",
      "fi",
      ...PRINT_FINGERPRINT,
    ].join("\n"),
  );
}

/** Wraps the script so it can be pasted into any root shell. */
export function setupCommands(host: Pick<HostInfo, "user" | "sudo" | "ctid">, publicKey: string): { command: string; pctCommand: string | null } {
  const script = setupScript(host, publicKey);
  return {
    command: `sh -c '\n${script}\n'`,
    pctCommand: host.ctid === null ? null : `pct exec ${host.ctid} -- sh -c '\n${script}\n'`,
  };
}

/** Short description of each kind for the agent's host list. */
const KIND_PROMPT: Record<HostKind, string> = {
  linux: "Linux",
  proxmox: "Proxmox VE host; manage guests with pct/qm",
  lxc: "Proxmox LXC",
  unraid:
    "Unraid: runs from RAM, only /boot/config and the array survive a reboot; no package manager; Docker via the docker CLI, appdata in /mnt/user/appdata; never mix /mnt/user and /mnt/diskN paths in one copy or move",
  haos: "Home Assistant OS via the SSH add-on: a container with the `ha` CLI and /config, no apt, not the host OS",
  other: "other device; check what the shell supports before running commands",
};

const SCRIPT_BODY =
  "Installs the OpenSSH server if it is missing, then adds HomeWarden's key. Safe to run more than once. The last line prints the host key fingerprint.";

/** Copy-paste setup for one host, as numbered steps. The UI adds the "check and trust" step. */
export function hostSetup(host: Pick<HostInfo, "kind" | "name" | "user" | "sudo" | "ctid" | "port">, publicKey: string): HostSetup {
  const afterScript = { fingerprintHint: "It should match the last line the setup command printed.", fingerprintCommand: null };
  switch (host.kind) {
    case "linux":
    case "proxmox": {
      const { command } = setupCommands(host, publicKey);
      return {
        steps: [
          {
            title: "Install the agent's key",
            body: `Paste this into a root shell on ${host.name} (run sudo -i first if needed). ${SCRIPT_BODY}`,
            blocks: [{ code: command }],
          },
        ],
        ...afterScript,
      };
    }
    case "lxc": {
      const { command, pctCommand } = setupCommands(host, publicKey);
      return {
        steps: [
          {
            title: "Install the agent's key",
            body: `Easiest: paste the first command into a root shell on the Proxmox host. Or run the second one as root inside the container. ${SCRIPT_BODY}`,
            blocks: [
              { label: "On the Proxmox host", code: pctCommand ?? command },
              { label: `Inside CT ${host.ctid}`, code: command },
            ],
          },
        ],
        ...afterScript,
      };
    }
    case "unraid":
      return {
        steps: [
          {
            title: "Turn on SSH",
            body: `In the Unraid web UI of ${host.name}, open Settings > Management Access, set Use SSH to Yes${host.port !== 22 ? ` and the SSH port to ${host.port}` : ""}, and press Apply.`,
            blocks: [],
          },
          {
            title: "Install the agent's key",
            body: "Open the terminal (the >_ icon at the top right of the web UI) and paste this. It stores the key on the flash drive so it survives reboots, and the last line prints the host key fingerprint. Safe to run more than once.",
            blocks: [{ code: `sh -c '\n${unraidScript(publicKey)}\n'` }],
          },
        ],
        ...afterScript,
      };
    case "haos":
      return {
        steps: haosSteps(host, publicKey),
        fingerprintHint: "Open the add-on's web terminal (Open Web UI) and run this there; the result should match.",
        fingerprintCommand: 'for f in /etc/ssh/ssh_host_ed25519_key.pub /data/ssh_host_ed25519_key.pub; do [ -f "$f" ] && ssh-keygen -lf "$f"; done',
      };
    case "other":
      return {
        steps: [
          {
            title: "Add the agent's key",
            body: `Log in to ${host.name} as ${host.user} and run the command, or paste the key where the device's admin page manages SSH keys.`,
            blocks: [
              {
                label: `As ${host.user} on ${host.name}`,
                code: `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo "${publicKey}" >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`,
              },
              { label: "Public key", code: publicKey },
            ],
          },
        ],
        fingerprintHint: "If the device has a shell, run this there and compare. Otherwise trust it only when you know you are on your own network.",
        fingerprintCommand: "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub",
      };
  }
}

/**
 * Home Assistant OS has no normal shell: SSH comes from an add-on, configured in the UI.
 * The community "Advanced SSH & Web Terminal" logs in as its configured username, the
 * official "Terminal & SSH" always as root.
 */
function haosSteps(host: Pick<HostInfo, "user" | "port">, publicKey: string): SetupStep[] {
  const advancedUser = host.user === "root" ? "hassio" : host.user;
  return [
    {
      title: "Install an SSH add-on",
      body: "In Home Assistant: Settings → Add-ons → Add-on Store. Install Advanced SSH & Web Terminal (community, recommended) or Terminal & SSH (official). Don't install an SSH server inside the terminal itself: it's a container and loses it on restart.",
      blocks: [],
    },
    {
      title: "Add HomeWarden's key",
      body: `Open the add-on's Configuration tab, choose Edit in YAML, and add these options (keep any others), then save. Set this host's login user to ${advancedUser} for the Advanced add-on, or root for the official one.`,
      blocks: [
        {
          label: "Advanced SSH & Web Terminal",
          code: `ssh:\n  username: ${advancedUser}\n  password: ""\n  authorized_keys:\n    - ${publicKey}`,
        },
        { label: "Terminal & SSH (official)", code: `authorized_keys:\n  - ${publicKey}\npassword: ""` },
      ],
    },
    {
      title: "Open the SSH port",
      body: `In the same tab, under Network, set the SSH port to ${host.port}. The official add-on has none by default, which means no SSH. Save, then restart the add-on. It can run ha commands and edit /config; HomeWarden doesn't need Protection mode turned off.`,
      blocks: [],
    },
  ];
}

export function hostsPrompt(
  hosts: Pick<HostRecord, "kind" | "name" | "address" | "port" | "user" | "sudo" | "ctid" | "description" | "hostKey">[],
): string {
  const ready = hosts.filter((h) => h.hostKey);
  const notReady = hosts.filter((h) => !h.hostKey);
  const lines = ["## Hosts you can reach over SSH", ""];
  if (!ready.length) {
    lines.push("No hosts are set up yet. If the owner asks about another machine, tell them to add it under Settings → Hosts in the dashboard.");
  } else {
    lines.push(
      "Connect with the alias, e.g. `ssh pve1 'uptime'` or `scp file pve1:/tmp/`. HomeWarden manages the key and has pinned each host key.",
      "Never pass -i, -F or options that weaken host key checking. If a connection fails, report it to the owner instead of working around it.",
      "",
    );
    for (const h of ready) {
      const port = h.port === 22 ? "" : `:${h.port}`;
      const rights = h.user === "root" || !SCRIPT_KINDS.has(h.kind) ? "" : h.sudo ? ", passwordless sudo" : ", no sudo";
      const ct = h.ctid === null ? "" : ` ${h.ctid}`;
      const about = h.description ? ` — ${h.description.replace(/\s+/g, " ")}` : "";
      lines.push(`- ${h.name}: ${h.user}@${h.address}${port} (${KIND_PROMPT[h.kind]}${ct}${rights})${about}`);
    }
  }
  if (notReady.length) {
    lines.push("", `Added but not set up yet (connections will fail until the owner finishes setup): ${notReady.map((h) => h.name).join(", ")}.`);
  }
  return lines.join("\n");
}

function shortError(err: unknown): string {
  const e = err as { stderr?: string; message?: string; killed?: boolean };
  if (e.killed) return "timed out";
  const text = (e.stderr || e.message || String(err)).trim().split(/\r?\n/).filter(Boolean).pop() ?? "unknown error";
  return text.slice(0, 200);
}

function explainSshError(message: string): string {
  if (/Permission denied/i.test(message)) return "The host refused the key. Finish the setup steps for it and try again.";
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(message)) {
    return "The host key does not match the pinned one. If the machine was reinstalled, check the host again.";
  }
  return message;
}
