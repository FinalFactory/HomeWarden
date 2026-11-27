import { describe, expect, it } from "vitest";
import { buildRows } from "../src/web/components/diffRows.js";

describe("buildRows", () => {
  it("numbers old and new lines and groups each change", () => {
    const rows = buildRows("a\nb\nc\n", "a\nB\nc\nd\n");
    expect(rows.map((r) => `${r.type}:${r.text}`)).toEqual(["ctx:a", "del:b", "add:B", "ctx:c", "add:d"]);
    expect(rows.find((r) => r.text === "b")).toEqual({ type: "del", text: "b", oldNo: 2, group: 1 });
    expect(rows.find((r) => r.text === "B")).toEqual({ type: "add", text: "B", newNo: 2, group: 2 });
    expect(rows.find((r) => r.text === "d")).toMatchObject({ newNo: 4 });
    const groups = rows.filter((r) => r.type !== "ctx").map((r) => r.group);
    expect(groups[0]).toBeLessThan(groups[2]);
  });

  it("treats a new file as all additions", () => {
    const rows = buildRows("", "x\ny");
    expect(rows.every((r) => r.type === "add")).toBe(true);
    expect(rows).toHaveLength(2);
  });

  it("returns only context for identical text", () => {
    expect(buildRows("same\n", "same\n").every((r) => r.type === "ctx")).toBe(true);
  });
});
