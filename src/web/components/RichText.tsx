import { memo, type ReactNode } from "react";
import { parseBlocks, type TableAlign } from "./richTextBlocks";

/**
 * Minimal, safe Markdown: fenced code, headings, bullet lists, tables, inline code, bold.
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

function alignClass(align: TableAlign | undefined) {
  return align ? `md-align-${align}` : undefined;
}

/** Paragraphs (blank-line separated), `#` headings, `-`/`*` bullet lists, and GFM tables. */
function Blocks({ text }: { text: string }) {
  const blocks = parseBlocks(text);
  return (
    <>
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "heading":
            return (
              <p key={idx} className="md-h">
                <Inline text={block.text} />
              </p>
            );
          case "list":
            return (
              <ul key={idx}>
                {block.items.map((item, i) => (
                  <li key={i}>
                    <Inline text={item} />
                  </li>
                ))}
              </ul>
            );
          case "table":
            return (
              <div key={idx} className="md-table-wrap">
                <table className="md-table">
                  <thead>
                    <tr>
                      {block.headers.map((header, ci) => (
                        <th key={ci} className={alignClass(block.align[ci])}>
                          <Inline text={header} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  {block.rows.length > 0 && (
                    <tbody>
                      {block.rows.map((row, ri) => (
                        <tr key={ri}>
                          {row.map((cell, ci) => (
                            <td key={ci} className={alignClass(block.align[ci])}>
                              <Inline text={cell} />
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  )}
                </table>
              </div>
            );
          case "paragraph":
            return (
              <p key={idx}>
                <Inline text={block.text} />
              </p>
            );
        }
      })}
    </>
  );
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
