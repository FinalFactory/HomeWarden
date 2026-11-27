import path from "node:path";
import { z } from "zod";

const EnvSchema = z.object({
  HW_HOST: z.string().default("127.0.0.1"),
  HW_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  /** The exact origin users open, e.g. https://homewarden.tail1234.ts.net. Passkeys are bound to it. */
  HW_PUBLIC_ORIGIN: z.string().url(),
  HW_DATA_DIR: z.string().min(1).default("/var/lib/homewarden"),
  HW_WORKSPACE_DIR: z.string().min(1).default("/srv/homewarden/workspace"),
  /** Install directory of HomeWarden itself; the agent must never modify it. */
  HW_APP_DIR: z.string().min(1).default(process.cwd()),

  ANTHROPIC_BASE_URL: z.string().url(),
  ANTHROPIC_AUTH_TOKEN: z.string().min(1),

  HW_WORKER_MODEL: z.string().min(1).default("claude-opus-5-5"),
  HW_CHECKER_MODEL: z.string().min(1).default("claude-opus-5-5"),
  HW_CHECKER_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),

  HW_APPROVAL_TIMEOUT_MIN: z.coerce.number().positive().max(24 * 60).default(15),
  HW_SESSION_IDLE_HOURS: z.coerce.number().positive().max(24 * 30).default(12),
  HW_SESSION_MAX_DAYS: z.coerce.number().positive().max(90).default(7),
  /** Trust X-Forwarded-For only from this proxy address (tailscale serve runs on loopback). */
  HW_TRUSTED_PROXY: z.string().default("127.0.0.1"),
  /**
   * Optional extra factor: comma-separated Tailscale logins allowed to reach the app.
   * `tailscale serve` adds the Tailscale-User-Login header for tailnet users.
   */
  HW_TAILSCALE_ALLOWED_LOGINS: z.string().default(""),
});

export interface Config {
  host: string;
  port: number;
  publicOrigin: string;
  rpId: string;
  secureCookies: boolean;
  dataDir: string;
  workspaceDir: string;
  appDir: string;
  claudeConfigDir: string;
  anthropic: { baseURL: string; authToken: string };
  workerModel: string;
  checkerModel: string;
  checkerEffort: "low" | "medium" | "high" | "xhigh" | "max";
  approvalTimeoutMs: number;
  sessionIdleMs: number;
  sessionMaxMs: number;
  trustedProxy: string;
  tailscaleAllowedLogins: string[];
}

/**
 * Reads configuration from the environment and removes the Anthropic secrets from
 * process.env afterwards, so nothing spawned later inherits them by accident. The
 * worker receives them explicitly.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const e = parsed.data;
  const origin = new URL(e.HW_PUBLIC_ORIGIN);
  const isLocalhost = origin.hostname === "localhost" || origin.hostname === "127.0.0.1";
  if (origin.protocol !== "https:" && !isLocalhost) {
    throw new Error("HW_PUBLIC_ORIGIN must use https:// (passkeys require a secure context). Use `tailscale serve` for TLS.");
  }

  for (const key of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    delete env[key];
  }

  const dataDir = path.resolve(e.HW_DATA_DIR);
  return {
    host: e.HW_HOST,
    port: e.HW_PORT,
    publicOrigin: origin.origin,
    rpId: origin.hostname,
    secureCookies: origin.protocol === "https:",
    dataDir,
    workspaceDir: path.resolve(e.HW_WORKSPACE_DIR),
    appDir: path.resolve(e.HW_APP_DIR),
    claudeConfigDir: path.join(dataDir, "claude-config"),
    anthropic: { baseURL: e.ANTHROPIC_BASE_URL, authToken: e.ANTHROPIC_AUTH_TOKEN },
    workerModel: e.HW_WORKER_MODEL,
    checkerModel: e.HW_CHECKER_MODEL,
    checkerEffort: e.HW_CHECKER_EFFORT,
    approvalTimeoutMs: e.HW_APPROVAL_TIMEOUT_MIN * 60_000,
    sessionIdleMs: e.HW_SESSION_IDLE_HOURS * 3_600_000,
    sessionMaxMs: e.HW_SESSION_MAX_DAYS * 86_400_000,
    trustedProxy: e.HW_TRUSTED_PROXY,
    tailscaleAllowedLogins: e.HW_TAILSCALE_ALLOWED_LOGINS.split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  };
}
