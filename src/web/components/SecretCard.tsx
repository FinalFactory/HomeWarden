import { useEffect, useState } from "react";
import { motion } from "motion/react";
import { LIMITS, SECRET_NAME_RE, type ChatItem, type ClientEvent, type SecretState } from "../../shared/protocol";

type Send = (ev: ClientEvent) => boolean;

const CLOSED: Record<Exclude<SecretState, "requested" | "held">, string> = {
  skipped: "Skipped. The agent got no value.",
  cancelled: "Cancelled.",
  expired: "Gone: HomeWarden only keeps a secret for an hour, and never across a restart.",
  forgotten: "Forgotten. HomeWarden no longer holds the value.",
  replaced: "Replaced by a newer secret with the same name.",
};

/** A secret the agent asked for or the owner stored. The value never comes back to the browser. */
export function SecretCard({ item, conversationId, send }: { item: ChatItem; conversationId: string; send: Send }) {
  const card = item.secret!;
  const [sent, setSent] = useState(false);
  const open = card.state === "requested" && !sent;
  const held = card.state === "held";

  return (
    <motion.div
      className={`msg-secret ${open ? "open" : ""} ${held ? "held" : ""}`}
      layout="position"
      initial={{ opacity: 0, y: 10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: "spring", stiffness: 380, damping: 30 }}
    >
      <div className="s-title">
        <KeyIcon />
        {card.from === "agent" ? "The agent needs a secret" : "You stored a secret"}
        <code className="s-name">{card.name}</code>
        {card.expiresAt && (open || held) && <Remaining until={card.expiresAt} />}
      </div>

      {card.reason && (
        <p className="s-reason">
          <span className="muted small">Agent's reason: </span>
          {card.reason}
        </p>
      )}

      {open && (
        <SecretForm
          fixedName={card.name}
          submitLabel="Give to HomeWarden"
          onSubmit={(name, value) => {
            const ok = send({ type: "secret.provide", conversationId, name, value, requestId: item.id });
            if (ok) setSent(true);
            return ok;
          }}
          onSkip={() => {
            if (send({ type: "secret.skip", conversationId, id: item.id })) setSent(true);
          }}
        />
      )}
      {card.state === "requested" && sent && <p className="muted small s-closed">Sending...</p>}

      {held && (
        <>
          <p className="muted small s-closed">
            HomeWarden holds the value in memory. The agent can't read it; it can only write it into a file, and each write waits for your approval.
          </p>
          <Placements card={card} />
          <div className="s-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => send({ type: "secret.forget", conversationId, id: item.id })}>
              Forget now
            </button>
          </div>
        </>
      )}

      {card.state !== "requested" && card.state !== "held" && (
        <>
          <Placements card={card} />
          <p className="muted small s-closed">{CLOSED[card.state]}</p>
        </>
      )}
    </motion.div>
  );
}

function Placements({ card }: { card: NonNullable<ChatItem["secret"]> }) {
  if (card.placements.length === 0 && !card.redactions) return null;
  return (
    <ul className="s-placements">
      {card.placements.map((p) => (
        <li key={`${p.target}-${p.time}`}>
          Written to <code>{p.target}</code> <span className="muted small">{new Date(p.time).toLocaleTimeString()}</span>
        </li>
      ))}
      {!!card.redactions && (
        <li className="s-warn">
          Hidden from tool output {card.redactions} {card.redactions === 1 ? "time" : "times"} before the agent could read it.
        </li>
      )}
    </ul>
  );
}

/**
 * Name and value fields. The value lives in this component's state until it is sent, then is
 * cleared; nothing stores it in the browser, and password managers are told to keep out.
 */
export function SecretForm({
  fixedName,
  submitLabel,
  onSubmit,
  onSkip,
  onCancel,
}: {
  fixedName?: string;
  submitLabel: string;
  onSubmit: (name: string, value: string) => boolean;
  onSkip?: () => void;
  onCancel?: () => void;
}) {
  const [name, setName] = useState(fixedName ?? "");
  const [value, setValue] = useState("");
  const [multiline, setMultiline] = useState(false);
  const trimmed = value.trim();
  const nameOk = SECRET_NAME_RE.test(name);
  const valueOk = trimmed.length >= LIMITS.secretMinChars && trimmed.length <= LIMITS.secretMaxChars;
  const valueHint = trimmed.length > 0 && trimmed.length < LIMITS.secretMinChars ? `At least ${LIMITS.secretMinChars} characters.` : null;

  function submit() {
    if (!nameOk || !valueOk) return;
    if (onSubmit(name, value)) setValue("");
  }

  const fieldProps = {
    value,
    autoComplete: "off",
    spellCheck: false,
    autoCapitalize: "off",
    autoCorrect: "off",
    "data-1p-ignore": "true",
    "data-lpignore": "true",
    "data-bwignore": "true",
    "aria-label": `Value of ${name || "the secret"}`,
    placeholder: "Paste the secret value",
    maxLength: LIMITS.secretMaxChars + 1_024,
  } as const;

  return (
    <form
      className="s-form"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {fixedName === undefined && (
        <input
          className="s-name-input mono"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Name, e.g. HA_TOKEN"
          aria-label="Secret name"
          maxLength={48}
          autoComplete="off"
          spellCheck={false}
          autoFocus
        />
      )}
      {multiline ? (
        <textarea {...fieldProps} className="s-value mono masked" rows={4} onChange={(e) => setValue(e.target.value)} />
      ) : (
        <input {...fieldProps} className="s-value mono" type="password" autoFocus={fixedName !== undefined} onChange={(e) => setValue(e.target.value)} />
      )}
      <div className="s-actions">
        <label className="s-toggle muted small">
          <input type="checkbox" checked={multiline} onChange={(e) => setMultiline(e.target.checked)} /> Several lines (keys, certificates)
        </label>
        {name && !nameOk && <span className="s-hint small">Letters, digits, _ . - only; start with a letter.</span>}
        {valueHint && <span className="s-hint small">{valueHint}</span>}
        {onCancel && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
            Cancel
          </button>
        )}
        {onSkip && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onSkip}>
            Skip
          </button>
        )}
        <button type="submit" className="btn btn-primary btn-sm" disabled={!nameOk || !valueOk}>
          {submitLabel}
        </button>
      </div>
    </form>
  );
}

function Remaining({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const left = Math.max(0, until - now);
  const m = Math.floor(left / 60000);
  const s = Math.floor((left % 60000) / 1000);
  return (
    <span className="s-timer muted small" title="Time left">
      {m}:{String(s).padStart(2, "0")}
    </span>
  );
}

export function KeyIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="m10.7 12.3 9.8-9.8M17 6l3 3M14.5 8.5l2 2" />
    </svg>
  );
}
