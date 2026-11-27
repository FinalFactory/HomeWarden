import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { ClientEvent, ServerEvent, Snapshot } from "../shared/protocol";

function reduce(state: Snapshot | null, ev: ServerEvent): Snapshot | null {
  if (ev.type === "snapshot") return ev.state;
  if (!state) return state;
  switch (ev.type) {
    case "chat.append":
      return { ...state, chat: [...state.chat, ev.item] };
    case "chat.delta":
      return {
        ...state,
        chat: state.chat.map((m) => (m.id === ev.id ? { ...m, text: m.text + ev.text } : m)),
      };
    case "chat.update":
      return { ...state, chat: state.chat.map((m) => (m.id === ev.item.id ? ev.item : m)) };
    case "doc.change":
      return { ...state, docs: [...state.docs, ev.change] };
    case "check.upsert": {
      const exists = state.checks.some((c) => c.id === ev.entry.id);
      return {
        ...state,
        checks: exists ? state.checks.map((c) => (c.id === ev.entry.id ? ev.entry : c)) : [...state.checks, ev.entry],
      };
    }
    case "status":
      return { ...state, status: ev.status };
    case "usage":
      return { ...state, usage: ev.usage };
    case "reset":
      return { ...state, chat: [], docs: [], checks: [] };
  }
}

export type Connection = "connecting" | "open" | "closed";

/**
 * Live connection to the server. Reconnects with backoff; calls onUnauthorized when
 * the session ended so the app can show the login screen.
 */
export function useLive(onUnauthorized: () => void) {
  const [state, dispatch] = useReducer(reduce, null);
  const [connection, setConnection] = useState<Connection>("connecting");
  const socketRef = useRef<WebSocket | null>(null);
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  useEffect(() => {
    let stopped = false;
    let attempt = 0;
    let timer: number | undefined;

    const connect = () => {
      setConnection("connecting");
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${location.host}/ws`);
      socketRef.current = ws;
      ws.onopen = () => {
        attempt = 0;
        setConnection("open");
      };
      ws.onmessage = (e) => {
        try {
          dispatch(JSON.parse(e.data as string) as ServerEvent);
        } catch {
          /* ignore malformed frames */
        }
      };
      ws.onclose = async (e) => {
        socketRef.current = null;
        if (stopped) return;
        setConnection("closed");
        if (e.code === 4401) return onUnauthorizedRef.current();
        // A failed upgrade gives no status; ask the API whether we are still signed in.
        try {
          const res = await fetch("/api/auth/state", { credentials: "same-origin" });
          const s = (await res.json()) as { authenticated: boolean };
          if (!s.authenticated) return onUnauthorizedRef.current();
        } catch {
          /* server unreachable: keep retrying */
        }
        attempt += 1;
        timer = window.setTimeout(connect, Math.min(15_000, 500 * 2 ** attempt));
      };
    };

    connect();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      socketRef.current?.close();
    };
  }, []);

  const send = useCallback((ev: ClientEvent) => {
    const ws = socketRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(ev));
      return true;
    }
    return false;
  }, []);

  return { state, connection, send };
}
