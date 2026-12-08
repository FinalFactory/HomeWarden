import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { EFFORTS, LIMITS } from "../shared/protocol.js";
import { requireSession } from "./auth/routes.js";
import type { SessionStore } from "./auth/sessions.js";
import { NoteError, type HostNotes } from "./hostNotes.js";
import { HostError, HostInputSchema, type Hosts } from "./hosts.js";
import { SettingsSchema, type ModelCatalog, type SettingsStore } from "./settings.js";
import type { JsonLines } from "./store.js";
import type { SecretVault } from "./agent/secrets.js";
import { UpdateError, type Updater } from "./updater.js";

export interface AdminDeps {
  sessions: SessionStore;
  settings: SettingsStore;
  catalog: ModelCatalog;
  hosts: Hosts;
  audit: JsonLines;
  secrets: SecretVault;
  notes: HostNotes;
  updater: Updater;
}

/** Spawns ssh/ssh-keyscan, so keep it modest. */
const sshRateLimit = { rateLimit: { max: 20, timeWindow: "1 minute" } };
/** Git fetch / AI review / update trigger: low frequency admin actions. */
const updateRateLimit = { rateLimit: { max: 10, timeWindow: "1 minute" } };
const IdParams = z.object({ id: z.string().uuid() });
const UnsealBody = z.object({ target: z.string().min(1).max(4_096) });
const TrustBody = z.object({ fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/) });
// Line endings may grow the text on the way; the store checks the real limit.
const NoteBody = z.object({ content: z.string().max(LIMITS.hostNoteChars * 2), revision: z.number().int().min(0) });
const ShaRe = /^[0-9a-f]{40}$/;
const UpdateReviewBody = z.object({ targetSha: z.string().regex(ShaRe) });
const UpdateApplyBody = z.object({ targetSha: z.string().regex(ShaRe), acknowledgeRisk: z.boolean().optional() });

/** Settings (models/effort), SSH hosts with their notes and sealed secret files. Every route needs a signed-in session. */
export function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const { settings, catalog, hosts, audit, secrets, notes, updater } = deps;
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

  app.get("/api/hosts", auth, async () => ({ hosts: hosts.list(), publicKey: hosts.publicKey(), withNotes: notes.withContent() }));

  app.get("/api/hosts/:id/note", auth, async (req, reply) =>
    handle(reply, () => {
      const { id } = IdParams.parse(req.params);
      if (!hosts.list().some((h) => h.id === id)) throw new HostError("Unknown host.", 404);
      return { note: notes.get(id) };
    }),
  );

  app.post("/api/hosts/:id/note", auth, async (req, reply) =>
    handle(reply, () => {
      const { id } = IdParams.parse(req.params);
      const { content, revision } = NoteBody.parse(req.body);
      const note = notes.save(id, content, revision, { by: "owner" });
      const name = hosts.list().find((h) => h.id === id)?.name;
      if (note && note.revision > revision) {
        audit.append({ event: "host.note", name, revision: note.revision, chars: note.content.length, by: req.session!.deviceName });
      }
      return { note };
    }),
  );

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
      notes.remove(id);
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

  // Self-update: read-only git check, independent tool-less AI security review, and SHA-pinned handoff.
  app.get("/api/update", auth, async (_req, reply) => handle(reply, () => updater.info()));

  app.post("/api/update/check", { ...auth, config: updateRateLimit }, async (req, reply) =>
    handle(reply, async () => {
      const info = await updater.check();
      audit.append({ event: "update.check", currentSha: info.currentSha, latestSha: info.latestSha, behind: info.behind, by: req.session!.deviceName });
      return info;
    }),
  );

  app.post("/api/update/review", { ...auth, config: updateRateLimit }, async (req, reply) =>
    handle(reply, async () => {
      const { targetSha } = UpdateReviewBody.parse(req.body);
      const info = await updater.review(targetSha);
      audit.append({
        event: "update.review",
        targetSha,
        verdict: info.review?.verdict ?? null,
        findings: info.review?.findings.length ?? 0,
        by: req.session!.deviceName,
      });
      return info;
    }),
  );

  app.post("/api/update/apply", { ...auth, config: updateRateLimit }, async (req, reply) =>
    handle(reply, async () => {
      const { targetSha, acknowledgeRisk } = UpdateApplyBody.parse(req.body);
      const info = await updater.apply(targetSha, { acknowledgeRisk });
      audit.append({
        event: "update.apply",
        fromSha: info.currentSha,
        targetSha,
        verdict: info.review?.verdict ?? null,
        acknowledgedRisk: Boolean(acknowledgeRisk),
        by: req.session!.deviceName,
      });
      return info;
    }),
  );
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
    if (err instanceof HostError || err instanceof NoteError || err instanceof UpdateError) {
      return reply.code(err.status).send({ error: err.message });
    }
    if (err instanceof z.ZodError) return reply.code(400).send({ error: "Invalid request." });
    throw err;
  }
}
