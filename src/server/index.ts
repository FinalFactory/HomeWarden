import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import helmet from "@fastify/helmet";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { z } from "zod";
import { LIMITS, SECRET_NAME_RE, type DocChange, type ServerEvent } from "../shared/protocol.js";
import { loadConfig } from "./config.js";
import { ensurePrivateDir, JsonLines } from "./store.js";
import { EnrollmentCodes } from "./auth/enroll.js";
import { PasskeyStore } from "./auth/passkeys.js";
import { SessionStore } from "./auth/sessions.js";
import { registerAuthRoutes, SESSION_COOKIE } from "./auth/routes.js";
import { Hub } from "./hub.js";
import { Checker } from "./agent/checker.js";
import { Gate } from "./agent/gate.js";
import { DocTracker } from "./agent/docs.js";
import { Worker } from "./agent/worker.js";
import { SECRET_TTL_MS, SecretVault } from "./agent/secrets.js";
import { registerAdminRoutes } from "./adminRoutes.js";
import { createAnthropicClient } from "./anthropic.js";
import { HostNotes } from "./hostNotes.js";
import { Hosts } from "./hosts.js";
import { ModelCatalog, SettingsStore } from "./settings.js";
import { Updater } from "./updater.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const config = loadConfig();
ensurePrivateDir(config.dataDir);

const audit = new JsonLines(path.join(config.dataDir, "audit.log"));
const passkeys = new PasskeyStore(config.dataDir);
const sessions = new SessionStore(config.dataDir, config.sessionIdleMs, config.sessionMaxMs);
const enroll = new EnrollmentCodes(config.dataDir);

// /etc/homewarden holds the env file with the gateway token (see deploy/install.sh).
const protectedDirs = [config.dataDir, config.appDir, config.claudeConfigDir, "/etc/homewarden"];
const isProtected = (file: string) => protectedDirs.some((d) => path.resolve(file).startsWith(path.resolve(d) + path.sep));

const anthropic = createAnthropicClient(config);
const settings = new SettingsStore(config.dataDir, config.defaultSettings);
const catalog = new ModelCatalog(anthropic);
const hosts = new Hosts(config.dataDir);
await hosts.init();

const hub = new Hub(config.dataDir, settings.get(), { docTtlMs: config.docTtlMs });
const checker = new Checker(anthropic, settings);
// Secret values live only in this process's memory; see agent/secrets.ts.
const secrets = new SecretVault(hub, audit, {
  dataDir: config.dataDir,
  isProtected,
  requestTimeoutMs: config.approvalTimeoutMs,
  ttlMs: SECRET_TTL_MS,
  hosts: { info: (name) => hosts.info(name), run: (name, command, stdin) => hosts.run(name, command, stdin) },
});
const policyContext = {
  protectedDirs,
  // Credential/auth directories that can never be overridden, even once.
  hardProtectedDirs: ["/etc/homewarden", config.claudeConfigDir],
  homeDir: os.homedir(),
  workDir: config.workspaceDir,
  // Read on every check, so a new seal or an unseal applies to the next tool call.
  get sealedPaths() {
    return secrets.sealedPaths();
  },
};
const gate = new Gate(hub, checker, audit, policyContext, config.approvalTimeoutMs, {
  getAutoApprove: () => settings.get().autoApprove,
});
const addDoc = (change: DocChange) => hub.addDoc(secrets.redactDoc(change));
// Sealed files never show up in Live documents: after the value expires nothing could hide it.
const docs = new DocTracker(addDoc, (file) => isProtected(file) || secrets.isSealed(file));
const notes = new HostNotes(config.dataDir, hosts, addDoc);
const updater = new Updater(config.appDir, config.dataDir, anthropic, settings);
const worker = new Worker(config, hub, gate, docs, audit, settings, hosts, secrets, notes);
settings.onChange((s) => {
  hub.setSettings(s);
  worker.applySettings(s);
});
docs.watch(config.workspaceDir);

const app = Fastify({
  logger: { level: "info" },
  trustProxy: config.trustedProxy,
  bodyLimit: 256 * 1024,
});

