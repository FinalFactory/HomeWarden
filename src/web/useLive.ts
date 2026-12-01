import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { ChatItem, ClientEvent, ServerEvent, Snapshot } from "../shared/protocol";

/** Server snapshot plus the chat histories this dashboard has opened so far. */
export type LiveState = Snapshot & { chats: Record<string, ChatItem[]> };

function mapChat(state: LiveState, id: string, fn: (chat: ChatItem[]) => ChatItem[]): LiveState {
  const chat = state.chats[id];
  return chat ? { ...state, chats: { ...state.chats, [id]: fn(chat) } } : state;
}

function reduce(state: LiveState | null, ev: ServerEvent): LiveState | null {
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
      return { ...state, conversations: state.conversations.filter((c) => c.id !== ev.id), chats };
    }
    case "conversation.history":
      return { ...state, chats: { ...state.chats, [ev.id]: ev.chat } };
    case "chat.append": {
      const touched = {
        ...state,
        conversations: state.conversations.map((c) => (c.id === ev.conversationId ? { ...c, updatedAt: ev.item.time } : c)),
      };
      return mapChat(touched, ev.conversationId, (chat) => [...chat, ev.item]);
    }
    case "chat.delta":
      return mapChat(state, ev.conversationId, (chat) => chat.map((m) => (m.id === ev.id ? { ...m, text: m.text + ev.text } : m)));
    case "chat.update":
      return mapChat(state, ev.conversationId, (chat) => chat.map((m) => (m.id === ev.item.id ? ev.item : m)));
    case "doc.change":
      return { ...state, docs: [...state.docs, ev.change] };
    case "check.upsert": {
      const exists = state.checks.some((c) => c.id === ev.entry.id);
      return {
        ...state,
        checks: exists ? state.checks.map((c) => (c.id === ev.entry.id ? ev.entry : c)) : [...state.checks, ev.entry],
      };
    }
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
