import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  HOST_KINDS,
  HOST_PATTERNS,
  type AgentChoice,
  type AgentSettings,
  type Effort,
  type HostInfo,
  LIMITS,
  type HostKind,
  type HostNote,
  type HostSetup,
  type SealedFile,
  type UpdateApplyPhase,
  type UpdateInfo,
} from "../../shared/protocol";
import { api, ApiError, type HostInput, type HostsInfo, type SettingsInfo, type TestResult } from "../api";
import { timeAgo } from "./ChatSwitcher";
import { RichText } from "./RichText";

export type SettingsTab = "models" | "hosts" | "secrets" | "update";

export function SettingsDialog(props: { initialTab: SettingsTab; settings: AgentSettings; onClose: () => void }) {
  const { onClose } = props;
  const [tab, setTab] = useState<SettingsTab>(props.initialTab);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <motion.div className="overlay" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose}>
      <motion.div
        className="dialog dialog-wide"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        initial={{ y: 30, opacity: 0, scale: 0.97 }}
        animate={{ y: 0, opacity: 1, scale: 1 }}
        exit={{ y: 20, opacity: 0, scale: 0.97 }}
        transition={{ type: "spring", stiffness: 300, damping: 28 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-head">
          <h2>Settings</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <div className="seg seg-tabs" role="tablist">
          <button role="tab" aria-selected={tab === "models"} className={tab === "models" ? "on" : ""} onClick={() => setTab("models")}>
            Models
          </button>
          <button role="tab" aria-selected={tab === "hosts"} className={tab === "hosts" ? "on" : ""} onClick={() => setTab("hosts")}>
            Hosts
          </button>
          <button role="tab" aria-selected={tab === "secrets"} className={tab === "secrets" ? "on" : ""} onClick={() => setTab("secrets")}>
            Secrets
          </button>
          <button role="tab" aria-selected={tab === "update"} className={tab === "update" ? "on" : ""} onClick={() => setTab("update")}>
            Update
          </button>
        </div>
        {tab === "models" ? (
          <ModelsTab settings={props.settings} />
        ) : tab === "hosts" ? (
          <HostsTab />
        ) : tab === "secrets" ? (
          <SecretsTab />
        ) : (
          <UpdateTab />
        )}
      </motion.div>
    </motion.div>
  );
}

/* ---------- Models ---------- */

const EFFORT_HINT: Record<Effort, string> = {
  low: "fast, cheapest",
  medium: "balanced",
  high: "thorough",
  xhigh: "very thorough",
  max: "deepest, slowest",
};