const wsOrigin = config.publicOrigin.replace(/^http/, "ws");
await app.register(helmet, {
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
      fontSrc: ["'self'"],
      connectSrc: ["'self'", wsOrigin],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: config.secureCookies ? [] : null,
    },
  },
  hsts: config.secureCookies ? { maxAge: 31_536_000, includeSubDomains: false } : false,
  crossOriginEmbedderPolicy: false,
  frameguard: { action: "deny" },
  referrerPolicy: { policy: "no-referrer" },
});
await app.register(cookie);
await app.register(rateLimit, { global: false });
await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

// Optional extra factor: only these Tailscale identities may reach the app at all.
app.addHook("onRequest", async (req, reply) => {
  if (config.tailscaleAllowedLogins.length === 0) return;
  const login = String(req.headers["tailscale-user-login"] ?? "").toLowerCase();
  if (!config.tailscaleAllowedLogins.includes(login)) {
    audit.append({ event: "tailscale.rejected", login: login || null, ip: req.ip });
    return reply.code(403).send({ error: "Forbidden." });
  }
});

// CSRF: state-changing requests must come from our own origin. Cookies are SameSite=Strict as well.
app.addHook("onRequest", async (req, reply) => {
  if (req.url.startsWith("/api/")) reply.header("Cache-Control", "no-store");
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  if (req.headers.origin !== config.publicOrigin) {
    return reply.code(403).send({ error: "Bad origin." });
  }
});

registerAuthRoutes(app, { config, passkeys, sessions, enroll, audit });
registerAdminRoutes(app, { sessions, settings, catalog, hosts, audit, secrets, notes, updater });

const ConversationId = z.string().uuid();
const ClientEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("chat.send"), conversationId: ConversationId, text: z.string().trim().min(1).max(LIMITS.chatMessageChars) }),
  z.object({ type: z.literal("conversation.open"), id: ConversationId }),
  z.object({ type: z.literal("conversation.rename"), id: ConversationId, title: z.string().min(1).max(LIMITS.titleChars * 2) }),
  z.object({ type: z.literal("conversation.delete"), id: ConversationId }),
  z.object({ type: z.literal("approval"), id: z.string().uuid(), decision: z.enum(["allow", "deny"]) }),
  z.object({ type: z.literal("approval.override"), id: z.string().uuid() }),
  z.object({
    type: z.literal("question.answer"),
    conversationId: ConversationId,
    id: z.string().uuid(),
    answers: z.record(z.string().max(1_000), z.string().max(LIMITS.answerChars)).nullable(),
  }),
  z.object({ type: z.literal("agent.interrupt"), conversationId: ConversationId }),
  z.object({
    type: z.literal("secret.provide"),
    conversationId: ConversationId,
    name: z.string().regex(SECRET_NAME_RE),
    value: z.string().min(LIMITS.secretMinChars).max(LIMITS.secretMaxChars + 1_024),
    requestId: z.string().uuid().optional(),
  }),
  z.object({ type: z.enum(["secret.skip", "secret.forget"]), conversationId: ConversationId, id: z.string().uuid() }),
  z.object({ type: z.literal("doc.close"), path: z.string().min(1).max(LIMITS.pathChars) }),
  z.object({ type: z.literal("docs.clear") }),
  z.object({ type: z.literal("terminal.close"), connection: z.string().min(1).max(LIMITS.connectionChars) }),
  z.object({ type: z.literal("terminals.clear") }),
]);

