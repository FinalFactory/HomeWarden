import { memo, type ReactNode } from "react";

/**
 * Minimal, safe Markdown: fenced code, headings, bullet lists, inline code, bold.
 * Everything is rendered as React text; no HTML is ever injected.
 */
export const RichText = memo(function RichText({ text }: { text: string }) {
  const parts = text.split(/```/);
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 1) {
          const nl = part.indexOf("\n");
          const body = nl >= 0 ? part.slice(nl + 1) : part;
          return (
            <pre key={i} className="code-block">
              <code>{body.replace(/\n$/, "")}</code>
            </pre>
          );
        }
        return <Blocks key={i} text={part} />;
      })}
    </>
  );
});

/** Paragraphs (blank-line separated), `#` headings and `-`/`*` bullet lists. */
function Blocks({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let para: string[] = [];
  let list: string[] = [];
  const flushPara = () => {
    if (para.length) {
      out.push(
        <p key={out.length}>
          <Inline text={para.join("\n")} />
        </p>,
      );
    }
    para = [];
  };
  const flushList = () => {
    if (list.length) {
      const items = list;
      out.push(
        <ul key={out.length}>
          {items.map((l, i) => (
            <li key={i}>
              <Inline text={l} />
            </li>
          ))}
        </ul>,
      );
    }
    list = [];
  };
  for (const line of text.split("\n")) {
    const heading = /^\s*#{1,6}\s+(.+)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      out.push(
        <p key={out.length} className="md-h">
          <Inline text={heading[1]} />
        </p>,
      );
    } else if (bullet) {
      flushPara();
      list.push(bullet[1]);
    } else if (!line.trim()) {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return <>{out}</>;
}

function Inline({ text }: { text: string }) {
  const out: ReactNode[] = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(withBreaks(text.slice(last, m.index), k++));
    const token = m[0];
    out.push(token.startsWith("`") ? <code key={k++}>{token.slice(1, -1)}</code> : <strong key={k++}>{token.slice(2, -2)}</strong>);
    last = m.index + token.length;
  }
  if (last < text.length) out.push(withBreaks(text.slice(last), k++));
  return <>{out}</>;
}

function withBreaks(s: string, key: number) {
  const lines = s.split("\n");
  return (
    <span key={key}>
      {lines.map((l, i) => (
        <span key={i}>
          {i > 0 && <br />}
          {l}
        </span>
      ))}
    </span>
  );
}
