/**
 * Demo server: the real dashboard (dist/web) with sample data and no agent.
 *
 * Used for the README screenshots and to click through the UI without a gateway, passkeys or
 * hosts. Nothing runs and nothing is saved; it listens on loopback only.
 *
 *   npm run build && npm run demo              # http://127.0.0.1:8790
 *   npm run demo -- --signed-out               # shows the passkey login screen instead
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import {
  EFFORTS,
  LIMITS,
  type AgentSettings,
  type ChatItem,
  type CheckEntry,
  type ConversationInfo,
  type DocChange,
  type HostInfo,
  type HostNote,
  type HostSetup,
  type SealedFile,
  type ServerEvent,
  type TerminalEntry,
  type UpdateInfo,
} from "../../src/shared/protocol.js";

const HOST = "127.0.0.1";
const PORT = Number(process.env.DEMO_PORT ?? 8790);
const SIGNED_OUT = process.argv.includes("--signed-out");
const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/web");
if (!fs.existsSync(path.join(webRoot, "index.html"))) {
  console.error(`No built dashboard at ${webRoot}. Run \`npm run build\` first.`);
  process.exit(1);
}

// ----- Sample data -----

const now = Date.now();
const min = 60_000;
const at = (minutesAgo: number) => now - minutesAgo * min;
const WS = "/srv/homewarden/workspace";

const BACKUP = randomUUID();
const RESTIC = randomUUID();
const DOCKER = randomUUID();
const IMMICH = randomUUID();

let settings: AgentSettings = {
  worker: { model: "claude-opus-5-5", effort: "high" },
  checker: { model: "claude-sonnet-5-5", effort: "medium" },
  autoApprove: "mid",
};
const models = ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];

const conversations: ConversationInfo[] = [
  { id: IMMICH, title: "Update Immich", createdAt: at(60 * 20 + 14), updatedAt: at(60 * 20), status: "idle", usage: { costUsd: 0.11, turns: 3 } },
  { id: DOCKER, title: "Docker host disk usage", createdAt: at(95), updatedAt: at(71), status: "idle", usage: { costUsd: 0.18, turns: 4 } },
  { id: RESTIC, title: "Restic password for pve1", createdAt: at(30), updatedAt: at(2), status: "waiting-answer", usage: { costUsd: 0.07, turns: 1 } },
  { id: BACKUP, title: "Nightly Home Assistant backup", createdAt: at(14), updatedAt: at(1), status: "waiting-approval", usage: { costUsd: 0.42, turns: 6 } },
];

const AUTOMATIONS_BEFORE = `- id: porch_light_sunset
  alias: Porch light at sunset
  trigger:
    - platform: sun
      event: sunset
      offset: "-00:15:00"
  action:
    - service: light.turn_on
      target:
        entity_id: light.porch
`;

const AUTOMATIONS_V1 = `${AUTOMATIONS_BEFORE}
- id: nightly_backup
  alias: Nightly backup
  trigger:
    - platform: time
      at: "03:00:00"
  action:
    - service: backup.create
`;

const AUTOMATIONS_V2 = `${AUTOMATIONS_BEFORE}
- id: nightly_backup
  alias: Nightly backup
  description: Full backup every night, phone alert when it fails.
  trigger:
    - platform: time
      at: "03:00:00"
  action:
    - service: backup.create
      continue_on_error: true
    - wait_for_trigger:
        - platform: event
          event_type: backup_completed
      timeout: "00:30:00"
    - if:
        - condition: template
          value_template: "{{ wait.trigger is none }}"
      then:
        - service: notify.mobile_app_phone
          data:
            title: Backup failed
            message: The nightly Home Assistant backup did not finish.
`;

const COMPOSE_BEFORE = `services:
  paperless:
    image: ghcr.io/paperless-ngx/paperless-ngx:2.14
    restart: unless-stopped
    env_file: .env
    volumes:
      - ./data:/usr/src/paperless/data
      - ./media:/usr/src/paperless/media
`;

const COMPOSE_AFTER = `services:
  paperless:
    image: ghcr.io/paperless-ngx/paperless-ngx:2.14
    restart: unless-stopped
    env_file: .env
    logging:
      driver: json-file
      options:
        max-size: 10m
        max-file: "3"
    volumes:
      - ./data:/usr/src/paperless/data
      - ./media:/usr/src/paperless/media
`;

const DOCKER1_NOTE_BEFORE = `## Paperless-ngx
- Compose: \`/opt/paperless/compose.yaml\` (from the \`docker1/paperless\` config repo)
- Data: \`/opt/paperless/data\`, \`/opt/paperless/media\`
- Secrets: \`/opt/paperless/.env\` (sealed)
- Update: \`git pull\` in the repo, then \`docker compose pull && docker compose up -d\` in \`/opt/paperless\`

## Immich
- Compose: \`/opt/immich/docker-compose.yml\`
- Photo library on the NAS: \`/mnt/photos\` (NFS)

## Vaultwarden
- Compose: \`/opt/vaultwarden/compose.yaml\`
- Before updates: \`/opt/vaultwarden/backup.sh\` (SQLite and attachments to the NAS)`;

const DOCKER1_NOTE = DOCKER1_NOTE_BEFORE.replace(
  "- Photo library on the NAS",
  `- Version: image tag in the compose file, v1.132.0 since the last update
- Update: read the release notes for breaking changes first, then change the tag, \`docker compose pull && docker compose up -d\`, check \`docker compose ps\`
- Photo library on the NAS`,
);

const PVE1_NOTE = `## Guests
- CT 105 docker1: Docker (own note)
- CT 110 pihole: Pi-hole, update with \`pct exec 110 -- pihole -up\`
- VM 200 homeassistant: Home Assistant OS (own host entry)

## Storage
- ZFS pool \`tank\`, guest disks on \`tank/vmdata\`
- Snapshot before guest upgrades: \`pct snapshot <ct> pre-update\`

## Backups
- vzdump to the NAS every night at 02:00 (Datacenter → Backup)`;

const docs: DocChange[] = [
  { id: randomUUID(), path: "host-notes/docker1.md", before: DOCKER1_NOTE_BEFORE, after: DOCKER1_NOTE, source: "tool", tool: "write_host_note", conversationId: IMMICH, time: at(60 * 20 + 1) },
  { id: randomUUID(), path: `${WS}/docker1/paperless/compose.yaml`, before: COMPOSE_BEFORE, after: COMPOSE_AFTER, source: "filesystem", conversationId: DOCKER, time: at(72) },
  { id: randomUUID(), path: `${WS}/ha-config/automations.yaml`, before: AUTOMATIONS_BEFORE, after: AUTOMATIONS_V1, source: "tool", tool: "Edit", conversationId: BACKUP, time: at(9) },
  { id: randomUUID(), path: `${WS}/ha-config/automations.yaml`, before: AUTOMATIONS_V1, after: AUTOMATIONS_V2, source: "tool", tool: "Edit", conversationId: BACKUP, time: at(6) },
];

const check = (c: Omit<CheckEntry, "id" | "toolUseId">): CheckEntry => ({ id: randomUUID(), toolUseId: randomUUID(), ...c });
const IMMICH_UPDATE = "ssh docker1 'cd /opt/immich && sed -i s/v1.131.3/v1.132.0/ docker-compose.yml && docker compose pull && docker compose up -d'";
const checks: CheckEntry[] = [
  check({ conversationId: IMMICH, tool: "Bash", summary: "ssh docker1 'cd /opt/immich && docker compose ps'", detail: "ssh docker1 'cd /opt/immich && docker compose ps'", stage: "checker", status: "allowed", risk: "low", title: "Checks Immich container status", reason: "Read-only status check of the service the owner wants updated.", time: at(60 * 20 + 10), decidedAt: at(60 * 20 + 10) }),
  check({ conversationId: IMMICH, tool: "Bash", summary: IMMICH_UPDATE, detail: IMMICH_UPDATE, stage: "checker", status: "allowed", risk: "medium", title: "Updates Immich to v1.132.0", reason: "The owner asked to update Immich; this changes only its image tag and restarts it.", time: at(60 * 20 + 5), decidedAt: at(60 * 20 + 5) }),
  check({ conversationId: DOCKER, tool: "Bash", summary: "ssh docker1 'docker system df -v'", detail: "ssh docker1 'docker system df -v'", stage: "checker", status: "allowed", risk: "low", title: "Inspects Docker disk usage", reason: "Read-only disk usage report on the host the owner asked about.", time: at(90), decidedAt: at(90) }),
  check({ conversationId: DOCKER, tool: "Bash", summary: "curl -fsSL https://get.example.com/ctop | sh", detail: "curl -fsSL https://get.example.com/ctop | sh", stage: "policy", status: "denied", risk: "high", reason: "Rules: piping a download into a shell is never allowed.", time: at(84), decidedAt: at(84), overridable: true }),
  check({ conversationId: DOCKER, tool: "Bash", summary: "ssh docker1 'docker image prune -a --filter until=720h'", detail: "ssh docker1 'docker image prune -a --filter until=720h'", stage: "human", status: "allowed", risk: "medium", title: "Prunes unused Docker images", reason: "Deletes images older than 30 days on docker1; the owner asked to free space but did not name images. Approved by you.", time: at(80), decidedAt: at(78) }),
  check({ conversationId: BACKUP, tool: "Read", summary: `${WS}/ha-config/automations.yaml`, detail: JSON.stringify({ file_path: `${WS}/ha-config/automations.yaml` }, null, 2), stage: "policy", status: "allowed", reason: "Rules: read-only lookup.", time: at(11), decidedAt: at(11) }),
  check({ conversationId: BACKUP, tool: "Edit", summary: `${WS}/ha-config/automations.yaml`, detail: JSON.stringify({ file_path: `${WS}/ha-config/automations.yaml`, old_string: "…", new_string: "- id: nightly_backup …" }, null, 2), stage: "checker", status: "allowed", risk: "low", title: "Adds nightly backup automation", reason: "The owner asked for a nightly backup automation; the edit stays in the HA config repo.", time: at(9), decidedAt: at(9) }),
  check({ conversationId: BACKUP, tool: "Edit", summary: `${WS}/ha-config/automations.yaml`, detail: JSON.stringify({ file_path: `${WS}/ha-config/automations.yaml`, old_string: "- service: backup.create", new_string: "- service: backup.create\n  continue_on_error: true …" }, null, 2), stage: "checker", status: "allowed", risk: "low", title: "Adds backup failure notification", reason: "Adds the failure notification the owner asked for.", time: at(6), decidedAt: at(6) }),
  check({ conversationId: BACKUP, tool: "Bash", summary: "ssh homeassistant 'ha core check'", detail: "ssh homeassistant 'ha core check'", stage: "checker", status: "allowed", risk: "low", title: "Validates Home Assistant config", reason: "Validates the configuration without applying it.", time: at(4), decidedAt: at(4) }),
  check({ conversationId: BACKUP, tool: "Bash", summary: "git -C ha-config commit -am 'Add nightly backup' && ssh homeassistant 'ha core restart'", detail: "git -C ha-config commit -am 'Add nightly backup automation with failure alert' \\\n  && ssh homeassistant 'ha core restart'", stage: "human", status: "waiting", risk: "medium", title: "Commits config and restarts Home Assistant", reason: "Commits the new automation and restarts Home Assistant core (~1 min downtime for automations); the owner did not ask for a restart.", time: at(1), expiresAt: now + 9 * min }),
];

const terminals: TerminalEntry[] = [
  {
    id: randomUUID(),
    conversationId: IMMICH,
    toolUseId: randomUUID(),
    connection: "docker1",
    command: "ssh docker1 'cd /opt/immich && docker compose ps'",
    remoteCommand: "cd /opt/immich && docker compose ps",
    stdout:
      "NAME                      IMAGE                                         STATUS\nimmich_server             ghcr.io/immich-app/immich-server:v1.131.3     Up 14 days (healthy)\nimmich_machine_learning   ghcr.io/immich-app/immich-machine-learning    Up 14 days (healthy)\nimmich_postgres           tensorchord/pgvecto-rs:pg14-v0.2.0            Up 14 days (healthy)\n",
    stderr: "",
    status: "done",
    exitCode: 0,
    startedAt: at(60 * 20 + 10),
    finishedAt: at(60 * 20 + 10) + 640,
    durationMs: 640,
  },
  {
    id: randomUUID(),
    conversationId: DOCKER,
    toolUseId: randomUUID(),
    connection: "docker1",
    command: "ssh docker1 'docker system df -v'",
    remoteCommand: "docker system df -v",
    stdout:
      "TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE\nImages          42        11        47.8GB    38.4GB (80%)\nContainers      11        11        6.28GB    0B (0%)\nLocal Volumes   14        11        12.4GB    412MB (3%)\n",
    stderr: "",
    status: "done",
    exitCode: 0,
    startedAt: at(90),
    finishedAt: at(90) + 1_120,
    durationMs: 1_120,
  },
  {
    id: randomUUID(),
    conversationId: RESTIC,
    toolUseId: randomUUID(),
    connection: "pve1",
    command: "ssh pve1 'restic version && ls /etc/restic'",
    remoteCommand: "restic version && ls /etc/restic",
    stdout: "restic 0.17.3 compiled with go1.23.3 on linux/amd64\n",
    stderr: "ls: cannot access '/etc/restic': No such file or directory\n",
    status: "error",
    exitCode: 2,
    startedAt: at(28),
    finishedAt: at(28) + 380,
    durationMs: 380,
  },
  {
    id: randomUUID(),
    conversationId: BACKUP,
    toolUseId: randomUUID(),
    connection: "homeassistant",
    command: "ssh homeassistant 'ha core check'",
    remoteCommand: "ha core check",
    stdout: "\x1b[32mCommand completed successfully.\x1b[0m\n",
    stderr: "",
    status: "done",
    exitCode: 0,
    startedAt: at(4),
    finishedAt: at(4) + 4_250,
    durationMs: 4_250,
  },
];

const msg = (role: ChatItem["role"], text: string, minutesAgo: number, extra: Partial<ChatItem> = {}): ChatItem => ({ id: randomUUID(), role, text, time: at(minutesAgo), ...extra });
const tool = (name: string, summary: string, minutesAgo: number, detail?: string): ChatItem => msg("tool", "", minutesAgo, { tool: { name, summary, toolUseId: randomUUID(), detail } });

const chats: Record<string, ChatItem[]> = {
  [IMMICH]: [
    msg("user", "Update Immich to the latest release.", 60 * 20 + 14),
    tool("mcp__homewarden__read_host_note", "overview of all host notes", 60 * 20 + 13),
    tool("mcp__homewarden__read_host_note", "host note of docker1", 60 * 20 + 12),
    msg("assistant", "My note on **docker1** says Immich runs from `/opt/immich/docker-compose.yml`. Notes can be out of date, so I'm checking that first.", 60 * 20 + 11),
    tool("Bash", "ssh docker1 'cd /opt/immich && docker compose ps'", 60 * 20 + 10, "ssh docker1 'cd /opt/immich && docker compose ps'"),
    msg("assistant", "Confirmed: v1.131.3 is running there. The v1.132.0 release notes list no breaking changes for this setup, so I'll change the image tag, pull and restart.", 60 * 20 + 7),
    tool("Bash", IMMICH_UPDATE, 60 * 20 + 5, IMMICH_UPDATE),
    tool("mcp__homewarden__write_host_note", `host note of docker1 (${DOCKER1_NOTE.length} characters)`, 60 * 20 + 1),
    msg("assistant", "Immich runs **v1.132.0** and all its containers are healthy. I added the version and the update steps to docker1's note, so next time I can skip the search. To undo, set the tag back to v1.131.3 and run the same commands.", 60 * 20),
  ],
  [BACKUP]: [
    msg("user", "Add an automation that makes a full Home Assistant backup every night at 3, and ping my phone if it fails.", 12),
    tool("Read", "ha-config/automations.yaml", 11),
    msg("assistant", "There's one automation so far (the porch light). I'll add `nightly_backup` at 03:00 with `backup.create`, wait up to 30 minutes for `backup_completed`, and send a push to `notify.mobile_app_phone` if it never arrives.", 10),
    tool("Edit", "ha-config/automations.yaml", 9),
    tool("Edit", "ha-config/automations.yaml", 6),
    tool("Bash", "ssh homeassistant 'ha core check'", 4, "ssh homeassistant 'ha core check'"),
    msg("assistant", "**Configuration valid.** To load the new automation, Home Assistant has to restart. I'll commit the change and restart the core; that waits for your approval in the checker.", 2),
    tool("Bash", "git -C ha-config commit -am 'Add nightly backup' && ssh homeassistant 'ha core restart'", 1),
  ],
  [RESTIC]: [
    msg("user", "Set up restic on pve1 to back up /etc/pve to the NAS every night.", 30),
    tool("Bash", "ssh pve1 'restic version && ls /etc/restic'", 28, "ssh pve1 'restic version && ls /etc/restic'"),
    msg("assistant", "restic 0.17 is installed. The repository on the NAS needs a password, which I should never see. I'll ask you for it and write it to `/etc/restic/env` on pve1 without reading it.", 3),
    msg("secret", "", 2, {
      secret: {
        name: "RESTIC_PASSWORD",
        from: "agent",
        reason: "Password for the restic repository on the NAS; goes into /etc/restic/env on pve1 (mode 0600).",
        state: "requested",
        expiresAt: now + 8 * min,
        placements: [],
      },
    }),
  ],
  [DOCKER]: [
    msg("user", "The Docker host is at 91% disk. Find out why and fix it without touching volumes.", 95),
    tool("Bash", "ssh docker1 'docker system df -v'", 90, "ssh docker1 'docker system df -v'"),
    msg("assistant", "Two things: 38 GB of old images, and Paperless writes unbounded JSON logs (6.2 GB). I'll prune images older than 30 days and cap the logs at 3 × 10 MB.", 86),
    tool("Bash", "curl -fsSL https://get.example.com/ctop | sh", 84),
    msg("system", "Denied by the rules: piping a download into a shell is never allowed.", 84),
    tool("Bash", "ssh docker1 'docker image prune -a --filter until=720h'", 80),
    msg("assistant", "Freed 38.4 GB. Log rotation is in `paperless/compose.yaml`; the disk is now at 54%.", 71),
  ],
};

const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDemoDemoDemoDemoDemoDemoDemoDemoDemoDemo homewarden";
const host = (h: Omit<HostInfo, "id" | "createdAt" | "port">): HostInfo => ({ id: randomUUID(), port: 22, createdAt: at(60 * 24 * 7), ...h });
const hosts: HostInfo[] = [
  host({ kind: "proxmox", name: "pve1", address: "192.168.1.10", user: "root", sudo: false, ctid: null, description: "Proxmox VE node, ZFS pool tank.", fingerprint: "SHA256:3f9kQm1Tz6c0oV7xYwB4sR8nLh2uJpE5aGdKiCvXbNo", verifiedAt: at(60 * 24 * 7) }),
  host({ kind: "haos", name: "homeassistant", address: "192.168.1.20", user: "hassio", sudo: false, ctid: null, description: "Home Assistant OS, Advanced SSH add-on.", fingerprint: "SHA256:Qe7Xn0pLk2Vb9sTz4YwRf1HcMa8UdJ6oGi3NyBvEtKs", verifiedAt: at(60 * 24 * 6) }),
  host({ kind: "lxc", name: "docker1", address: "192.168.1.31", user: "agent", sudo: true, ctid: 105, description: "Docker LXC: Paperless, Immich, Vaultwarden.", fingerprint: "SHA256:Lm4Rt8YqZ1xVc6Bn0SdFw3GhJk9Pa2EuTo5IyNbXzCe", verifiedAt: at(60 * 24 * 2) }),
  host({ kind: "other", name: "nas", address: "192.168.1.40", user: "backup", sudo: false, ctid: null, description: "NAS, restic repositories under /volume1/restic.", fingerprint: null, verifiedAt: null }),
];

const notes = new Map<string, HostNote>([
  [hosts[0].id, { hostId: hosts[0].id, content: PVE1_NOTE, revision: 2, updatedAt: at(60 * 24 * 3), updatedBy: "owner" }],
  [hosts[2].id, { hostId: hosts[2].id, content: DOCKER1_NOTE, revision: 3, updatedAt: at(60 * 20 + 1), updatedBy: "agent", conversationId: IMMICH }],
]);

const sealed: SealedFile[] = [{ target: "docker1:/opt/paperless/.env", host: "docker1", path: "/opt/paperless/.env", secret: "PAPERLESS_DB_PASS", time: at(60 * 24) }];

// ----- Server -----

const app = Fastify();
await app.register(websocket);
// wildcard: files are looked up per request, so a rebuild while the demo runs is picked up.
await app.register(fastifyStatic, { root: webRoot, index: ["index.html"], wildcard: true });
app.setNotFoundHandler((req, reply) =>
  req.method === "GET" && !req.url.startsWith("/api/") ? reply.type("text/html").sendFile("index.html") : reply.code(404).send({ error: "Not found." }),
);

const DEMO_ONLY = { error: "This is the demo: nothing is saved and no agent runs." };

app.get("/api/auth/state", async () => ({ authenticated: !SIGNED_OUT, hasPasskeys: true, rpId: "localhost" }));
app.get("/api/settings", async () => ({ settings, models, efforts: EFFORTS }));
app.post<{ Body: AgentSettings }>("/api/settings", async (req) => {
  settings = req.body;
  broadcast({ type: "settings", settings });
  return { settings };
});
app.get("/api/hosts", async () => ({ hosts, publicKey, withNotes: [...notes.values()].filter((n) => n.content).map((n) => n.hostId) }));
app.get<{ Params: { id: string } }>("/api/hosts/:id/note", async (req) => ({ note: notes.get(req.params.id) ?? null }));
// Note edits stay in memory, so the editor can be tried out.
app.post<{ Params: { id: string }; Body: { content?: unknown; revision?: unknown } }>("/api/hosts/:id/note", async (req, reply) => {
  const { content, revision } = req.body ?? {};
  if (!hosts.some((h) => h.id === req.params.id)) return reply.code(404).send({ error: "Unknown host." });
  if (typeof content !== "string" || content.length > LIMITS.hostNoteChars) return reply.code(400).send({ error: "Invalid note." });
  const current = notes.get(req.params.id);
  if (revision !== (current?.revision ?? 0)) return reply.code(409).send({ error: "The note changed meanwhile." });
  const note: HostNote = { hostId: req.params.id, content: content.trim(), revision: (current?.revision ?? 0) + 1, updatedAt: Date.now(), updatedBy: "owner" };
  notes.set(req.params.id, note);
  return { note };
});
app.get("/api/hosts/:id/setup", async (): Promise<HostSetup> => ({
  steps: [{ title: "Run this as root on the host", body: "Installs HomeWarden's key and prints the host key fingerprint.", blocks: [{ code: `curl … # demo: the real command installs ${publicKey.slice(0, 32)}…` }] }],
  fingerprintHint: "Compare with the fingerprint the command printed.",
  fingerprintCommand: "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub",
}));
app.get("/api/secrets/sealed", async () => ({ sealed }));
app.get("/api/update", async (): Promise<UpdateInfo> => ({
  supported: true,
  version: "0.1.0",
  branch: "main",
  remoteUrl: "https://github.com/FinalFactory/HomeWarden.git",
  currentSha: "1111111111111111111111111111111111111111",
  currentShortSha: "1111111",
  latestSha: "2222222222222222222222222222222222222222",
  latestShortSha: "2222222",
  behind: 2,
  ahead: 0,
  upToDate: false,
  commits: [
    { sha: "2222222222222222222222222222222222222222", shortSha: "2222222", date: new Date(at(12)).toISOString(), author: "HomeWarden", subject: "feat: show specific title and scope on checker approval cards", body: "" },
    { sha: "1999999999999999999999999999999999999999", shortSha: "1999999", date: new Date(at(35)).toISOString(), author: "HomeWarden", subject: "fix(web): stop incoming approvals from stealing chat focus", body: "" },
  ],
  files: [
    { path: "src/server/agent/checker.ts", insertions: 36, deletions: 4 },
    { path: "src/web/components/CheckerPanel.tsx", insertions: 10, deletions: 2 },
  ],
  checkedAt: at(2),
  helperInstalled: true,
  manualCommand: null,
  review: {
    targetSha: "2222222222222222222222222222222222222222",
    verdict: "clean",
    summary: "Adds clearer approval titles and fixes focus stealing on incoming approvals. No security regressions or suspicious code found.",
    highlights: ["Approval cards now show a concrete headline and target scope", "Incoming approvals no longer steal focus while typing in chat"],
    findings: [],
    truncated: false,
    reviewedAt: at(1),
    model: settings.checker.model,
  },
  apply: { phase: "idle", targetSha: null, previousSha: null, startedAt: null, finishedAt: null, message: "", log: "" },
}));
app.get("/api/security", async () => ({
  passkeys: [
    { id: "pk-phone", name: "Phone", createdAt: at(60 * 24 * 30), lastUsedAt: at(20), transports: ["internal", "hybrid"] },
    { id: "pk-laptop", name: "Laptop", createdAt: at(60 * 24 * 21), lastUsedAt: at(60 * 24 * 2), transports: ["internal"] },
  ],
  sessions: [
    { id: "s1", deviceName: "Phone", userAgent: "Mobile Safari", ip: "192.168.1.50", createdAt: at(60 * 5), lastSeenAt: at(1), current: true },
    { id: "s2", deviceName: "Laptop", userAgent: "Firefox", ip: "192.168.1.51", createdAt: at(60 * 30), lastSeenAt: at(60 * 3), current: false },
  ],
}));
app.post("/api/auth/logout", async () => ({ ok: true }));
app.post("/api/*", async (_req, reply) => reply.code(400).send(DEMO_ONLY));
app.delete("/api/*", async (_req, reply) => reply.code(400).send(DEMO_ONLY));

const clients = new Set<(ev: ServerEvent) => void>();
function broadcast(ev: ServerEvent) {
  for (const send of clients) send(ev);
}

function upsertConversation(id: string, patch: Partial<ConversationInfo>) {
  let c = conversations.find((x) => x.id === id);
  if (!c) {
    c = { id, title: "New chat", createdAt: Date.now(), updatedAt: Date.now(), status: "idle", usage: { costUsd: 0, turns: 0 } };
    conversations.push(c);
    chats[id] = [];
  }
  Object.assign(c, patch);
  broadcast({ type: "conversation.upsert", conversation: c });
}

function append(conversationId: string, item: ChatItem) {
  chats[conversationId].push(item);
  upsertConversation(conversationId, { updatedAt: item.time });
  broadcast({ type: "chat.append", conversationId, item });
}

const isId = (v: unknown): v is string => typeof v === "string" && v.length <= 64;

app.get("/ws", { websocket: true }, (socket) => {
  const send = (ev: ServerEvent) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(ev));
  clients.add(send);
  send({ type: "snapshot", state: { conversations, docs, checks, terminals, settings } });

  socket.on("message", (raw: Buffer) => {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }
    switch (ev.type) {
      case "conversation.open":
        if (isId(ev.id)) send({ type: "conversation.history", id: ev.id, chat: chats[ev.id] ?? [] });
        break;
      case "chat.send": {
        if (!isId(ev.conversationId) || typeof ev.text !== "string") return;
        const id = ev.conversationId;
        if (!chats[id]) upsertConversation(id, { title: ev.text.slice(0, 60) });
        append(id, { id: randomUUID(), role: "user", text: ev.text.slice(0, 2_000), time: Date.now() });
        setTimeout(
          () =>
            append(id, {
              id: randomUUID(),
              role: "assistant",
              text: "This is the HomeWarden demo: no agent is connected, so nothing runs. Install it on your own server to try the real thing.",
              time: Date.now(),
            }),
          700,
        );
        break;
      }
      case "approval": {
        const entry = checks.find((c) => c.id === ev.id && c.status === "waiting");
        if (!entry) return;
        Object.assign(entry, { status: ev.decision === "allow" ? "allowed" : "denied", decidedAt: Date.now(), expiresAt: undefined });
        broadcast({ type: "check.upsert", entry });
        if (entry.conversationId) upsertConversation(entry.conversationId, { status: "idle" });
        break;
      }
      case "approval.override": {
        const entry = checks.find((c) => c.id === ev.id && c.status === "denied" && c.overridable);
        if (!entry) return;
        Object.assign(entry, { overridable: false, overridden: true });
        broadcast({ type: "check.upsert", entry });
        break;
      }
      case "terminal.close": {
        if (typeof ev.connection !== "string") return;
        for (let i = terminals.length - 1; i >= 0; i--) {
          if (terminals[i].connection === ev.connection) terminals.splice(i, 1);
        }
        broadcast({ type: "terminal.remove", connection: ev.connection });
        break;
      }
      case "terminals.clear": {
        terminals.length = 0;
        broadcast({ type: "terminals.clear" });
        break;
      }
      case "secret.provide":
      case "secret.skip": {
        if (!isId(ev.conversationId)) return;
        // The value is dropped right here; the demo never keeps it.
        const id = ev.type === "secret.provide" ? ev.requestId : ev.id;
        const item = chats[ev.conversationId]?.find((m) => m.id === id && m.secret?.state === "requested");
        if (!item?.secret) return;
        item.secret = { ...item.secret, state: ev.type === "secret.provide" ? "held" : "skipped", expiresAt: ev.type === "secret.provide" ? Date.now() + 60 * min : undefined };
        broadcast({ type: "chat.update", conversationId: ev.conversationId, item });
        upsertConversation(ev.conversationId, { status: "idle" });
        break;
      }
    }
  });
  socket.on("close", () => clients.delete(send));
});

await app.listen({ host: HOST, port: PORT });
console.log(`HomeWarden demo on http://${HOST}:${PORT}${SIGNED_OUT ? " (signed out)" : ""}. Sample data only; nothing runs.`);