app.register(async (scope) => {
  scope.get(
    "/ws",
    {
      websocket: true,
      preValidation: async (req, reply) => {
        if (req.headers.origin !== config.publicOrigin) return reply.code(403).send({ error: "Bad origin." });
        const s = sessions.validate(req.cookies[SESSION_COOKIE]);
        if (!s) return reply.code(401).send({ error: "Not signed in." });
        req.session = s;
      },
    },
    (socket, req) => {
      const sessionId = req.session!.id;
      const device = req.session!.deviceName;
      const send = (event: ServerEvent) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
      };
      const detach = hub.addClient({ send });

      // Revoked or expired sessions lose their live connection too.
      const recheck = setInterval(() => {
        const token = req.cookies[SESSION_COOKIE];
        const s = sessions.validate(token);
        if (!s || s.id !== sessionId) socket.close(4401, "Session ended");
      }, 30_000);

      socket.on("message", (raw: Buffer) => {
        let parsed;
        try {
          parsed = ClientEventSchema.safeParse(JSON.parse(raw.toString("utf8")));
        } catch {
          return;
        }
        if (!parsed.success) return;
        const ev = parsed.data;
        switch (ev.type) {
          case "chat.send":
            worker.send(ev.conversationId, ev.text);
            break;
          case "conversation.open":
            send({ type: "conversation.history", id: ev.id, chat: hub.history(ev.id) });
            break;
          case "conversation.rename":
            hub.rename(ev.id, ev.title);
            break;
          case "conversation.delete":
            worker.remove(ev.id);
            break;
          case "approval":
            if (gate.resolveApproval(ev.id, ev.decision)) {
              audit.append({ event: "approval", id: ev.id, decision: ev.decision, by: device });
            }
            break;
          case "approval.override": {
            const granted = gate.overrideDenied(ev.id);
            if (granted) {
              audit.append({
                event: "approval.override",
                id: ev.id,
                conversation: granted.conversationId,
                tool: granted.toolName,
                summary: granted.summary,
                by: device,
              });
              worker.notifyOverride(granted.conversationId, granted.toolName, granted.summary);
            }
            break;
          }
          case "question.answer":
            if (gate.answerQuestion(ev.conversationId, ev.id, ev.answers)) {
              audit.append({ event: "question.answer", conversation: ev.conversationId, skipped: ev.answers === null, by: device });
            }
            break;
          case "agent.interrupt":
            void worker.interrupt(ev.conversationId);
            break;
          case "secret.provide":
            // The key button works in a new chat too; the chat exists from its first secret.
            if (ev.requestId === undefined && !hub.has(ev.conversationId)) hub.ensure(ev.conversationId, `Secret ${ev.name}`);
            if (secrets.provide(ev.conversationId, ev.name, ev.value, ev.requestId)) {
              // Never the value: name and device only.
              audit.append({ event: "secret.provide", conversation: ev.conversationId, name: ev.name, by: device });
            }
            break;
          case "secret.skip":
            if (secrets.skip(ev.conversationId, ev.id)) audit.append({ event: "secret.skip", conversation: ev.conversationId, by: device });
            break;
          case "secret.forget":
            if (secrets.forget(ev.conversationId, ev.id)) audit.append({ event: "secret.forget", conversation: ev.conversationId, by: device });
            break;
          case "doc.close":
            hub.closeDoc(ev.path);
            break;
          case "docs.clear":
            hub.clearDocs();
            break;
          case "terminal.close":
            hub.closeTerminal(ev.connection);
            break;
          case "terminals.clear":
            hub.clearTerminals();
            break;
        }
      });

      socket.on("close", () => {
        clearInterval(recheck);
        detach();
      });
    },
  );
});

const webRoot = path.resolve(here, "../web");
if (fs.existsSync(path.join(webRoot, "index.html"))) {
  await app.register(fastifyStatic, { root: webRoot, index: ["index.html"], wildcard: false });
  app.setNotFoundHandler((req, reply) => {
    if (req.method === "GET" && !req.url.startsWith("/api/") && !req.url.startsWith("/ws")) {
      return reply.type("text/html").sendFile("index.html");
    }
    return reply.code(404).send({ error: "Not found." });
  });
} else {
  app.log.warn(`No built dashboard at ${webRoot}; run \`npm run build\` (or use the Vite dev server).`);
}

if (passkeys.list().length === 0) {
  const { code, expiresAt } = enroll.issue(30 * 60_000, "startup");
  const line = "=".repeat(64);
  console.log(`\n${line}\n  No passkey registered yet.\n  Open ${config.publicOrigin} and enter this enrollment code:\n\n      ${code}\n\n  Valid until ${new Date(expiresAt).toLocaleString()}. Run \`homewarden-cli enroll\` (dev checkout: \`npm run enroll\`) for a new one.\n${line}\n`);
}

const shutdown = async () => {
  worker.stop();
  docs.close();
  hub.stop();
  hub.flush();
  await app.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ host: config.host, port: config.port });
audit.append({ event: "server.start", origin: config.publicOrigin });
