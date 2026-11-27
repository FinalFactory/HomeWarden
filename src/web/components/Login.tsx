import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { api } from "../api";
import { Logo } from "./Logo";

interface Props {
  hasPasskeys: boolean;
  onSignedIn: () => void;
}

function guessDeviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  if (/Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/Linux/.test(ua)) return "Linux PC";
  return "My device";
}

function friendlyError(e: unknown): string {
  const err = e as Error & { name?: string };
  if (err?.name === "NotAllowedError") return "The passkey prompt was cancelled or timed out.";
  if (err?.name === "InvalidStateError") return "This device already has a passkey for HomeWarden.";
  return err?.message ?? "Something went wrong.";
}

export function Login({ hasPasskeys, onSignedIn }: Props) {
  const [mode, setMode] = useState<"login" | "enroll">(hasPasskeys ? "login" : "enroll");
  const [code, setCode] = useState("");
  const [deviceName, setDeviceName] = useState(guessDeviceName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const supported = browserSupportsWebAuthn();

  async function signIn() {
    setBusy(true);
    setError(null);
    try {
      const optionsJSON = await api.post<Parameters<typeof startAuthentication>[0]["optionsJSON"]>("/api/auth/login/options");
      const response = await startAuthentication({ optionsJSON });
      await api.post("/api/auth/login/verify", response);
      onSignedIn();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  async function enroll() {
    setBusy(true);
    setError(null);
    try {
      const optionsJSON = await api.post<Parameters<typeof startRegistration>[0]["optionsJSON"]>("/api/auth/register/options", {
        code,
        deviceName,
      });
      const response = await startRegistration({ optionsJSON });
      await api.post("/api/auth/register/verify", response);
      onSignedIn();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <div className="aurora" aria-hidden>
        <span />
        <span />
        <span />
      </div>
      <motion.main
        className="login-card"
        initial={{ opacity: 0, y: 24, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ type: "spring", stiffness: 220, damping: 24 }}
      >
        <motion.div initial={{ rotate: -8, scale: 0.8 }} animate={{ rotate: 0, scale: 1 }} transition={{ delay: 0.1, type: "spring" }}>
          <Logo size={64} />
        </motion.div>
        <h1>HomeWarden</h1>
        <p className="muted">Your homelab, with a second pair of eyes.</p>

        {!supported && <p className="alert">This browser does not support passkeys. Use a current browser over HTTPS.</p>}

        <AnimatePresence mode="wait">
          {mode === "login" ? (
            <motion.div key="login" className="login-body" initial={{ opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 12 }}>
              <button className="btn btn-primary btn-lg" disabled={busy || !supported} onClick={() => void signIn()}>
                <KeyIcon /> {busy ? "Waiting for passkey..." : "Sign in with passkey"}
              </button>
              <button className="link" onClick={() => setMode("enroll")}>
                Add this device with an enrollment code
              </button>
            </motion.div>
          ) : (
            <motion.form
              key="enroll"
              className="login-body"
              initial={{ opacity: 0, x: 12 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -12 }}
              onSubmit={(e) => {
                e.preventDefault();
                void enroll();
              }}
            >
              <label className="field">
                <span>Enrollment code</span>
                <input
                  className="mono"
                  value={code}
                  onChange={(e) => setCode(e.target.value.toUpperCase())}
                  placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"
                  autoComplete="one-time-code"
                  spellCheck={false}
                  required
                />
              </label>
              <label className="field">
                <span>Name for this device</span>
                <input value={deviceName} onChange={(e) => setDeviceName(e.target.value)} maxLength={60} required />
              </label>
              <button className="btn btn-primary btn-lg" type="submit" disabled={busy || !supported || code.length < 25}>
                <KeyIcon /> {busy ? "Creating passkey..." : "Create passkey"}
              </button>
              <p className="hint">
                {hasPasskeys
                  ? "Get a code from Security → Add a device on a signed-in device, or run homewarden-cli enroll on the server."
                  : "The first code is printed in the server log (journalctl -u homewarden)."}
              </p>
              {hasPasskeys && (
                <button type="button" className="link" onClick={() => setMode("login")}>
                  Back to sign in
                </button>
              )}
            </motion.form>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {error && (
            <motion.p className="alert" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}>
              {error}
            </motion.p>
          )}
        </AnimatePresence>
      </motion.main>
    </div>
  );
}

function KeyIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="M10.7 12.3 21 2M17 6l3 3M14.5 8.5l2.5 2.5" />
    </svg>
  );
}
