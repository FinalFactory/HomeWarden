import type { AgentSettings, Effort, HostInfo, HostKind } from "../shared/protocol";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(data.error ?? `Request failed (${res.status})`, res.status);
  return data as T;
}

export const api = {
  get: <T>(url: string) => request<T>("GET", url),
  post: <T>(url: string, body: unknown = {}) => request<T>("POST", url, body),
  del: <T>(url: string) => request<T>("DELETE", url),
};

export interface AuthState {
  authenticated: boolean;
  hasPasskeys: boolean;
  rpId: string;
}

export interface PasskeyInfo {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  transports: string[];
}

export interface SessionInfo {
  id: string;
  deviceName: string;
  userAgent: string;
  ip: string;
  createdAt: number;
  lastSeenAt: number;
  current: boolean;
}

export interface SecurityInfo {
  passkeys: PasskeyInfo[];
  sessions: SessionInfo[];
}

export interface SettingsInfo {
  settings: AgentSettings;
  models: string[];
  efforts: Effort[];
}

export interface HostsInfo {
  hosts: HostInfo[];
  /** The agent's public key; null when HomeWarden could not create one. */
  publicKey: string | null;
  /** Ids of hosts that have a note. */
  withNotes: string[];
}

export interface HostInput {
  kind: HostKind;
  name: string;
  address: string;
  port: number;
  user: string;
  sudo: boolean;
  ctid: number | null;
  description: string;
}

export interface TestResult {
  ok: boolean;
  message: string;
}
