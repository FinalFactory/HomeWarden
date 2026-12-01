import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { EFFORTS } from "../shared/protocol.js";
import { requireSession } from "./auth/routes.js";
import type { SessionStore } from "./auth/sessions.js";
import { HostError, HostInputSchema, type Hosts } from "./hosts.js";
import { SettingsSchema, type ModelCatalog, type SettingsStore } from "./settings.js";
import type { JsonLines } from "./store.js";
import type { SecretVault } from "./agent/secrets.js";

export interface AdminDeps {
  sessions: SessionStore;
  settings: SettingsStore;
  catalog: ModelCatalog;
  hosts: Hosts;
  audit: JsonLines;
  secrets: SecretVault;
}

/** Spawns ssh/ssh-keyscan, so keep it modest. */
const sshRateLimit = { rateLimit: { max: 20, timeWindow: "1 minute" } };
const IdParams = z.object({ id: z.string().uuid() });
const UnsealBody = z.object({ target: z.string().min(1).max(4_096) });
const TrustBody = z.object({ fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/) });

/** Settings (models/effort), SSH hosts and sealed secret files. Every route needs a signed-in session. */
export function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const { settings, catalog, hosts, audit, secrets } = deps;
  const auth = { preHandler: requireSession(deps.sessions) };

  app.get("/api/settings", auth, async () => ({
    settings: settings.get(),
    models: await catalog.list(),
    efforts: EFFORTS,
  }));

  app.post("/api/settings", auth, async (req, reply) => {
    const parsed = SettingsSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid settings." });
    const next = settings.set(parsed.data);
    audit.append({ event: "settings.changed", settings: next, by: req.session!.deviceName });
    return { settings: next };
  });

  app.get("/api/hosts", auth, async () => ({ hosts: hosts.list(), publicKey: hosts.publicKey() }));

  app.post("/api/hosts", auth, async (req, reply) =>
    handle(reply, () => {
      const host = hosts.create(parseInput(req.body));
      audit.append({ event: "host.added", name: host.name, address: host.address, user: host.user, by: req.session!.deviceName });
      return { host, setup: hosts.setup(host.id) };
    }),
  );

  app.post("/api/hosts/:id", auth, async (req, reply) =>
    handle(reply, () => {
      const { id } = IdParams.parse(req.params);
      const host = hosts.update(id, parseInput(req.body));
      audit.append({ event: "host.updated", name: host.name, address: host.address, user: host.user, by: req.session!.deviceName });
      return { host };
    }),
  );

  app.delete("/api/hosts/:id", auth, async (req, reply) =>
    handle(reply, () => {
      const { id } = IdParams.parse(req.params);
      hosts.remove(id);
      audit.append({ event: "host.removed", id, by: req.session!.deviceName });
      return { ok: true };
    }),
  );

  app.get("/api/hosts/:id/setup", auth, async (req, reply) => handle(reply, () => hosts.setup(IdParams.parse(req.params).id)));

  app.post("/api/hosts/:id/scan", { ...auth, config: sshRateLimit }, async (req, reply) =>
    handle(reply, () => hosts.scan(IdParams.parse(req.params).id)),
  );

  app.post("/api/hosts/:id/trust", { ...auth, config: sshRateLimit }, async (req, reply) =>
    handle(reply, async () => {
      const { id } = IdParams.parse(req.params);
      const { fingerprint } = TrustBody.parse(req.body);
      const result = await hosts.trust(id, fingerprint);
      audit.append({ event: "host.trusted", name: result.host.name, fingerprint, ok: result.test.ok, by: req.session!.deviceName });
      return result;
    }),
  );

  app.post("/api/hosts/:id/test", { ...auth, config: sshRateLimit }, async (req, reply) =>
    handle(reply, () => hosts.test(IdParams.parse(req.params).id)),
  );

  // Files holding a placed secret. Unsealing lets the agent read and change the file again.
  app.get("/api/secrets/sealed", auth, async () => ({ sealed: secrets.listSealed() }));

  app.post("/api/secrets/unseal", auth, async (req, reply) => {
    const parsed = UnsealBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid request." });
    if (!secrets.unseal(parsed.data.target)) return reply.code(404).send({ error: "Not sealed." });
    audit.append({ event: "secret.unseal", target: parsed.data.target, by: req.session!.deviceName });
    return { sealed: secrets.listSealed() };
  });
}

function parseInput(body: unknown) {
  const parsed = HostInputSchema.safeParse(body);
  if (!parsed.success) throw new HostError(parsed.error.issues[0]?.message ?? "Invalid host.");
  return parsed.data;
}

async function handle(reply: FastifyReply, fn: () => unknown): Promise<unknown> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HostError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof z.ZodError) return reply.code(400).send({ error: "Invalid request." });
    throw err;
  }
}