function ModelsTab({ settings }: { settings: AgentSettings }) {
  const [info, setInfo] = useState<SettingsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<"worker" | "checker" | null>(null);

  useEffect(() => {
    api.get<SettingsInfo>("/api/settings").then(setInfo, (e: Error) => setError(e.message));
  }, []);

  async function change(role: "worker" | "checker", patch: Partial<AgentChoice>) {
    setError(null);
    try {
      await api.post("/api/settings", { ...settings, [role]: { ...settings[role], ...patch } });
      setSaved(role);
      setTimeout(() => setSaved((s) => (s === role ? null : s)), 1500);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const models = info?.models ?? [];
  const efforts = info?.efforts ?? (["low", "medium", "high", "xhigh", "max"] as Effort[]);
  return (
    <>
      <AgentCard
        title="Chat agent"
        about="Talks with you and runs tools. Changes apply to the running conversation."
        dot="dot-teal"
        choice={settings.worker}
        models={models}
        efforts={efforts}
        saved={saved === "worker"}
        onChange={(p) => void change("worker", p)}
      />
      <AgentCard
        title="Checker"
        about="Reviews every action. It has no tools and sees only your messages plus the action. Applies to the next check."
        dot="dot-violet"
        choice={settings.checker}
        models={models}
        efforts={efforts}
        saved={saved === "checker"}
        onChange={(p) => void change("checker", p)}
      />
      <p className="hint">Higher effort thinks longer: better on hard tasks, slower and more expensive. Models come from your gateway.</p>
      {error && <p className="alert">{error}</p>}
    </>
  );
}

function AgentCard(props: {
  title: string;
  about: string;
  dot: string;
  choice: AgentChoice;
  models: string[];
  efforts: Effort[];
  saved: boolean;
  onChange: (patch: Partial<AgentChoice>) => void;
}) {
  const options = props.models.includes(props.choice.model) ? props.models : [props.choice.model, ...props.models];
  return (
    <section className="dialog-section card">
      <div className="section-head">
        <h3>
          <i className={`dot ${props.dot}`} /> {props.title}
        </h3>
        <AnimatePresence>
          {props.saved && (
            <motion.span className="tag tag-new" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              Saved
            </motion.span>
          )}
        </AnimatePresence>
      </div>
      <p className="hint">{props.about}</p>
      <label className="field">
        <span>Model</span>
        <select value={props.choice.model} onChange={(e) => props.onChange({ model: e.target.value })}>
          {options.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </label>
      <div className="field">
        <span>Effort</span>
        <div className="seg" role="radiogroup" aria-label={`${props.title} effort`}>
          {props.efforts.map((e) => (
            <button
              key={e}
              role="radio"
              aria-checked={props.choice.effort === e}
              className={props.choice.effort === e ? "on" : ""}
              title={EFFORT_HINT[e]}
              onClick={() => props.choice.effort !== e && props.onChange({ effort: e })}
            >
              {e}
            </button>
          ))}
        </div>
        <span className="hint">{EFFORT_HINT[props.choice.effort]}</span>
      </div>
    </section>
  );
}

/* ---------- Hosts ---------- */

const KINDS: Record<HostKind, { label: string; about: string; name: string; address: string }> = {
  linux: { label: "Linux server or VM", about: "Debian, Ubuntu, Alpine… one command sets it up", name: "docker1", address: "192.168.1.20" },
  proxmox: { label: "Proxmox VE host", about: "The hypervisor itself; the agent can use pct and qm", name: "pve1", address: "192.168.1.10" },
  lxc: { label: "Proxmox LXC", about: "A container; set up from the Proxmox host with pct exec", name: "pihole", address: "192.168.1.5" },
  unraid: { label: "Unraid", about: "Key is kept on the flash drive; logs in as root", name: "tower", address: "192.168.1.30" },
  haos: { label: "Home Assistant OS", about: "Through the SSH add-on: ha CLI and /config", name: "homeassistant", address: "homeassistant.local" },
  other: { label: "Other device", about: "NAS, router… add the key by hand", name: "nas", address: "192.168.1.40" },
};
/** Kinds the setup script handles; only these can create a user with sudo. */
const SCRIPT_KINDS: ReadonlySet<HostKind> = new Set(["linux", "proxmox", "lxc"]);

type HostView = { kind: "list" } | { kind: "form"; host?: HostInfo } | { kind: "detail"; id: string };

function HostsTab() {
  const [data, setData] = useState<HostsInfo | null>(null);
  const [view, setView] = useState<HostView>({ kind: "list" });
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.get<HostsInfo>("/api/hosts"));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (!data) return error ? <p className="alert">{error}</p> : <div className="spinner" aria-label="Loading" />;

  if (view.kind === "form") {
    return (
      <HostForm
        host={view.host}
        onCancel={() => setView(view.host ? { kind: "detail", id: view.host.id } : { kind: "list" })}
        onSaved={async (host) => {
          await load();
          setView({ kind: "detail", id: host.id });
        }}
      />
    );
  }

  const current = view.kind === "detail" ? data.hosts.find((h) => h.id === view.id) : undefined;
  if (current) {
    return (
      <HostDetail
        host={current}
        onBack={() => setView({ kind: "list" })}
        onEdit={() => setView({ kind: "form", host: current })}
        onChanged={load}
        onRemoved={async () => {
          await load();
          setView({ kind: "list" });
        }}
      />
    );
  }

  return (
    <>
      {!data.publicKey && (
        <p className="alert">HomeWarden has no SSH key yet. Install openssh-client in its container and restart the service.</p>
      )}
      <section className="dialog-section">
        <div className="section-head">
          <h3>Machines the agent can reach</h3>
          <button className="btn btn-primary btn-sm" onClick={() => setView({ kind: "form" })} disabled={!data.publicKey}>
            Add host
          </button>
        </div>
        {data.hosts.length === 0 ? (
          <ol className="steps">
            <li>Add a host: pick its type, give it a short name and its address, and say what runs there.</li>
            <li>Follow the ready-made steps: usually one command to paste (for Home Assistant OS, a few clicks in the SSH add-on).</li>
            <li>Press "Check host", confirm the fingerprint, done. The agent then knows the machine by name.</li>
          </ol>
        ) : (
          <ul className="rows">
            {data.hosts.map((h) => (
              <li key={h.id} className="row-button" onClick={() => setView({ kind: "detail", id: h.id })}>
                <div>
                  <strong>
                    {h.name} {h.fingerprint ? <span className="tag tag-new">ready</span> : <span className="tag tag-del">needs setup</span>}{" "}
                    {data.withNotes.includes(h.id) && <span className="tag tag-tool">note</span>}
                  </strong>
                  <span className="muted small">
                    {KINDS[h.kind].label}
                    {h.ctid !== null ? ` ${h.ctid}` : ""} ·{" "}
                    <span className="mono">
                      {h.user}@{h.address}
                      {h.port !== 22 ? `:${h.port}` : ""}
                    </span>
                  </span>
                  {h.description && <span className="muted small clamp">{h.description}</span>}
                </div>
                <span className="muted">›</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {error && <p className="alert">{error}</p>}
    </>
  );
}

/* ---------- Secrets ---------- */

function SecretsTab() {
  const [sealed, setSealed] = useState<SealedFile[] | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSealed((await api.get<{ sealed: SealedFile[] }>("/api/secrets/sealed")).sealed);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  async function unseal(target: string) {
    setError(null);
    try {
      setSealed((await api.post<{ sealed: SealedFile[] }>("/api/secrets/unseal", { target })).sealed);
    } catch (e) {
      setError((e as Error).message);
    }
    setConfirm(null);
  }

  if (!sealed) return error ? <p className="alert">{error}</p> : <div className="spinner" aria-label="Loading" />;

  return (
    <>
      <section className="dialog-section">
        <div className="section-head">
          <h3>Sealed files</h3>
        </div>
        <p className="muted small">
          Use the key button next to the chat box, or answer the agent's request, to give it a secret. HomeWarden keeps the value in memory
          for an hour and never shows it to the agent; the agent can only write it into a file after you approve. Files that received a
          secret are sealed: the agent can no longer read or change them. Unseal a file only when the agent needs to edit it again; it can
          then read the secret inside.
        </p>
        {sealed.length === 0 ? (
          <p className="muted small">No sealed files yet.</p>
        ) : (
          <ul className="rows">
            {sealed.map((e) => (
              <li key={e.target}>
                <div>
                  <strong className="mono">{e.target}</strong>
                  <span className="muted small">
                    Secret <span className="mono">{e.secret}</span> · {new Date(e.time).toLocaleString()}
                  </span>
                </div>
                {confirm === e.target ? (
                  <span className="row-actions">
                    <button className="btn btn-ghost btn-sm" onClick={() => setConfirm(null)}>
                      Keep sealed
                    </button>
                    <button className="btn btn-danger btn-sm" onClick={() => void unseal(e.target)}>
                      Unseal
                    </button>
                  </span>
                ) : (
                  <button className="btn btn-ghost btn-sm" onClick={() => setConfirm(e.target)}>
                    Unseal…
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {error && <p className="alert">{error}</p>}
    </>
  );
}

function HostForm(props: { host?: HostInfo; onCancel: () => void; onSaved: (host: HostInfo) => void | Promise<void> }) {
  const h = props.host;
  const [form, setForm] = useState({
    kind: h?.kind ?? ("linux" as HostKind),
    name: h?.name ?? "",
    address: h?.address ?? "",
    user: h?.user ?? "root",
    port: String(h?.port ?? 22),
    sudo: h?.sudo ?? true,
    ctid: h?.ctid === null || h?.ctid === undefined ? "" : String(h.ctid),
    description: h?.description ?? "",
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  // Switching to or from Home Assistant OS swaps the usual login user, unless one was typed.
  const pickKind = (kind: HostKind) =>
    setForm((f) => ({
      ...f,
      kind,
      user: kind === "unraid" ? "root" : kind === "haos" && f.user === "root" ? "hassio" : kind !== "haos" && f.user === "hassio" ? "root" : f.user,
    }));
  const info = KINDS[form.kind];
  const user = form.user.trim();

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const body: HostInput = {
      kind: form.kind,
      name: form.name.trim().toLowerCase(),
      address: form.address.trim(),
      user: form.user.trim() || "root",
      port: Number(form.port) || 22,
      sudo: form.sudo,
      ctid: form.kind === "lxc" && form.ctid.trim() ? Number(form.ctid) : null,
      description: form.description.trim(),
    };
    setBusy(true);
    try {
      const res = h ? await api.post<{ host: HostInfo }>(`/api/hosts/${h.id}`, body) : await api.post<{ host: HostInfo }>("/api/hosts", body);
      await props.onSaved(res.host);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="dialog-section" onSubmit={(e) => void submit(e)}>
      <h3>{h ? `Edit ${h.name}` : "Add a host"}</h3>
      <div className="field">
        <span>Type</span>
        <div className="kind-grid" role="radiogroup" aria-label="Host type">
          {HOST_KINDS.map((k) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={form.kind === k}
              className={`kind-card ${form.kind === k ? "on" : ""}`}
              onClick={() => pickKind(k)}
            >
              <strong>{KINDS[k].label}</strong>
              <span className="muted small">{KINDS[k].about}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="form-grid">
        <label className="field">
          <span>Name (the agent uses it: ssh name)</span>
          <input value={form.name} onChange={set("name")} placeholder={info.name} pattern={HOST_PATTERNS.name.source} required autoFocus={!h} />
        </label>
        <label className="field">
          <span>Address</span>
          <input value={form.address} onChange={set("address")} placeholder={info.address} pattern={HOST_PATTERNS.address.source} required />
        </label>
        {form.kind === "lxc" && (
          <label className="field">
            <span>Container ID (CT)</span>
            <input value={form.ctid} onChange={set("ctid")} inputMode="numeric" pattern="[0-9]{3,9}" placeholder="105" required />
          </label>
        )}
        {form.kind !== "unraid" && (
          <label className="field">
            <span>Login user</span>
            <input value={form.user} onChange={set("user")} placeholder={form.kind === "haos" ? "hassio" : "root"} pattern={HOST_PATTERNS.user.source} />
          </label>
        )}
        <label className="field">
          <span>SSH port</span>
          <input value={form.port} onChange={set("port")} inputMode="numeric" pattern="[0-9]{1,5}" />
        </label>
        {form.kind === "haos" && (
          <p className="hint form-note">Login user: hassio (or the username you set) for Advanced SSH &amp; Web Terminal, root for the official Terminal &amp; SSH add-on.</p>
        )}
        {SCRIPT_KINDS.has(form.kind) && user && user !== "root" && (
          <label className="checkbox">
            <input type="checkbox" checked={form.sudo} onChange={(e) => setForm((f) => ({ ...f, sudo: e.target.checked }))} />
            <span>Create the user if missing and allow sudo without password</span>
          </label>
        )}
      </div>
      <label className="field">
        <span>What is this machine? (the agent reads this)</span>
        <textarea rows={3} maxLength={500} value={form.description} onChange={set("description")} placeholder="What runs here, e.g. Frigate and Mosquitto in Docker." />
      </label>
      {h && (h.address !== form.address.trim() || String(h.port) !== form.port) && h.fingerprint && (
        <p className="hint">Changing the address or port removes the pinned host key; you will check the host again.</p>
      )}
      {error && <p className="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="btn btn-ghost" onClick={props.onCancel}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {h ? "Save" : "Add and show setup"}
        </button>
      </div>
    </form>
  );
}

function HostDetail(props: { host: HostInfo; onBack: () => void; onEdit: () => void; onChanged: () => Promise<void>; onRemoved: () => Promise<void> }) {
  const { host } = props;
  const [setup, setSetup] = useState<HostSetup | null>(null);
  const [showSetup, setShowSetup] = useState(!host.fingerprint);
  const [scan, setScan] = useState<string | null>(null);
  const [result, setResult] = useState<TestResult | null>(null);
  const [busy, setBusy] = useState<"scan" | "trust" | "test" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.get<HostSetup>(`/api/hosts/${host.id}/setup`).then(setSetup, (e: Error) => setError(e.message));
  }, [host.id, host.kind, host.name, host.user, host.sudo, host.ctid, host.port]);

  async function act<T>(kind: "scan" | "trust" | "test", fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(kind);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError((e as Error).message);
      return undefined;
    } finally {
      setBusy(null);
    }
  }

  const checkHost = () =>
    act("scan", async () => {
      setResult(null);
      const r = await api.post<{ fingerprint: string }>(`/api/hosts/${host.id}/scan`);
      setScan(r.fingerprint);
    });
  const trust = () =>
    act("trust", async () => {
      const r = await api.post<{ host: HostInfo; test: TestResult }>(`/api/hosts/${host.id}/trust`, { fingerprint: scan });
      setScan(null);
      setResult(r.test);
      if (r.test.ok) setShowSetup(false);
      await props.onChanged();
    });
  const test = () => act("test", async () => setResult(await api.post<TestResult>(`/api/hosts/${host.id}/test`)));
  const remove = () =>
    confirm(`Remove ${host.name}? The agent can no longer connect to it. (The key stays in the host's authorized_keys until you remove it there.)`) &&
    void act("test", async () => {
      await api.del(`/api/hosts/${host.id}`);
      await props.onRemoved();
    });

  return (
    <>
      <div className="section-head">
        <button className="btn btn-ghost btn-sm" onClick={props.onBack}>
          ‹ Hosts
        </button>
        <div className="row-actions">
          <button className="btn btn-ghost btn-sm" onClick={props.onEdit}>
            Edit
          </button>
          <button className="btn btn-ghost btn-sm danger" onClick={remove}>
            Remove
          </button>
        </div>
      </div>

      <section className="dialog-section">
        <h3>
          {host.name} {host.fingerprint ? <span className="tag tag-new">ready</span> : <span className="tag tag-del">needs setup</span>}
        </h3>
        <span className="small">
          {KINDS[host.kind].label}
          {host.ctid !== null ? ` ${host.ctid}` : ""} ·{" "}
          <span className="mono">
            {host.user}@{host.address}
            {host.port !== 22 ? `:${host.port}` : ""}
          </span>
        </span>
        {host.description && <p className="hint">{host.description}</p>}
        {host.fingerprint && <span className="muted small mono">Pinned host key {host.fingerprint}</span>}
      </section>

      {host.fingerprint && !showSetup ? (
        <section className="dialog-section">
          <div className="actions actions-start">
            <button className="btn btn-primary btn-sm" onClick={() => void test()} disabled={busy !== null}>
              {busy === "test" ? "Connecting…" : "Test connection"}
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => setShowSetup(true)}>
              Show setup steps
            </button>
          </div>
        </section>
      ) : (
        <>
          {!setup && <div className="spinner" aria-label="Loading" />}
          {setup?.steps.map((step, i) => (
            <Step key={step.title} n={i + 1} title={step.title}>
              <p className="hint">{step.body}</p>
              {step.blocks.map((block) => (
                <div key={block.label ?? block.code} className="block">
                  {block.label && <span className="block-label">{block.label}</span>}
                  <CodeBox code={block.code} />
                </div>
              ))}
            </Step>
          ))}
          <Step n={(setup?.steps.length ?? 1) + 1} title="Check and trust the host">
            {!scan ? (
              <button className="btn btn-primary btn-sm" onClick={() => void checkHost()} disabled={busy !== null}>
                {busy === "scan" ? "Checking…" : "Check host"}
              </button>
            ) : (
              <div className="fingerprint">
                <p className="hint">The host presented this key. {setup?.fingerprintHint}</p>
                <code className="mono">{scan}</code>
                {setup?.fingerprintCommand && <CodeBox code={setup.fingerprintCommand} />}
                <div className="actions actions-start">
                  <button className="btn btn-primary btn-sm" onClick={() => void trust()} disabled={busy !== null}>
                    {busy === "trust" ? "Connecting…" : "Matches: trust and connect"}
                  </button>
                  <button className="btn btn-ghost btn-sm" onClick={() => setScan(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </Step>
        </>
      )}

      <AnimatePresence>
        {result && (
          <motion.p className={result.ok ? "success" : "alert"} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
            {result.ok ? `✓ ${result.message} The agent can use "ssh ${host.name}" now.` : result.message}
          </motion.p>
        )}
      </AnimatePresence>
      {error && <p className="alert">{error}</p>}

      <HostNoteSection host={host} onSaved={props.onChanged} />
    </>
  );
}

/** The host's Markdown note: what the agent (and you) learned about the machine. */
function HostNoteSection(props: { host: HostInfo; onSaved: () => Promise<void> }) {
  const { host } = props;
  const [note, setNote] = useState<HostNote | null | undefined>(undefined);
  /** Text being edited; null while viewing. */
  const [draft, setDraft] = useState<string | null>(null);
  /** Someone else saved while the draft was open: their version is shown above the editor. */
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setNote((await api.get<{ note: HostNote | null }>(`/api/hosts/${host.id}/note`)).note);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [host.id]);
  useEffect(() => void load(), [load]);

  async function save() {
    if (draft === null) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ note: HostNote | null }>(`/api/hosts/${host.id}/note`, { content: draft, revision: note?.revision ?? 0 });
      setNote(r.note);
      setDraft(null);
      setConflict(false);
      await props.onSaved();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // Keep the draft and load the newer version, so the next save is a deliberate overwrite.
        setConflict(true);
        await load();
        setError("The note was saved by someone else while you edited it. Their version is shown above; merge what you need, then save again.");
      } else {
        setError((e as Error).message);
      }
    } finally {
      setBusy(false);
    }
  }

  const cancel = () => {
    setDraft(null);
    setConflict(false);
    setError(null);
  };
  const content = note?.content ?? "";
  const by = note && (note.updatedBy === "agent" ? "Written by the agent" : "Edited by you");

  return (
    <section className="dialog-section">
      <div className="section-head">
        <h3>Notes</h3>
        {draft === null && note !== undefined && (
          <button className="btn btn-ghost btn-sm" onClick={() => setDraft(content)}>
            {content ? "Edit" : "Write note"}
          </button>
        )}
      </div>
      {note === undefined ? (
        !error && <div className="spinner" aria-label="Loading" />
      ) : draft === null ? (
        content ? (
          <>
            <div className="note-view">
              <RichText text={content} />
            </div>
            <span className="muted small">
              {by} · {timeAgo(note!.updatedAt)} · revision {note!.revision}
            </span>
          </>
        ) : (
          <p className="muted small">
            No note yet. The agent writes down what it learns about {host.name}: which services and guests run there, their paths, how to
            update them. You can write one too.
          </p>
        )
      ) : (
        <>
          {conflict && content && (
            <div className="note-view">
              <RichText text={content} />
            </div>
          )}
          <textarea
            className="note-edit"
            value={draft}
            maxLength={LIMITS.hostNoteChars}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={"## CT 105 – Paperless\n- Compose: /opt/paperless/compose.yaml\n- Update: docker compose pull && docker compose up -d"}
            aria-label={`Note for ${host.name}`}
            autoFocus
          />
          <div className="note-meta">
            <span className="hint">
              Markdown. The agent reads it and checks it before relying on it. No secrets. {draft.length}/{LIMITS.hostNoteChars}
            </span>
            <div className="row-actions">
              <button className="btn btn-ghost btn-sm" onClick={cancel} disabled={busy}>
                Cancel
              </button>
              <button className="btn btn-primary btn-sm" onClick={() => void save()} disabled={busy}>
                {busy ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        </>
      )}
      {error && <p className="alert">{error}</p>}
    </section>
  );
}

function Step(props: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="dialog-section step">
      <h3>
        <b className="step-n">{props.n}</b> {props.title}
      </h3>
      {props.children}
    </section>
  );
}

function CodeBox({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked: the text stays selectable */
    }
  }
  return (
    <div className="codebox">
      <pre>
        <code>{code}</code>
      </pre>
      <button className="btn btn-primary btn-sm" onClick={() => void copy()}>
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/* ---------- Update ---------- */

const ACTIVE_UPDATE_PHASES = new Set<UpdateApplyPhase>(["queued", "fetching", "installing", "building", "restarting"]);

const PHASE_LABEL: Record<UpdateApplyPhase, string> = {
  idle: "Idle",
  queued: "Queued",
  fetching: "Fetching",
  installing: "Installing",
  building: "Building",
  restarting: "Restarting",
  done: "Updated",
  failed: "Failed",
};

function UpdateTab() {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [ackRisk, setAckRisk] = useState(false);
  const [showFiles, setShowFiles] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const startedFromSha = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api.get<UpdateInfo>("/api/update");
      setInfo(next);
      setReconnecting(false);
      if (next.apply.phase === "failed") setShowLog(true);
      if (startedFromSha.current && next.currentSha && next.currentSha !== startedFromSha.current) {
        startedFromSha.current = null;
        setTimeout(() => window.location.reload(), 1200);
      }
    } catch (e) {
      if (startedFromSha.current) {
        // Server is mid-restart; keep polling quietly until it comes back up.
        setReconnecting(true);
        return;
      }
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const applyActive = info ? ACTIVE_UPDATE_PHASES.has(info.apply.phase) : false;

  useEffect(() => {
    if (!applyActive && !reconnecting) return;
    const t = setInterval(() => void load(), 1500);
    return () => clearInterval(t);
  }, [applyActive, reconnecting, load]);

  async function checkUpdates() {
    setError(null);
    setChecking(true);
    setAckRisk(false);
    try {
      setInfo(await api.post<UpdateInfo>("/api/update/check"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setChecking(false);
    }
  }

  async function runReview() {
    if (!info?.latestSha) return;
    setError(null);
    setReviewing(true);
    setAckRisk(false);
    try {
      setInfo(await api.post<UpdateInfo>("/api/update/review", { targetSha: info.latestSha }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setReviewing(false);
    }
  }

  async function applyUpdate() {
    if (!info?.latestSha) return;
    setError(null);
    setApplying(true);
    startedFromSha.current = info.currentSha;
    try {
      const next = await api.post<UpdateInfo>("/api/update/apply", {
        targetSha: info.latestSha,
        acknowledgeRisk: ackRisk || undefined,
      });
      setInfo(next);
    } catch (e) {
      startedFromSha.current = null;
      setError((e as Error).message);
    } finally {
      setApplying(false);
    }
  }

  if (!info && !error) return <div className="spinner" aria-label="Loading update status" />;

  const totalIns = info?.files.reduce((s, f) => s + f.insertions, 0) ?? 0;
  const totalDel = info?.files.reduce((s, f) => s + f.deletions, 0) ?? 0;
  const busy = checking || reviewing || applying || applyActive || reconnecting;
  const review = info?.review ?? null;
  const canInstall =
    Boolean(info?.supported && info.behind > 0 && info.ahead === 0 && info.latestSha && review && info.helperInstalled) &&
    !busy &&
    (review?.verdict !== "suspicious" || ackRisk);

  return (
    <>
      {info && (
        <section className="dialog-section card">
          <div className="section-head">
            <h3>HomeWarden v{info.version}</h3>
            {info.supported && (
              <span className={`tag ${info.behind > 0 ? "tag-warn" : info.checkedAt ? "tag-ready" : ""}`}>
                {info.behind > 0
                  ? `${info.behind} update${info.behind === 1 ? "" : "s"} available`
                  : info.checkedAt
                    ? "Up to date"
                    : "Not checked"}
              </span>
            )}
          </div>
          {info.supported ? (
            <>
              <p className="hint mono">
                {info.branch} @ {info.currentShortSha}
                {info.latestShortSha && info.behind > 0 ? ` → ${info.latestShortSha}` : ""} · {info.remoteUrl}
              </p>
              <div className="update-bar">
                <span className="muted small">
                  {info.checkedAt ? `Checked ${timeAgo(info.checkedAt)}` : "Checks the configured git origin without touching your install."}
                </span>
                <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void checkUpdates()}>
                  {checking ? "Checking…" : "Check for updates"}
                </button>
              </div>
              {info.ahead > 0 && (
                <p className="alert">
                  Local checkout has {info.ahead} commit{info.ahead === 1 ? "" : "s"} ahead of origin/{info.branch}; fast-forward updates are disabled.
                </p>
              )}
            </>
          ) : (
            <p className="hint">{info.unsupportedReason ?? "Self-updates are unavailable for this installation."}</p>
          )}
        </section>
      )}

      {info && (info.apply.phase !== "idle" || reconnecting) && (
        <section className="dialog-section card">
          <div className="section-head">
            <h3>Update progress</h3>
            <span
              className={`tag ${
                info.apply.phase === "done"
                  ? "tag-ready"
                  : info.apply.phase === "failed"
                    ? "tag-danger"
                    : "tag-warn"
              }`}
            >
              {reconnecting ? "Restarting" : PHASE_LABEL[info.apply.phase]}
            </span>
          </div>
          <p className="hint">
            {reconnecting ? "Waiting for HomeWarden to come back online on the new version…" : info.apply.message}
          </p>
          {info.apply.phase === "done" && (
            <div className="row-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={() => window.location.reload()}>
                Reload dashboard
              </button>
            </div>
          )}
          {info.apply.log && (
            <div className="update-log-wrap">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowLog((s) => !s)}>
                {showLog ? "Hide log" : "Show log"}
              </button>
              {showLog && <pre className="update-log mono">{info.apply.log}</pre>}
            </div>
          )}
        </section>
      )}

      {info && info.supported && info.behind > 0 && (
        <>
          <section className="dialog-section card">
            <div className="section-head">
              <h3>Changelog</h3>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowFiles((s) => !s)}>
                {info.files.length} file{info.files.length === 1 ? "" : "s"} (+{totalIns} / -{totalDel})
              </button>
            </div>
            <ul className="commit-list">
              {info.commits.map((c) => (
                <li key={c.sha} className="commit-row">
                  <div className="commit-head">
                    <code className="commit-sha">{c.shortSha}</code>
                    <span className="commit-subject">{c.subject}</span>
                  </div>
                  <span className="muted small">
                    {c.author} · {new Date(c.date).toLocaleDateString()}
                  </span>
                  {c.body && <p className="commit-body muted small">{c.body}</p>}
                </li>
              ))}
            </ul>
            {showFiles && info.files.length > 0 && (
              <ul className="file-stat-list mono">
                {info.files.map((f) => (
                  <li key={f.path}>
                    <span className="file-stat-path">{f.path}</span>
                    <span className="file-stat-nums">
                      <span className="stat-ins">+{f.insertions}</span> <span className="stat-del">-{f.deletions}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="dialog-section card">
            <div className="section-head">
              <h3>AI security review</h3>
              {review && (
                <span
                  className={`tag ${
                    review.verdict === "clean" ? "tag-ready" : review.verdict === "caution" ? "tag-warn" : "tag-danger"
                  }`}
                >
                  {review.verdict === "clean" ? "Clean" : review.verdict === "caution" ? "Caution" : "Suspicious"}
                </span>
              )}
            </div>
            <p className="hint">
              Runs a separate tool-less reviewer model on the exact incoming diff to check for backdoors, credential leaks, weakened gates, or
              supply-chain tampering before you install.
            </p>
            <div className="update-bar">
              <span className="muted small">
                {review ? `Reviewed ${review.targetSha.slice(0, 7)} with ${review.model} · ${timeAgo(review.reviewedAt)}` : "Required before installing."}
              </span>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void runReview()}>
                {reviewing ? "Reviewing diff…" : review ? "Re-run review" : "Run security review"}
              </button>
            </div>
            {review && (
              <div className="review-box">
                <p className="review-summary">{review.summary}</p>
                {review.highlights.length > 0 && (
                  <ul className="review-highlights">
                    {review.highlights.map((h, i) => (
                      <li key={i}>{h}</li>
                    ))}
                  </ul>
                )}
                {review.findings.length > 0 && (
                  <ul className="review-findings">
                    {review.findings.map((f, i) => (
                      <li key={i} className={`finding finding-${f.severity}`}>
                        <div className="finding-head">
                          <span className={`risk risk-${f.severity === "high" ? "high" : f.severity === "warn" ? "medium" : "low"}`}>
                            {f.severity}
                          </span>
                          <strong>{f.title}</strong>
                          <code className="muted small">{f.file}</code>
                        </div>
                        <p className="muted small">{f.detail}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>

          <section className="dialog-section card">
            <div className="section-head">
              <h3>Install update</h3>
            </div>
            {!review ? (
              <p className="hint">Run the AI security review above first so the exact target commit is audited before installing.</p>
            ) : info.helperInstalled ? (
              <>
                {review.verdict === "suspicious" && (
                  <label className="checkbox update-ack">
                    <input type="checkbox" checked={ackRisk} onChange={(e) => setAckRisk(e.target.checked)} />
                    <span>This review flagged suspicious findings. I inspected the diff myself and accept the risk.</span>
                  </label>
                )}
                <div className="update-install-row">
                  <p className="hint">
                    Fast-forwards to reviewed commit <code>{info.latestShortSha}</code>, rebuilds, rolls back automatically if the build fails, and
                    restarts HomeWarden.
                  </p>
                  <HoldToInstall disabled={!canInstall} busy={applying || applyActive} onConfirm={() => void applyUpdate()} />
                </div>
              </>
            ) : (
              <>
                <p className="hint">
                  One-click web updates need the root systemd helper (<code>homewarden-update.path</code>). Run this command once as root to install
                  the reviewed commit <code>{info.latestShortSha}</code> and enable in-app updates going forward:
                </p>
                {info.manualCommand && <CodeBox code={info.manualCommand} />}
              </>
            )}
          </section>
        </>
      )}

      {error && <p className="alert">{error}</p>}
    </>
  );
}

/** Deliberate press-and-hold so an update and service restart can't be triggered by a stray tap. */
function HoldToInstall({ disabled, busy, onConfirm }: { disabled: boolean; busy: boolean; onConfirm: () => void }) {
  const HOLD_MS = 900;
  const [progress, setProgress] = useState(0);
  const raf = useRef<number>(0);
  const started = useRef<number | null>(null);
  const done = useRef(false);

  const tick = (t: number) => {
    if (started.current === null) started.current = t;
    const p = Math.min(1, (t - started.current) / HOLD_MS);
    setProgress(p);
    if (p >= 1) {
      if (!done.current) {
        done.current = true;
        navigator.vibrate?.(30);
        onConfirm();
      }
      return;
    }
    raf.current = requestAnimationFrame(tick);
  };

  const start = () => {
    if (disabled || busy) return;
    done.current = false;
    started.current = null;
    raf.current = requestAnimationFrame(tick);
  };
  const cancel = () => {
    cancelAnimationFrame(raf.current);
    setProgress(0);
  };

  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  return (
    <button
      type="button"
      className="btn btn-approve"
      disabled={disabled || busy}
      onPointerDown={start}
      onPointerUp={cancel}
      onPointerLeave={cancel}
      onPointerCancel={cancel}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if ((e.key === " " || e.key === "Enter") && !e.repeat) start();
      }}
      onKeyUp={cancel}
      aria-label="Hold to install update"
    >
      <span className="hold-fill" style={{ transform: `scaleX(${progress})` }} />
      <span className="hold-label">{busy ? "Installing…" : progress > 0 && progress < 1 ? "Keep holding…" : "Hold to install"}</span>
    </button>
  );
}
