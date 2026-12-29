import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { LIMITS, type ChatItem, type ClientEvent, type ServerEvent, type Snapshot } from "../shared/protocol";

/** Server snapshot plus the chat histories this dashboard has opened so far. */
export type LiveState = Snapshot & { chats: Record<string, ChatItem[]> };

type DeltaEvent = Extract<ServerEvent, { type: "chat.delta" }>;
type Action = ServerEvent | { type: "chat.deltas"; deltas: DeltaEvent[] };

function mapChat(state: LiveState, id: string, fn: (chat: ChatItem[]) => ChatItem[]): LiveState {
  const chat = state.chats[id];
  return chat ? { ...state, chats: { ...state.chats, [id]: fn(chat) } } : state;
}

function applyDelta(state: LiveState, ev: DeltaEvent): LiveState {
  if (!ev.text) return state;
  const chat = state.chats[ev.conversationId];
  if (!chat) return state;
  const idx = chat.findIndex((m) => m.id === ev.id);
  if (idx === -1) return state;
  const nextChat = chat.slice();
  const prev = nextChat[idx];
  nextChat[idx] = { ...prev, text: prev.text + ev.text };
  return { ...state, chats: { ...state.chats, [ev.conversationId]: nextChat } };
}

function reduce(state: LiveState | null, ev: Action): LiveState | null {
  // A new snapshot (also after a reconnect) drops loaded histories; the open chat is fetched again.
  if (ev.type === "snapshot") return { ...ev.state, chats: {} };
  if (!state) return state;
  switch (ev.type) {
    case "conversation.upsert": {
      const c = ev.conversation;
      const exists = state.conversations.some((x) => x.id === c.id);
      return { ...state, conversations: exists ? state.conversations.map((x) => (x.id === c.id ? c : x)) : [...state.conversations, c] };
    }
    case "conversation.remove": {
      const { [ev.id]: _gone, ...chats } = state.chats;
      const docs = state.docs.filter((d) => d.conversationId !== ev.id);
      const terminals = state.terminals.filter((t) => t.conversationId !== ev.id);
      return {
        ...state,
        conversations: state.conversations.filter((c) => c.id !== ev.id),
        docs: docs.length === state.docs.length ? state.docs : docs,
        terminals: terminals.length === state.terminals.length ? state.terminals : terminals,
        chats,
      };
    }
    case "conversation.history":
      return { ...state, chats: { ...state.chats, [ev.id]: ev.chat } };
    case "chat.append": {
      const touched = {
        ...state,
        conversations: state.conversations.map((c) => (c.id === ev.conversationId ? { ...c, updatedAt: ev.item.time } : c)),
      };
      return mapChat(touched, ev.conversationId, (chat) => [...chat, ev.item].slice(-LIMITS.maxChat));
    }
    case "chat.delta":
      return applyDelta(state, ev);
    case "chat.deltas": {
      let next = state;
      for (const d of ev.deltas) next = applyDelta(next, d);
      return next;
    }
    case "chat.update":
      return mapChat(state, ev.conversationId, (chat) => chat.map((m) => (m.id === ev.item.id ? ev.item : m)));
    case "doc.change":
      return { ...state, docs: [...state.docs, ev.change].slice(-LIMITS.maxDocs) };
    case "doc.remove": {
      const gone = new Set(ev.paths);
      const next = state.docs.filter((d) => !gone.has(d.path));
      return next.length === state.docs.length ? state : { ...state, docs: next };
    }
    case "docs.clear":
      return state.docs.length === 0 ? state : { ...state, docs: [] };
    case "check.upsert": {
      const exists = state.checks.some((c) => c.id === ev.entry.id);
      return {
        ...state,
        checks: exists
          ? state.checks.map((c) => (c.id === ev.entry.id ? ev.entry : c))
          : [...state.checks, ev.entry].slice(-LIMITS.maxChecks),
      };
    }
    case "terminal.upsert": {
      const exists = state.terminals.some((t) => t.id === ev.entry.id);
      return {
        ...state,
        terminals: exists
          ? state.terminals.map((t) => (t.id === ev.entry.id ? ev.entry : t))
          : [...state.terminals, ev.entry].slice(-LIMITS.maxTerminals),
      };
    }
    case "terminal.remove": {
      const next = state.terminals.filter((t) => t.connection !== ev.connection);
      return next.length === state.terminals.length ? state : { ...state, terminals: next };
    }
    case "terminals.clear":
      return state.terminals.length === 0 ? state : { ...state, terminals: [] };
    case "settings":
      return { ...state, settings: ev.settings };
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
    let pendingDeltas: DeltaEvent[] = [];
    let rafId: number | null = null;

    const dropDeltas = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      pendingDeltas = [];
    };

    const flushDeltas = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (pendingDeltas.length === 0) return;
      const batch = pendingDeltas;
      pendingDeltas = [];
      if (batch.length === 1) {
        dispatch(batch[0]);
      } else {
        dispatch({ type: "chat.deltas", deltas: batch });
      }
    };

    const enqueueDelta = (ev: DeltaEvent) => {
      const last = pendingDeltas[pendingDeltas.length - 1];
      if (last && last.conversationId === ev.conversationId && last.id === ev.id) {
        last.text += ev.text;
      } else {
        pendingDeltas.push({ ...ev });
      }
      if (rafId === null) {
        rafId = window.requestAnimationFrame(flushDeltas);
      }
    };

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
          const ev = JSON.parse(e.data as string) as ServerEvent;
          if (ev.type === "chat.delta") {
            enqueueDelta(ev);
          } else if (ev.type === "snapshot") {
            dropDeltas();
            dispatch(ev);
          } else {
            flushDeltas();
            dispatch(ev);
          }
        } catch {
          /* ignore malformed frames */
        }
      };
      ws.onclose = async (e) => {
        socketRef.current = null;
        if (stopped) {
          dropDeltas();
          return;
        }
        flushDeltas();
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
      dropDeltas();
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
