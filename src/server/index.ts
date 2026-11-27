import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import helmet from "@fastify/helmet";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { z } from "zod";
import { LIMITS, type ServerEvent } from "../shared/protocol.js";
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

const here = path.dirname(fileURLToPath(import.meta.url));
const config = loadConfig();
ensurePrivateDir(config.dataDir);

const audit = new JsonLines(path.join(config.dataDir, "audit.log"));
const passkeys = new PasskeyStore(config.dataDir);
const sessions = new SessionStore(config.dataDir, config.sessionIdleMs, config.sessionMaxMs);
const enroll = new EnrollmentCodes(config.dataDir);

const protectedDirs = [config.dataDir, config.appDir, config.claudeConfigDir];
const isProtected = (file: string) => protectedDirs.some((d) => path.resolve(file).startsWith(path.resolve(d) + path.sep));

const hub = new Hub(config.dataDir, { worker: config.workerModel, checker: config.checkerModel });
const checker = new Checker(config);
const gate = new Gate(hub, checker, audit, { protectedDirs }, config.approvalTimeoutMs);
const docs = new DocTracker((change) => hub.addDoc(change), isProtected);
const worker = new Worker(config, hub, gate, docs, audit);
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

const ClientEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("chat.send"), text: z.string().trim().min(1).max(LIMITS.chatMessageChars) }),
  z.object({ type: z.literal("approval"), id: z.string().uuid(), decision: z.enum(["allow", "deny"]) }),
  z.object({ type: z.literal("agent.interrupt") }),
  z.object({ type: z.literal("agent.reset") }),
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
            worker.send(ev.text);
            break;
          case "approval":
            if (gate.resolveApproval(ev.id, ev.decision)) {
              audit.append({ event: "approval", id: ev.id, decision: ev.decision, by: device });
            }
            break;
          case "agent.interrupt":
            void worker.interrupt();
            break;
          case "agent.reset":
            worker.reset();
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
  console.log(`\n${line}\n  No passkey registered yet.\n  Open ${config.publicOrigin} and enter this enrollment code:\n\n      ${code}\n\n  Valid until ${new Date(expiresAt).toLocaleString()}. Run \`npm run enroll\` for a new one.\n${line}\n`);
}

const shutdown = async () => {
  worker.stop();
  docs.close();
  hub.flush();
  await app.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ host: config.host, port: config.port });
audit.append({ event: "server.start", origin: config.publicOrigin });
