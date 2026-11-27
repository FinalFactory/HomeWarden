/**
 * Admin commands, run from a shell on the LXC as the service user:
 *   homewarden-cli enroll            one-time code to register a new passkey (15 min)
 *   homewarden-cli revoke-sessions   sign out every device
 *   homewarden-cli list              show registered passkeys and sessions
 */
import path from "node:path";
import { EnrollmentCodes } from "./auth/enroll.js";
import { PasskeyStore } from "./auth/passkeys.js";
import { SessionStore } from "./auth/sessions.js";
import { JsonLines } from "./store.js";

const dataDir = path.resolve(process.env.HW_DATA_DIR ?? "/var/lib/homewarden");
const audit = new JsonLines(path.join(dataDir, "audit.log"));
const [command] = process.argv.slice(2);

switch (command) {
  case "enroll": {
    const { code, expiresAt } = new EnrollmentCodes(dataDir).issue(15 * 60_000, "cli");
    audit.append({ event: "enroll.issued", by: "cli" });
    console.log(`Enrollment code: ${code}\nValid until ${new Date(expiresAt).toLocaleString()}.`);
    break;
  }
  case "revoke-sessions": {
    const ended = new SessionStore(dataDir, Infinity, Infinity).revokeWhere(() => true);
    audit.append({ event: "session.revoke-all", ended, by: "cli" });
    console.log(`Ended ${ended} session(s).`);
    break;
  }
  case "list": {
    const passkeys = new PasskeyStore(dataDir).list();
    const sessions = new SessionStore(dataDir, Infinity, Infinity).list();
    console.log("Passkeys:");
    for (const p of passkeys) console.log(`  ${p.name}  (added ${new Date(p.createdAt).toLocaleString()}, last used ${p.lastUsedAt ? new Date(p.lastUsedAt).toLocaleString() : "never"})`);
    console.log("Sessions:");
    for (const s of sessions) console.log(`  ${s.deviceName}  ${s.ip}  last seen ${new Date(s.lastSeenAt).toLocaleString()}`);
    break;
  }
  default:
    console.log("Usage: homewarden-cli <enroll|revoke-sessions|list>");
    process.exitCode = 1;
}
