import crypto from "node:crypto";

export interface Ceremony {
  kind: "register" | "login";
  challenge: string;
  expiresAt: number;
  enrollCode?: string;
  deviceName?: string;
}

/**
 * WebAuthn ceremonies in flight, by the random id in the ceremony cookie. Bounded: when full,
 * the oldest one is dropped, so a flood of login starts cannot wipe every other ceremony at once.
 */
export class CeremonyStore {
  private readonly items = new Map<string, Ceremony>();

  constructor(private readonly max = 100) {}

  get size(): number {
    return this.items.size;
  }

  start(c: Ceremony): string {
    const now = Date.now();
    for (const [k, v] of this.items) if (v.expiresAt < now) this.items.delete(k);
    // Map iteration follows insertion order, so the first key is the oldest.
    while (this.items.size >= this.max) this.items.delete(this.items.keys().next().value as string);
    const id = crypto.randomBytes(24).toString("base64url");
    this.items.set(id, c);
    return id;
  }

  /** Single use: the ceremony is removed whether or not it matches. */
  take(id: string, kind: Ceremony["kind"]): Ceremony | null {
    const c = this.items.get(id);
    this.items.delete(id);
    if (!c || c.kind !== kind || c.expiresAt < Date.now()) return null;
    return c;
  }
}
