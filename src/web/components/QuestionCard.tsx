import { useState } from "react";
import { motion } from "motion/react";
import { LIMITS, type AgentQuestion, type ChatItem, type ClientEvent, type QuestionState } from "../../shared/protocol";

interface Props {
  item: ChatItem;
  conversationId: string;
  send: (ev: ClientEvent) => boolean;
}

/** What the owner picked for one question. `other` is null until "Other" is chosen. */
interface Pick {
  labels: string[];
  other: string | null;
}

const CLOSED: Record<Exclude<QuestionState, "open" | "answered">, string> = {
  replied: "Answered in the chat.",
  skipped: "Skipped.",
  expired: "No answer in time.",
  cancelled: "Cancelled.",
};

function answerOf(p: Pick | undefined): string {
  if (!p) return "";
  return [...p.labels, p.other?.trim() ?? ""].filter(Boolean).join(", ");
}

/** The agent's multiple-choice questions, answered right in the chat. */
export function QuestionCard({ item, conversationId, send }: Props) {
  const ask = item.ask!;
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  const [sent, setSent] = useState(false);
  const open = ask.state === "open" && !sent;
  const complete = ask.questions.every((q) => answerOf(picks[q.question]).length > 0);

  function toggle(q: AgentQuestion, label: string | null) {
    setPicks((all) => {
      const cur = all[q.question] ?? { labels: [], other: null };
      let next: Pick;
      if (label === null) {
        next = q.multiSelect ? { ...cur, other: cur.other === null ? "" : null } : { labels: [], other: "" };
      } else if (q.multiSelect) {
        next = { ...cur, labels: cur.labels.includes(label) ? cur.labels.filter((l) => l !== label) : [...cur.labels, label] };
      } else {
        next = { labels: [label], other: null };
      }
      return { ...all, [q.question]: next };
    });
  }

  function submit(answers: Record<string, string> | null) {
    if (send({ type: "question.answer", conversationId, id: item.id, answers })) setSent(true);
  }

  return (
    <motion.div
      className={`msg-question ${open ? "open" : ""}`}
      layout="position"
      initial={{ opacity: 0, y: 10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: "spring", stiffness: 380, damping: 30 }}
    >
      <div className="q-title">
        <QuestionIcon />
        {ask.questions.length > 1 ? `The agent has ${ask.questions.length} questions` : "The agent asks"}
      </div>

      {ask.questions.map((q) => {
        const pick = picks[q.question];
        const answer = ask.answers?.[q.question];
        return (
          <div key={q.question} className="q-item" role="group" aria-label={q.question}>
            <p className="q-text">
              {q.header && <span className="q-chip">{q.header}</span>}
              {q.question}
            </p>
            {open ? (
              <div className="q-options" role={q.multiSelect ? "group" : "radiogroup"}>
                {q.options.map((o) => (
                  <button
                    key={o.label}
                    type="button"
                    role={q.multiSelect ? "checkbox" : "radio"}
                    aria-checked={pick?.labels.includes(o.label) ?? false}
                    className={`q-opt ${pick?.labels.includes(o.label) ? "on" : ""}`}
                    onClick={() => toggle(q, o.label)}
                  >
                    <strong>{o.label}</strong>
                    {o.description && <span>{o.description}</span>}
                  </button>
                ))}
                <button
                  type="button"
                  role={q.multiSelect ? "checkbox" : "radio"}
                  aria-checked={pick?.other != null}
                  className={`q-opt ${pick?.other != null ? "on" : ""}`}
                  onClick={() => toggle(q, null)}
                >
                  <strong>Other</strong>
                  <span>Write your own answer</span>
                </button>
                {pick?.other != null && (
                  <input
                    className="q-other"
                    autoFocus
                    value={pick.other}
                    maxLength={LIMITS.answerChars}
                    placeholder="Your answer"
                    onChange={(e) => setPicks((all) => ({ ...all, [q.question]: { ...pick, other: e.target.value } }))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && complete) submit(Object.fromEntries(ask.questions.map((x) => [x.question, answerOf(picks[x.question])])));
                    }}
                  />
                )}
              </div>
            ) : (
              ask.state === "answered" && answer && <p className="q-answer">{answer}</p>
            )}
          </div>
        );
      })}

      {open ? (
        <div className="q-actions">
          <span className="muted small">Or just type your answer in the chat.</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => submit(null)}>
            Skip
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!complete}
            onClick={() => submit(Object.fromEntries(ask.questions.map((q) => [q.question, answerOf(picks[q.question])])))}
          >
            {ask.questions.length > 1 ? "Send answers" : "Send answer"}
          </button>
        </div>
      ) : (
        ask.state !== "answered" && <p className="muted small q-closed">{ask.state === "open" ? "Sending..." : CLOSED[ask.state]}</p>
      )}
    </motion.div>
  );
}

function QuestionIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="10" />
      <path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01" />
    </svg>
  );
}
