import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsStore, sortModels } from "../src/server/settings.js";
import type { AgentSettings } from "../src/shared/protocol.js";

const defaults: AgentSettings = {
  worker: { model: "claude-opus-5-5", effort: "high" },
  checker: { model: "claude-opus-5-5", effort: "medium" },
  autoApprove: "mid",
};

describe("SettingsStore", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const fresh = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-settings-"));
    dirs.push(dir);
    return { dir, store: new SettingsStore(dir, defaults) };
  };

  it("starts from the env defaults and persists changes", () => {
    const { dir, store } = fresh();
    expect(store.get()).toEqual(defaults);
    const seen: AgentSettings[] = [];
    store.onChange((s) => seen.push(s));
    const next: AgentSettings = { ...defaults, checker: { model: "claude-sonnet-5-5", effort: "low" }, autoApprove: "high" };
    store.set(next);
    expect(seen).toEqual([next]);
    expect(new SettingsStore(dir, defaults).get()).toEqual(next);
  });

  it("defaults autoApprove when reading an older settings.json without it", () => {
    const { dir, store } = fresh();
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ worker: { model: "claude-sonnet-5-5", effort: "medium" }, checker: { model: "claude-haiku-5-5", effort: "low" } }),
    );
    expect(store.get().autoApprove).toBe("mid");
  });

  it("rejects invalid values and falls back from a damaged file", () => {
    const { dir, store } = fresh();
    expect(() => store.set({ ...defaults, worker: { model: "bad model\n", effort: "high" } })).toThrow();
    expect(() => store.set({ ...defaults, worker: { model: "claude-x", effort: "turbo" as never } })).toThrow();
    expect(() => store.set({ ...defaults, autoApprove: "yolo" as never })).toThrow();
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ worker: { effort: "turbo" } }));
    expect(store.get()).toEqual(defaults);
  });
});

describe("sortModels", () => {
  it("lists Claude models first", () => {
    expect(sortModels(["gpt-x", "claude-sonnet-5-5", "gemini-y", "claude-opus-5-5"])).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "gemini-y",
      "gpt-x",
    ]);
  });
});
