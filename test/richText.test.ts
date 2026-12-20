import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RichText } from "../src/web/components/RichText.js";
import { parseBlocks, parseTableDelimiter, splitTableRow } from "../src/web/components/richTextBlocks.js";

describe("richTextBlocks", () => {
  it("parses a GFM pipe table with inline formatting", () => {
    const md = [
      "| Check | Result |",
      "|---|---|",
      "| NVIDIA driver | Plugin installed, driver **580.126.18**. Device IDs `2482` and `2207`. |",
      "| `/boot/config/go` | Only the `br_netfilter` lines for the Gitea runners. |",
      "| Frigate | Uses `--gpus=all` with `NVIDIA_VISIBLE_DEVICES=all`. |",
    ].join("\n");

    expect(parseBlocks(md)).toEqual([
      {
        type: "table",
        headers: ["Check", "Result"],
        align: [undefined, undefined],
        rows: [
          ["NVIDIA driver", "Plugin installed, driver **580.126.18**. Device IDs `2482` and `2207`."],
          ["`/boot/config/go`", "Only the `br_netfilter` lines for the Gitea runners."],
          ["Frigate", "Uses `--gpus=all` with `NVIDIA_VISIBLE_DEVICES=all`."],
        ],
      },
    ]);
  });

  it("supports tables without outer pipes and parses column alignments", () => {
    const md = [
      "Service | Port | Status | Notes",
      ":---|:---:|---:|---",
      "nginx | 443 | ok | tls",
    ].join("\n");

    expect(parseBlocks(md)).toEqual([
      {
        type: "table",
        headers: ["Service", "Port", "Status", "Notes"],
        align: ["left", "center", "right", undefined],
        rows: [["nginx", "443", "ok", "tls"]],
      },
    ]);
  });

  it("handles escaped pipes and pipes inside inline code spans", () => {
    expect(splitTableRow("| `ps aux | grep nginx` | a \\| b | `x \\| y` |")).toEqual([
      "`ps aux | grep nginx`",
      "a | b",
      "`x | y`",
    ]);
    expect(splitTableRow("| a | |")).toEqual(["a", ""]);
    expect(splitTableRow("| a | b\\|")).toEqual(["a", "b|"]);
    expect(splitTableRow("run `a | b` now")).toBeNull();
    expect(splitTableRow("|")).toBeNull();
  });

  it("pads short rows and truncates extra cells to match header columns", () => {
    const md = [
      "| A | B | C |",
      "|---|---|---|",
      "| 1 |",
      "| 1 | 2 | 3 | 4 |",
    ].join("\n");

    expect(parseBlocks(md)).toEqual([
      {
        type: "table",
        headers: ["A", "B", "C"],
        align: [undefined, undefined, undefined],
        rows: [
          ["1", "", ""],
          ["1", "2", "3"],
        ],
      },
    ]);
  });

  it("handles streaming header-only tables and adjacent blocks without blank lines", () => {
    const md = [
      "Summary:",
      "| Host | State |",
      "|---|---|",
      "| nas | up |",
      "Next steps:",
      "- Reboot host",
    ].join("\n");

    expect(parseBlocks(md)).toEqual([
      { type: "paragraph", text: "Summary:" },
      { type: "table", headers: ["Host", "State"], align: [undefined, undefined], rows: [["nas", "up"]] },
      { type: "paragraph", text: "Next steps:" },
      { type: "list", items: ["Reboot host"] },
    ]);

    expect(parseBlocks("| Check | Result |\n|---|---|")).toEqual([
      { type: "table", headers: ["Check", "Result"], align: [undefined, undefined], rows: [] },
    ]);
  });

  it("does not misparse non-tables or mismatched delimiter rows", () => {
    expect(parseTableDelimiter("|---|", 2)).toBeNull();
    expect(parseTableDelimiter("---", 1)).toBeNull();

    expect(parseBlocks("Title\n---\nbody")).toEqual([
      { type: "paragraph", text: "Title\n---\nbody" },
    ]);

    expect(parseBlocks("| A | B |\n|---|\n| 1 | 2 |")).toEqual([
      { type: "paragraph", text: "| A | B |\n|---|\n| 1 | 2 |" },
    ]);
  });

  it("handles CRLF line endings", () => {
    const md = "| A | B |\r\n|---|---|\r\n| 1 | 2 |";
    expect(parseBlocks(md)).toEqual([
      { type: "table", headers: ["A", "B"], align: [undefined, undefined], rows: [["1", "2"]] },
    ]);
  });
});

describe("RichText", () => {
  it("renders a GFM table with inline bold, code, and alignment classes", () => {
    const md = [
      "| Check | Result | Count |",
      "|:---|---|:---:|",
      "| `/boot/config/go` | Driver **580.126.18** (`2482`) | 2 |",
    ].join("\n");

    const html = renderToStaticMarkup(createElement(RichText, { text: md }));

    expect(html).toContain('<div class="md-table-wrap"><table class="md-table">');
    expect(html).toContain('<th class="md-align-left"><span><span>Check</span></span></th>');
    expect(html).toContain("<th><span><span>Result</span></span></th>");
    expect(html).toContain('<th class="md-align-center"><span><span>Count</span></span></th>');
    expect(html).toContain("<code>/boot/config/go</code>");
    expect(html).toContain("<strong>580.126.18</strong>");
    expect(html).toContain("<code>2482</code>");
  });

  it("keeps tables inside fenced code blocks as raw code", () => {
    const md = "```markdown\n| A | B |\n|---|---|\n| 1 | 2 |\n```";
    const html = renderToStaticMarkup(createElement(RichText, { text: md }));

    expect(html).toContain('<pre class="code-block"><code>');
    expect(html).not.toContain("<table");
  });

  it("escapes raw HTML inside table cells", () => {
    const md = "| Key | Val |\n|---|---|\n| `<img src=x>` | <script>alert(1)</script> |";
    const html = renderToStaticMarkup(createElement(RichText, { text: md }));

    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("<code>&lt;img src=x&gt;</code>");
  });
});
