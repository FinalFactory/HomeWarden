import { useCallback, useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { api, type SecurityInfo } from "../api";

export function SecurityDialog({ onClose, onSignedOut }: { onClose: () => void; onSignedOut: () => void }) {
  const [info, setInfo] = useState<SecurityInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      setInfo(await api.get<SecurityInfo>("/api/security"));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [load, onClose]);

  async function run(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <motion.div className="overlay" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose}>
      <motion.div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Security"
        initial={{ y: 30, opacity: 0, scale: 0.97 }}
        animate={{ y: 0, opacity: 1, scale: 1 }}
        exit={{ y: 20, opacity: 0, scale: 0.97 }}
        transition={{ type: "spring", stiffness: 300, damping: 28 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-head">
          <h2>Security</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <section className="dialog-section">
          <div className="section-head">
            <h3>Add a device</h3>
            <button className="btn btn-primary btn-sm" onClick={() => void run(async () => setCode(await api.post("/api/security/enroll-code")))}>
              New enrollment code
            </button>
          </div>
          <AnimatePresence>
            {code && (
              <motion.div className="enroll-code" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}>
                <code className="mono">{code.code}</code>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(code.code);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }}
                >
                  {copied ? "Copied" : "Copy"}
                </button>
                <p className="muted small">
                  Single use, valid until {new Date(code.expiresAt).toLocaleTimeString()}. Open HomeWarden on the new device and choose "Add this device".
                </p>
              </motion.div>
            )}
          </AnimatePresence>
        </section>

        <section className="dialog-section">
          <h3>Passkeys</h3>
          <ul className="rows">
            {info?.passkeys.map((p) => (
              <li key={p.id}>
                <div>
                  <strong>{p.name}</strong>
                  <span className="muted small">
                    added {new Date(p.createdAt).toLocaleDateString()} · last used {p.lastUsedAt ? new Date(p.lastUsedAt).toLocaleString() : "never"}
                  </span>
                </div>
                <button
                  className="btn btn-ghost btn-sm danger"
                  disabled={(info?.passkeys.length ?? 0) <= 1}
                  onClick={() => confirm(`Remove passkey "${p.name}"? Devices signed in with it are signed out.`) && void run(() => api.del(`/api/security/passkeys/${encodeURIComponent(p.id)}`))}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        </section>

        <section className="dialog-section">
          <div className="section-head">
            <h3>Signed-in sessions</h3>
            <button className="btn btn-ghost btn-sm" onClick={() => void run(() => api.post("/api/security/sessions/revoke-others"))}>
              Sign out other devices
            </button>
          </div>
          <ul className="rows">
            {info?.sessions.map((s) => (
              <li key={s.id}>
                <div>
                  <strong>
                    {s.deviceName} {s.current && <span className="tag tag-tool">this device</span>}
                  </strong>
                  <span className="muted small">
                    {s.ip} · last active {new Date(s.lastSeenAt).toLocaleString()}
                  </span>
                </div>
                <button
                  className="btn btn-ghost btn-sm danger"
                  onClick={() =>
                    void run(async () => {
                      await api.del(`/api/security/sessions/${s.id}`);
                      if (s.current) onSignedOut();
                    })
                  }
                >
                  {s.current ? "Sign out" : "Revoke"}
                </button>
              </li>
            ))}
          </ul>
        </section>

        {error && <p className="alert">{error}</p>}
      </motion.div>
    </motion.div>
  );
}
