import crypto from "node:crypto";
import path from "node:path";
import type { WebAuthnCredential } from "@simplewebauthn/server";
import { JsonFile } from "../store.js";

export interface StoredPasskey {
  id: string;
  publicKey: string; // base64url
  counter: number;
  transports: string[];
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

interface PasskeyFile {
  userId: string; // base64url, random, stable per installation
  passkeys: StoredPasskey[];
}

export class PasskeyStore {
  private readonly file: JsonFile<PasskeyFile>;

  constructor(dataDir: string) {
    this.file = new JsonFile(path.join(dataDir, "passkeys.json"), () => ({
      userId: crypto.randomBytes(32).toString("base64url"),
      passkeys: [],
    }));
    // Persist the generated userId on first start so it never changes.
    this.file.write(this.file.read());
  }

  userId(): Uint8Array {
    return new Uint8Array(Buffer.from(this.file.read().userId, "base64url"));
  }

  list(): StoredPasskey[] {
    return this.file.read().passkeys;
  }

  get(id: string): StoredPasskey | undefined {
    return this.list().find((p) => p.id === id);
  }

  add(credential: WebAuthnCredential, name: string): StoredPasskey {
    const passkey: StoredPasskey = {
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: credential.transports ?? [],
      name,
      createdAt: Date.now(),
      lastUsedAt: null,
    };
    this.file.update((f) => {
      f.passkeys = f.passkeys.filter((p) => p.id !== passkey.id);
      f.passkeys.push(passkey);
    });
    return passkey;
  }

  markUsed(id: string, counter: number): void {
    this.file.update((f) => {
      const p = f.passkeys.find((x) => x.id === id);
      if (p) {
        p.counter = counter;
        p.lastUsedAt = Date.now();
      }
    });
  }

  remove(id: string): void {
    this.file.update((f) => {
      f.passkeys = f.passkeys.filter((p) => p.id !== id);
    });
  }

  toCredential(p: StoredPasskey): WebAuthnCredential {
    return {
      id: p.id,
      publicKey: new Uint8Array(Buffer.from(p.publicKey, "base64url")),
      counter: p.counter,
      transports: p.transports as WebAuthnCredential["transports"],
    };
  }
}
