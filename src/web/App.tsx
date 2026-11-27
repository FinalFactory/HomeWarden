import { useCallback, useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { api, type AuthState } from "./api";
import { Login } from "./components/Login";
import { Dashboard } from "./components/Dashboard";

export function App() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setAuth(await api.get<AuthState>("/api/auth/state"));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <AnimatePresence mode="wait">
      {!auth ? (
        <motion.div key="boot" className="boot" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
          {error ? (
            <div className="boot-error">
              <p>Can't reach HomeWarden: {error}</p>
              <button className="btn" onClick={() => void refresh()}>
                Retry
              </button>
            </div>
          ) : (
            <div className="spinner" aria-label="Loading" />
          )}
        </motion.div>
      ) : auth.authenticated ? (
        <motion.div key="dash" className="fill" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
          <Dashboard onSignedOut={() => void refresh()} />
        </motion.div>
      ) : (
        <motion.div key="login" className="fill" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, scale: 0.98 }}>
          <Login hasPasskeys={auth.hasPasskeys} onSignedIn={() => void refresh()} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}
