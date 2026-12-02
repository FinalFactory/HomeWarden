/**
 * Takes the README screenshots from a running demo (`npm run demo`) with headless Chrome.
 *
 *   npm run build && npm run demo            # in one terminal
 *   npm run screenshots                      # in another; writes docs/screenshots/*.png
 *   npm run screenshots -- hosts host-note   # only these
 *
 * Talks to Chrome over the DevTools protocol (Node's built-in WebSocket), so it needs no extra
 * package. Set CHROME to the browser binary if it is not found. Login needs the demo started
 * with --signed-out, so it is only taken when asked for by name.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = `http://127.0.0.1:${process.env.DEMO_PORT ?? 8790}`;
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../docs/screenshots");
const PORT = 9333;

interface Shot {
  name: string;
  width: number;
  height: number;
  /** Runs in the page before the screenshot is taken. */
  steps: Array<Step>;
  /** Only when named on the command line. */
  onRequest?: boolean;
}
type Step = { click: string } | { clickText: [selector: string, text: string] } | { scrollIntoView: string } | { wait: number };

const SHOTS: Shot[] = [
  { name: "dashboard", width: 1440, height: 900, steps: [{ wait: 800 }] },
  {
    name: "secret-request",
    width: 1440,
    height: 900,
    steps: [{ click: ".switcher-btn" }, { wait: 300 }, { clickText: [".switcher-pick", "Restic password for pve1"] }, { wait: 800 }],
  },
  { name: "hosts", width: 1440, height: 900, steps: [{ click: 'button[title^="Hosts the agent"]' }, { wait: 700 }] },
  {
    name: "host-note",
    width: 1440,
    height: 900,
    steps: [{ click: 'button[title^="Hosts the agent"]' }, { wait: 500 }, { clickText: [".row-button", "docker1"] }, { wait: 500 }, { scrollIntoView: ".note-view" }, { wait: 500 }],
  },
  { name: "phone-approval", width: 400, height: 860, steps: [{ clickText: [".tabbar button", "Checker"] }, { wait: 800 }] },
  { name: "login", width: 1440, height: 900, steps: [{ wait: 800 }], onRequest: true },
];

const chrome =
  process.env.CHROME ??
  [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find((p) => fs.existsSync(p));
if (!chrome) throw new Error("No Chrome found; set CHROME to its binary.");

const wanted = process.argv.slice(2);
const shots = SHOTS.filter((s) => (wanted.length ? wanted.includes(s.name) : !s.onRequest));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "hw-shots-"));
const browser = spawn(chrome, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--hide-scrollbars", "--no-first-run", "about:blank"], {
  stdio: "ignore",
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

try {
  let version: { webSocketDebuggerUrl: string } | undefined;
  for (let i = 0; i < 50 && !version; i++) {
    version = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json() as Promise<{ webSocketDebuggerUrl: string }>).catch(() => undefined);
    if (!version) await sleep(200);
  }
  if (!version) throw new Error("Chrome did not start.");
  const cdp = await connect(version.webSocketDebuggerUrl);

  for (const shot of shots) {
    // A fresh context per shot: no remembered chat or dialog from the previous one.
    const { browserContextId } = await cdp.send("Target.createBrowserContext");
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const page = (method: string, params: object = {}) => cdp.send(method, params, sessionId);
    await page("Page.enable");
    await page("Emulation.setDeviceMetricsOverride", { width: shot.width, height: shot.height, deviceScaleFactor: 1, mobile: shot.width < 600 });
    await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "reduce" }] });
    await page("Emulation.setLocaleOverride", { locale: "en-US" });
    await page("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
    await page("Page.navigate", { url: BASE });
    await waitFor(page, "document.querySelector('.panel, .login, .login-card') !== null");
    for (const step of shot.steps) await run(page, step);
    const { data } = await page("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, `${shot.name}.png`), Buffer.from(data, "base64"));
    console.log(`docs/screenshots/${shot.name}.png`);
    await cdp.send("Target.disposeBrowserContext", { browserContextId });
  }
  cdp.close();
} finally {
  browser.kill();
  await sleep(500);
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

type Send = (method: string, params?: object) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function run(page: Send, step: Step): Promise<void> {
  if ("wait" in step) return sleep(step.wait);
  const find =
    "click" in step
      ? `document.querySelector(${JSON.stringify(step.click)})`
      : "clickText" in step
        ? `[...document.querySelectorAll(${JSON.stringify(step.clickText[0])})].find((e) => e.textContent.includes(${JSON.stringify(step.clickText[1])}))`
        : `document.querySelector(${JSON.stringify(step.scrollIntoView)})`;
  const action = "scrollIntoView" in step ? "el.scrollIntoView({ block: 'center' })" : "el.click()";
  await waitFor(page, `${find} != null`);
  await evaluate(page, `(() => { const el = ${find}; ${action}; return true; })()`);
}

async function evaluate(page: Send, expression: string): Promise<unknown> {
  const r = await page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.text}`);
  return r.result.value;
}

async function waitFor(page: Send, expression: string, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await evaluate(page, `Boolean(${expression})`))) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${expression}`);
    await sleep(100);
  }
}

async function connect(url: string) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let next = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } };
    const p = msg.id === undefined ? undefined : pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id!);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  };
  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    send(method: string, params: object = {}, sessionId?: string): Promise<any> {
      const id = next++;
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    close: () => ws.close(),
  };
}
