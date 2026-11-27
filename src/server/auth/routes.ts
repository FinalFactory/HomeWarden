import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";
import type { Config } from "../config.js";
import type { JsonLines } from "../store.js";
import type { EnrollmentCodes } from "./enroll.js";
import type { PasskeyStore } from "./passkeys.js";
import type { SessionRecord, SessionStore } from "./sessions.js";

export const SESSION_COOKIE = "hw_session";
const CEREMONY_COOKIE = "hw_ceremony";
const CEREMONY_TTL_MS = 5 * 60_000;
const ENROLL_CODE_TTL_MS = 10 * 60_000;

declare module "fastify" {
  interface FastifyRequest {
    session?: SessionRecord;
  }
}

interface Ceremony {
  kind: "register" | "login";
  challenge: string;
  expiresAt: number;
  enrollCode?: string;
  deviceName?: string;
}

export interface AuthDeps {
  config: Config;
  passkeys: PasskeyStore;
  sessions: SessionStore;
  enroll: EnrollmentCodes;
  audit: JsonLines;
}

const authRateLimit = { rateLimit: { max: 10, timeWindow: "1 minute" } };

export function registerAuthRoutes(app: FastifyInstance, deps: AuthDeps): void {
  const { config, passkeys, sessions, enroll, audit } = deps;
  const ceremonies = new Map<string, Ceremony>();

  const cookieOpts = {
    path: "/",
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: "strict" as const,
  };

  function startCeremony(reply: FastifyReply, c: Ceremony): void {
    const now = Date.now();
    for (const [k, v] of ceremonies) if (v.expiresAt < now) ceremonies.delete(k);
    if (ceremonies.size > 100) ceremonies.clear(); // bounded memory under abuse
    const id = crypto.randomBytes(24).toString("base64url");
    ceremonies.set(id, c);
    reply.setCookie(CEREMONY_COOKIE, id, { ...cookieOpts, maxAge: CEREMONY_TTL_MS / 1000 });
  }

  /** Single use: the ceremony is removed whether or not verification succeeds. */
  function takeCeremony(req: FastifyRequest, reply: FastifyReply, kind: Ceremony["kind"]): Ceremony | null {
    const id = req.cookies[CEREMONY_COOKIE];
    reply.clearCookie(CEREMONY_COOKIE, cookieOpts);
    if (!id) return null;
    const c = ceremonies.get(id);
    ceremonies.delete(id);
    if (!c || c.kind !== kind || c.expiresAt < Date.now()) return null;
    return c;
  }

  function startSession(req: FastifyRequest, reply: FastifyReply, credentialId: string, deviceName: string): void {
    const { token } = sessions.create({
      credentialId,
      deviceName,
      userAgent: String(req.headers["user-agent"] ?? "").slice(0, 200),
      ip: req.ip,
    });
    reply.setCookie(SESSION_COOKIE, token, { ...cookieOpts, maxAge: Math.floor(config.sessionMaxMs / 1000) });
  }

  app.get("/api/auth/state", async (req) => ({
    authenticated: Boolean(sessions.validate(req.cookies[SESSION_COOKIE])),
    hasPasskeys: passkeys.list().length > 0,
    rpId: config.rpId,
  }));

  // ---- Registration (needs a one-time enrollment code) ----

  const RegisterOptionsBody = z.object({
    code: z.string().min(1).max(64),
    deviceName: z.string().trim().min(1).max(60),
  });

  app.post("/api/auth/register/options", { config: authRateLimit }, async (req, reply) => {
    const body = RegisterOptionsBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "Invalid request." });
    if (!enroll.isValid(body.data.code)) {
      audit.append({ event: "enroll.rejected", ip: req.ip });
      return reply.code(403).send({ error: "Enrollment code is invalid or expired." });
    }
    const options = await generateRegistrationOptions({
      rpName: "HomeWarden",
      rpID: config.rpId,
      userName: "owner",
      userDisplayName: "HomeWarden owner",
      userID: passkeys.userId() as Uint8Array<ArrayBuffer>,
      attestationType: "none",
      excludeCredentials: passkeys.list().map((p) => ({ id: p.id, transports: p.transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    startCeremony(reply, {
      kind: "register",
      challenge: options.challenge,
      expiresAt: Date.now() + CEREMONY_TTL_MS,
      enrollCode: body.data.code,
      deviceName: body.data.deviceName,
    });
    return options;
  });

  app.post("/api/auth/register/verify", { config: authRateLimit }, async (req, reply) => {
    const ceremony = takeCeremony(req, reply, "register");
    if (!ceremony?.enrollCode || !ceremony.deviceName) return reply.code(400).send({ error: "Registration expired. Start again." });
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: req.body as RegistrationResponseJSON,
        expectedChallenge: ceremony.challenge,
        expectedOrigin: config.publicOrigin,
        expectedRPID: config.rpId,
        requireUserVerification: true,
      });
    } catch {
      verification = { verified: false as const };
    }
    if (!verification.verified) {
      audit.append({ event: "passkey.register.failed", ip: req.ip });
      return reply.code(400).send({ error: "Passkey could not be verified." });
    }
    // Consume the code only after a successful ceremony, and atomically: a second
    // concurrent registration with the same code fails here.
    if (!enroll.consume(ceremony.enrollCode)) {
      return reply.code(403).send({ error: "Enrollment code is invalid or expired." });
    }
    const passkey = passkeys.add(verification.registrationInfo.credential, ceremony.deviceName);
    audit.append({ event: "passkey.registered", passkey: passkey.id, name: passkey.name, ip: req.ip });
    startSession(req, reply, passkey.id, passkey.name);
    return { ok: true };
  });

  // ---- Login ----

  app.post("/api/auth/login/options", { config: authRateLimit }, async (_req, reply) => {
    const list = passkeys.list();
    if (list.length === 0) return reply.code(409).send({ error: "No passkey registered yet." });
    const options = await generateAuthenticationOptions({
      rpID: config.rpId,
      allowCredentials: list.map((p) => ({ id: p.id, transports: p.transports })),
      userVerification: "required",
    });
    startCeremony(reply, { kind: "login", challenge: options.challenge, expiresAt: Date.now() + CEREMONY_TTL_MS });
    return options;
  });

  app.post("/api/auth/login/verify", { config: authRateLimit }, async (req, reply) => {
    const ceremony = takeCeremony(req, reply, "login");
    if (!ceremony) return reply.code(400).send({ error: "Login expired. Try again." });
    const response = req.body as AuthenticationResponseJSON;
    const stored = typeof response?.id === "string" ? passkeys.get(response.id) : undefined;
    if (!stored) {
      audit.append({ event: "login.failed", reason: "unknown-credential", ip: req.ip });
      return reply.code(401).send({ error: "Unknown passkey." });
    }
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: ceremony.challenge,
        expectedOrigin: config.publicOrigin,
        expectedRPID: config.rpId,
        credential: passkeys.toCredential(stored),
        requireUserVerification: true,
      });
    } catch {
      verification = null;
    }
    if (!verification?.verified) {
      audit.append({ event: "login.failed", reason: "verification", passkey: stored.id, ip: req.ip });
      return reply.code(401).send({ error: "Passkey could not be verified." });
    }
    passkeys.markUsed(stored.id, verification.authenticationInfo.newCounter);
    audit.append({ event: "login", passkey: stored.id, name: stored.name, ip: req.ip });
    startSession(req, reply, stored.id, stored.name);
    return { ok: true };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const s = sessions.validate(req.cookies[SESSION_COOKIE]);
    if (s) sessions.revoke(s.id);
    reply.clearCookie(SESSION_COOKIE, cookieOpts);
    return { ok: true };
  });

  // ---- Security settings (authenticated) ----

  app.get("/api/security", { preHandler: requireSession(sessions) }, async (req) => ({
    passkeys: passkeys.list().map(({ publicKey: _pk, ...p }) => p),
    sessions: sessions.list().map(({ tokenHash: _th, ...s }) => ({ ...s, current: s.id === req.session!.id })),
  }));

  app.post("/api/security/enroll-code", { preHandler: requireSession(sessions), config: authRateLimit }, async (req) => {
    const issued = enroll.issue(ENROLL_CODE_TTL_MS, `session:${req.session!.id}`);
    audit.append({ event: "enroll.issued", by: req.session!.deviceName, ip: req.ip });
    return issued;
  });

  app.delete<{ Params: { id: string } }>("/api/security/passkeys/:id", { preHandler: requireSession(sessions) }, async (req, reply) => {
    if (passkeys.list().length <= 1) return reply.code(409).send({ error: "You cannot remove the last passkey." });
    if (!passkeys.get(req.params.id)) return reply.code(404).send({ error: "Not found." });
    passkeys.remove(req.params.id);
    const ended = sessions.revokeWhere((s) => s.credentialId === req.params.id);
    audit.append({ event: "passkey.removed", passkey: req.params.id, sessionsEnded: ended, by: req.session!.deviceName });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/security/sessions/:id", { preHandler: requireSession(sessions) }, async (req) => {
    sessions.revoke(req.params.id);
    audit.append({ event: "session.revoked", session: req.params.id, by: req.session!.deviceName });
    return { ok: true };
  });

  app.post("/api/security/sessions/revoke-others", { preHandler: requireSession(sessions) }, async (req) => {
    const current = req.session!.id;
    const ended = sessions.revokeWhere((s) => s.id !== current);
    audit.append({ event: "session.revoke-others", ended, by: req.session!.deviceName });
    return { ok: true, ended };
  });
}

export function requireSession(sessions: SessionStore) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const s = sessions.validate(req.cookies[SESSION_COOKIE]);
    if (!s) return reply.code(401).send({ error: "Not signed in." });
    req.session = s;
  };
}
