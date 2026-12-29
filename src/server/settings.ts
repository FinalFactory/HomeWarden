import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { AUTO_APPROVE_LEVELS, EFFORTS, type AgentSettings } from "../shared/protocol.js";
import { JsonFile } from "./store.js";

/** Model IDs come from the gateway or the browser; keep them to plain identifier characters. */
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,99}$/;

const ChoiceSchema = z.object({ model: z.string().regex(MODEL_ID), effort: z.enum(EFFORTS) });
export const SettingsSchema = z.object({
  worker: ChoiceSchema,
  checker: ChoiceSchema,
  autoApprove: z.enum(AUTO_APPROVE_LEVELS).default("mid"),
});

type Listener = (settings: AgentSettings) => void;

/**
 * Model and effort for the worker and the checker. Env values are the defaults; the
 * owner's choices from the dashboard are stored in HW_DATA_DIR/settings.json.
 */
export class SettingsStore {
  private readonly file: JsonFile<Partial<AgentSettings>>;
  private readonly listeners = new Set<Listener>();

  constructor(
    dataDir: string,
    private readonly defaults: AgentSettings,
  ) {
    this.file = new JsonFile(path.join(dataDir, "settings.json"), () => ({}));
  }

  get(): AgentSettings {
    const stored = this.file.read();
    const merged = {
      worker: { ...this.defaults.worker, ...stored.worker },
      checker: { ...this.defaults.checker, ...stored.checker },
      autoApprove: stored.autoApprove ?? this.defaults.autoApprove,
    };
    const parsed = SettingsSchema.safeParse(merged);
    return parsed.success ? parsed.data : this.defaults;
  }

  set(next: AgentSettings): AgentSettings {
    const value = SettingsSchema.parse(next);
    this.file.write(value);
    for (const fn of this.listeners) fn(value);
    return value;
  }

  onChange(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export const FALLBACK_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];

/** Models offered in the dashboard: whatever the gateway lists, else a built-in list. */
export class ModelCatalog {
  private cache: { at: number; ttl: number; ids: string[] } | null = null;

  constructor(private readonly client: Anthropic) {}

  async list(): Promise<string[]> {
    const now = Date.now();
    if (this.cache && now - this.cache.at < this.cache.ttl) return this.cache.ids;
    try {
      const ids: string[] = [];
      for await (const m of this.client.models.list({ limit: 100 })) {
        if (MODEL_ID.test(m.id) && !ids.includes(m.id)) ids.push(m.id);
        if (ids.length >= 200) break;
      }
      const sorted = sortModels(ids.length ? ids : FALLBACK_MODELS);
      this.cache = { at: now, ttl: 10 * 60_000, ids: sorted };
    } catch (err) {
      console.warn(`[models] gateway model list failed: ${(err as Error).message}`);
      this.cache = { at: now, ttl: 60_000, ids: FALLBACK_MODELS };
    }
    return this.cache.ids;
  }
}

/** Claude models first, then everything else, each group alphabetical. */
export function sortModels(ids: string[]): string[] {
  const claude = ids.filter((id) => id.startsWith("claude-")).sort();
  const other = ids.filter((id) => !id.startsWith("claude-")).sort();
  return [...claude, ...other];
}
