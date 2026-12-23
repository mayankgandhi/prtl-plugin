// Live previews (docs/plans/idea-to-live.md §2): the owner opens what Claude built from their phone and uses it with
// their fingers, while it runs on this Mac. The phone and this Mac both dial out to a room on the Prtl server, so
// there's no Tailscale and no open port.
//
//   web   Google Chrome (or another Chromium) with no window, its own profile, driven over a pipe: nothing else on the
//         Mac can attach to it
//   ios   the app in a simulator, driven by a small UI test (../live/ios-driver) that this file builds once per Xcode
//
// How to open it (a url, a command, a simulator) comes from Claude on this Mac and is kept in live/<run>.json. The
// server only ever says "open the offer for run X": it can't supply a command.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG_DIR = process.env.PRTL_CONFIG_DIR ?? join(homedir(), ".config", "prtl");
export const LIVE_DIR = join(CONFIG_DIR, "live");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RUN_ID = /^run_[A-Za-z0-9]{6,40}$/;

// ───────────────────────────── offers: what "Try it" opens ─────────────────────────────

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const inside = (root, path) => {
  const r = relative(root, path);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};

/**
 * What the owner is told stopped: "npm run dev". A command can hold a key anywhere, so only two shapes have a name: a
 * package's script, without what's passed to it, and a program with nothing else said. Any other goes without one.
 */
export function commandName(command) {
  const all = String(command ?? "").trim();
  if (/["'`$\\|;\n]/.test(all)) return null;
  const last = all.split("&&").at(-1).trim();
  const script = last.match(/^(?:[A-Za-z_]\w*=\S+\s+)*((?:npm|pnpm|yarn|bun)(?:\s+run)?\s+[A-Za-z][\w:.-]{0,39})(?=\s|$)/);
  if (script) return script[1].replace(/\s+/g, " ");
  return /^(?:\.\/)?[A-Za-z][\w.-]{0,23}$/.test(last) ? last : null;
}

/** An error that says what it was, for a phone that words it itself: {t:"state", state:"error", command, reason}. */
const because = (reason, message, command) => Object.assign(new Error(message), { reason, command: commandName(command) });

/** Checks what Claude passed to offer_live. Returns the offer to keep on this Mac; throws words for Claude. */
export function checkOffer(args, worktree) {
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  const root = realpathSync(worktree);
  const cwd = resolve(root, str(args.cwd) || ".");
  if (!existsSync(cwd)) throw new Error(`cwd ${args.cwd} doesn't exist in your worktree`);
  if (!inside(root, realpathSync(cwd))) throw new Error("cwd must be inside your worktree");
  const title = str(args.title).slice(0, 80) || null;
  if (args.kind === "web") {
    let url;
    try {
      url = new URL(str(args.url));
    } catch {
      throw new Error("url must be the page's address on this Mac, like http://localhost:5173/");
    }
    if (!/^https?:$/.test(url.protocol) || !(LOOPBACK.has(url.hostname) || url.hostname.endsWith(".localhost"))) throw new Error(`${url.origin} isn't on this Mac: start the app here and give its localhost address`);
    return { kind: "web", title, url: url.href, command: str(args.command) || null, cwd };
  }
  if (args.kind === "ios") {
    const simulator = str(args.simulator);
    const bundle_id = str(args.bundle_id);
    if (!simulator) throw new Error("simulator is missing: its name or udid");
    if (!/^[A-Za-z0-9.-]{3,155}$/.test(bundle_id)) throw new Error("bundle_id is missing: the app's bundle identifier");
    const app_path = str(args.app_path) ? resolve(root, str(args.app_path)) : null;
    if (app_path && !(existsSync(app_path) && app_path.endsWith(".app"))) throw new Error(`There's no built app at ${app_path}`);
    const launch_args = Array.isArray(args.launch_args) ? args.launch_args.filter((a) => typeof a === "string").slice(0, 40) : [];
    return { kind: "ios", title, simulator, bundle_id, app_path, setup: str(args.setup) || null, launch_args, cwd };
  }
  throw new Error('kind must be "web" or "ios"');
}

const offerFile = (runId) => join(LIVE_DIR, `${runId}.json`);
export function saveOffer(runId, offer) {
  if (!RUN_ID.test(runId)) throw new Error("This isn't a Prtl request");
  mkdirSync(LIVE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(offerFile(runId), JSON.stringify(offer, null, 2), { mode: 0o600 });
}
export function dropOffer(runId) {
  if (RUN_ID.test(runId)) rmSync(offerFile(runId), { force: true });
}
export function readOffer(runId) {
  if (!RUN_ID.test(runId)) return null;
  try {
    return JSON.parse(readFileSync(offerFile(runId), "utf8"));
  } catch {
    return null;
  }
}

// ───────────────────────────── helpers ─────────────────────────────

function run(cmd, args, opts = {}) {
  return new Promise((res, rej) => {
    execFile(cmd, args, { timeout: 120_000, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (!err) return res(String(stdout ?? ""));
      rej(Object.assign(new Error(`${stderr || stdout || err.message}`.trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 400)), { code: err.code }));
    });
  });
}

// What previews started, on disk: if this process is killed outright, the next one ends what it left running.
const PIDS = join(LIVE_DIR, "pids.json");
const pids = () => {
  try {
    return JSON.parse(readFileSync(PIDS, "utf8"));
  } catch {
    return {};
  }
};
function remember(pid, what) {
  if (!pid) return;
  const p = pids();
  if (what) p[pid] = what;
  else delete p[pid];
  try {
    mkdirSync(LIVE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(PIDS, JSON.stringify(p), { mode: 0o600 });
  } catch {}
}
/** Ends leftovers from an agent that was killed mid-preview. A pid someone else has by now is left alone. */
export async function reapPreviews() {
  let n = 0;
  for (const [pid, what] of Object.entries(pids())) {
    const now = await run("/bin/ps", ["-o", "command=", "-p", pid]).catch(() => "");
    if (now.includes(what))
      try {
        process.kill(-Number(pid), "SIGKILL");
        n++;
      } catch {}
    remember(pid, null);
  }
  return n;
}

/** A child in its own process group, so ending it ends what it started (npm → node → esbuild). */
function group(cmd, args, opts = {}) {
  const child = spawn(cmd, args, { detached: true, stdio: ["ignore", "pipe", "pipe"], ...opts });
  remember(child.pid, args.at(-1));
  child.once("exit", () => remember(child.pid, null));
  let tail = "";
  const keep = (d) => (tail = (tail + d).slice(-4000));
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  child.on("error", (e) => keep(e.message));
  return {
    child,
    tail: () => tail.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""),
    kill() {
      for (const sig of ["SIGTERM", "SIGKILL"])
        setTimeout(() => {
          try {
            process.kill(-child.pid, sig);
          } catch {}
        }, sig === "SIGTERM" ? 0 : 3000).unref();
    },
  };
}

/**
 * An owner's command in a shell of its own. Around it is one that says how it ended and stays until told to go, and then
 * until the rest of its group has: so what the command left running is still ours to end, and is known by that shell in
 * pids.json until it's gone.
 */
const AROUND = `trap bye=1 TERM
/bin/zsh -lc "$1" 3>&-
code=$?
trap "" PIPE
print -u3 $code
exec 3>&-
while [[ -z $bye ]]; do sleep 3600; done
while pgrep -qg $$; do sleep 0.1; done`;
function shell(command, opts) {
  const proc = group("/bin/zsh", ["-c", AROUND, "prtl", command], { ...opts, stdio: ["ignore", "pipe", "pipe", "pipe"] });
  /** The command's exit code; null: it was stopped, or couldn't start. */
  proc.done = new Promise((r) => {
    proc.child.stdio[3]?.once("data", (code) => r(Number(code)));
    for (const over of ["exit", "error"]) proc.child.once(over, () => r(null));
  });
  proc.done.then(() => (proc.over = true));
  return proc;
}

/** Ends what was started, and waits until all of it has: its port is free again. */
async function stopped(proc) {
  if (!proc.child.pid) return; // it never started
  proc.kill();
  if (proc.child.exitCode === null && proc.child.signalCode === null) await Promise.race([new Promise((r) => proc.child.once("exit", r)), sleep(4000)]);
}

const answers = async (url, ms = 1500) => {
  try {
    await fetch(url, { signal: AbortSignal.timeout(ms), redirect: "manual" });
    return true;
  } catch {
    return false;
  }
};

// ───────────────────────────── a website, in Chrome ─────────────────────────────

const CHROMES = ["Google Chrome", "Chromium", "Brave Browser", "Microsoft Edge", "Google Chrome Canary", "Arc"];
export function findChrome() {
  if (process.env.PRTL_CHROME) return process.env.PRTL_CHROME;
  for (const name of CHROMES) for (const root of ["/Applications", join(homedir(), "Applications")]) {
    const bin = join(root, `${name}.app`, "Contents", "MacOS", name);
    if (existsSync(bin)) return bin;
  }
  return null;
}

/** Runs in the page: what's under (x, y), as the owner would name it, and how Claude would find it. */
function describeAt(x, y) {
  const under = (px, py) => {
    let e = document.elementFromPoint(px, py);
    while (e && e.shadowRoot) {
      const inner = e.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === e) break;
      e = inner;
    }
    return e;
  };
  let el = under(x, y);
  if (!el) return null;
  // A finger is wider than a small label: a near miss means the small thing beside it, not the card behind both.
  const areaOf = (e) => {
    const r = e.getBoundingClientRect();
    return r.width * r.height;
  };
  const hit = el;
  if (!hit.closest("button, a, input, select, textarea"))
    for (const d of [8, 14])
      for (const [dx, dy] of [[0, -d], [0, d], [-d, 0], [d, 0]]) {
        const near = under(x + dx, y + dy);
        if (near && near !== hit && hit.contains(near) && near.getBoundingClientRect().height < 40 && areaOf(near) * 4 < areaOf(hit) && (el === hit || areaOf(near) < areaOf(el)) && (near.innerText || near.getAttribute("aria-label") || near.getAttribute("alt") || "").trim()) el = near;
      }
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const nameOf = (e) => clean(e.getAttribute("aria-label")) || clean(e.getAttribute("alt")) || clean(e.innerText).slice(0, 80) || clean(e.getAttribute("placeholder")) || clean(e.getAttribute("title")) || clean(e.value && e.type !== "password" ? String(e.value) : "");
  const full = innerWidth * innerHeight;
  let pick = el;
  // An icon inside a button is the button; a bare wrapper is named by its nearest small parent that has words.
  const control = el.closest("button, a, input, select, textarea, label, [role=button], [role=link], [role=tab], [role=switch]");
  if (control) pick = control;
  else
    for (let p = el; p && p !== document.body; p = p.parentElement) {
      const r = p.getBoundingClientRect();
      if (r.width * r.height > full * 0.4) break;
      if (nameOf(p)) {
        pick = p;
        break;
      }
    }
  const step = (e) => {
    if (e.id) return `#${CSS.escape(e.id)}`;
    const cls = [...e.classList].slice(0, 2).map((c) => `.${CSS.escape(c)}`).join("");
    const same = e.parentElement ? [...e.parentElement.children].filter((s) => s.tagName === e.tagName) : [e];
    return e.tagName.toLowerCase() + cls + (same.length > 1 ? `:nth-of-type(${same.indexOf(e) + 1})` : "");
  };
  const path = [];
  for (let e = pick; e && e !== document.body && path.length < 5; e = e.parentElement) {
    path.unshift(step(e));
    if (e.id) break;
  }
  const r = pick.getBoundingClientRect();
  const tag = pick.tagName.toLowerCase();
  const role = pick.getAttribute("role") || ({ a: "link", button: "button", img: "picture", input: "field", textarea: "field", select: "menu", svg: "picture" }[tag] ?? (/^h[1-6]$/.test(tag) ? "heading" : "text"));
  const open = pick.cloneNode(false).outerHTML;
  return {
    label: nameOf(pick) || `this ${role}`,
    role,
    rect: [r.left / innerWidth, r.top / innerHeight, r.width / innerWidth, r.height / innerHeight],
    detail: `${role}, selector ${path.join(" > ")}, html ${open.slice(0, 300)}, ${Math.round(r.width)}×${Math.round(r.height)} px on ${location.pathname}${location.search} at ${innerWidth}×${innerHeight}`,
  };
}

async function webDriver(offer, { size, onFrame, send, state, log, signal }) {
  const bin = findChrome();
  if (!bin) throw new Error("There's no Chrome on this Mac to show it with: install Google Chrome");
  let server = null;
  if (!(await answers(offer.url))) {
    if (!offer.command) throw new Error(`Nothing answers at ${offer.url}, and Claude didn't say how to start it. Ask it to offer it again with the command.`);
    state("starting", "Starting the app");
    server = shell(offer.command, { cwd: offer.cwd, env: { ...process.env, BROWSER: "none" } });
    const until = Date.now() + 120_000;
    while (!(await answers(offer.url, 2500))) {
      if (signal.aborted) {
        await stopped(server);
        signal.throwIfAborted();
      }
      if (server.over) {
        await stopped(server); // what it left running
        throw because("stopped", `It stopped while starting: ${server.tail().trim().split("\n").slice(-2).join(" ").slice(0, 300)}`, offer.command);
      }
      if (Date.now() > until) {
        await stopped(server);
        throw because("no_answer", `It didn't answer at ${offer.url} within 2 minutes`, offer.command);
      }
      await sleep(400);
    }
  }
  state("starting", "Opening the page");
  // Its own profile, kept per project, so signing in to your app once lasts. A second preview at once gets a fresh one.
  let profile = join(LIVE_DIR, "profiles", createHash("sha256").update(new URL(offer.url).origin + offer.project).digest("hex").slice(0, 16));
  let temp = null;
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  if (existsSync(join(profile, "SingletonLock"))) profile = temp = mkdtempSync(join(tmpdir(), "prtl-live-"));
  const chrome = spawn(bin, ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--use-mock-keychain", "--password-store=basic", "--disable-background-networking", "--hide-scrollbars", "--mute-audio", "about:blank"], { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  remember(chrome.pid, profile);
  const gone = new Promise((r) => chrome.once("exit", r));
  gone.then(() => remember(chrome.pid, null));
  let id = 0;
  let buffer = "";
  const waiting = new Map();
  const close = async () => {
    try {
      chrome.kill();
    } catch {}
    await Promise.all([server && stopped(server), Promise.race([gone, sleep(3000)])]);
    if (temp) rmSync(temp, { recursive: true, force: true });
    else rmSync(join(profile, "SingletonLock"), { force: true });
  };
  const call = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const n = ++id;
      const timer = setTimeout(() => (waiting.delete(n), rej(new Error(`${method} took too long`))), 20_000);
      waiting.set(n, (m) => (clearTimeout(timer), m.error ? rej(new Error(m.error.message)) : res(m.result)));
      chrome.stdio[3].write(`${JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  let session = null;
  let target = null;
  const page = (method, params) => call(method, params, session);
  const on = (m) => {
    if (m.method === "Page.screencastFrame" && m.sessionId === session) {
      const ack = () => page("Page.screencastFrameAck", { sessionId: m.params.sessionId }).catch(() => {});
      onFrame(Buffer.from(m.params.data, "base64"), view.w, view.h, ack);
    } else if (m.method === "Target.targetCreated" && m.params.targetInfo.type === "page" && m.params.targetInfo.openerId === target) {
      // A link that opens a new tab opens here instead: the phone shows one page.
      call("Target.closeTarget", { targetId: m.params.targetInfo.targetId }).catch(() => {});
      if (/^https?:/.test(m.params.targetInfo.url)) page("Page.navigate", { url: m.params.targetInfo.url }).catch(() => {});
    } else if (m.method === "Page.javascriptDialogOpening") {
      // The picture can't show the browser's own boxes. A question is answered no, and the owner is told.
      const asks = m.params.type === "confirm" || m.params.type === "prompt";
      page("Page.handleJavaScriptDialog", { accept: !asks }).catch(() => {});
      send({ t: "note", text: asks ? `The page asked “${m.params.message.slice(0, 120)}”. Prtl answered no.` : m.params.message.slice(0, 160) });
    }
  };
  chrome.stdio[4].setEncoding("utf8");
  chrome.stdio[4].on("data", (d) => {
    buffer += d;
    for (let i; (i = buffer.indexOf("\0")) >= 0; buffer = buffer.slice(i + 1)) {
      const m = JSON.parse(buffer.slice(0, i));
      if (m.id) (waiting.get(m.id)?.(m), waiting.delete(m.id));
      else on(m);
    }
  });
  chrome.stdio[3].on("error", () => {});
  const view = { w: 393, h: 760, scale: 2, dark: false };
  const fit = async (s) => {
    const num = (v, lo, hi, d) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
    Object.assign(view, { w: Math.round(num(s?.w, 240, 1600, view.w)), h: Math.round(num(s?.h, 240, 1600, view.h)), scale: num(s?.scale, 1, 2, 2), dark: !!s?.dark });
    await page("Emulation.setDeviceMetricsOverride", { width: view.w, height: view.h, deviceScaleFactor: view.scale, mobile: view.w < 700 });
    await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: view.dark ? "dark" : "light" }] });
    await page("Page.stopScreencast").catch(() => {});
    await page("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: Math.round(view.w * view.scale), maxHeight: Math.round(view.h * view.scale) });
    send({ t: "hello", kind: "web", title: offer.title ?? offer.url, w: view.w, h: view.h });
  };
  try {
    await call("Target.setDiscoverTargets", { discover: true });
    target = (await call("Target.createTarget", { url: "about:blank" })).targetId;
    session = (await call("Target.attachToTarget", { targetId: target, flatten: true })).sessionId;
    await page("Page.enable");
    await page("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await page("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1", platform: "iPhone" });
    await fit(size);
    const nav = await page("Page.navigate", { url: offer.url });
    if (nav.errorText) throw new Error(`The page didn't open: ${nav.errorText}`);
  } catch (e) {
    await close();
    throw e;
  }
  const px = (x, y) => ({ x: Math.min(Math.max(Number(x) || 0, 0), 1) * view.w, y: Math.min(Math.max(Number(y) || 0, 0), 1) * view.h });
  const touch = (type, p) => page("Input.dispatchTouchEvent", { type, touchPoints: p ? [p] : [] });
  const key = (k, code, text) => page("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: code, ...(text ? { text } : {}) }).then(() => page("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: code }));
  return {
    gone,
    close,
    async do(m) {
      if (m.t === "size") return fit(m);
      if (m.t === "tap") return void (await touch("touchStart", px(m.x, m.y)), await touch("touchEnd"));
      if (m.t === "hold") return void (await touch("touchStart", px(m.x, m.y)), await sleep(700), await touch("touchEnd"));
      if (m.t === "drag") {
        const path = (Array.isArray(m.path) ? m.path : []).slice(0, 200);
        if (path.length < 2) return;
        await touch("touchStart", px(path[0][0], path[0][1]));
        for (let i = 1; i < path.length; i++) {
          await sleep(Math.min(Math.max(path[i][2] - path[i - 1][2], 0), 100));
          await touch("touchMove", px(path[i][0], path[i][1]));
        }
        return void (await touch("touchEnd"));
      }
      if (m.t === "type") return void (await page("Input.insertText", { text: String(m.text ?? "").slice(0, 2000) }));
      if (m.t === "key") {
        if (m.key === "return") return key("Enter", 13, "\r");
        if (m.key === "delete") return key("Backspace", 8);
        if (m.key === "reload") return void (await page("Page.reload"));
        if (m.key === "home") return void (await page("Page.navigate", { url: offer.url }));
        if (m.key === "back") return void (await page("Runtime.evaluate", { expression: "history.back()" }));
        return;
      }
      if (m.t === "at") {
        const p = px(m.x, m.y);
        const r = await page("Runtime.evaluate", { expression: `(${describeAt})(${p.x}, ${p.y})`, returnByValue: true });
        const v = r.result?.value;
        send({ t: "element", id: m.id, label: v?.label ?? "this spot", role: v?.role ?? "", rect: v?.rect ?? null, detail: v?.detail ?? null });
      }
    },
    log,
  };
}

// ───────────────────────────── an iPhone app, in a simulator ─────────────────────────────

const here = dirname(fileURLToPath(import.meta.url));
/** The driver's project: beside the plugin, or beside the copy launchd runs. */
export const driverSource = () => [join(here, "..", "live", "ios-driver"), join(here, "ios-driver")].find((d) => existsSync(join(d, "Driver.xcodeproj")));

/** What it settles to, or at once that the preview was closed. */
function unless(signal, promise) {
  return new Promise((res, rej) => {
    const closed = () => rej(signal.reason);
    if (signal.aborted) closed();
    signal.addEventListener("abort", closed, { once: true });
    promise.then(res, rej).finally(() => signal.removeEventListener("abort", closed));
  });
}

/** Runs a setup command to its end. What it leaves running (Metro, a local API) is for the app, until `stopped`. */
async function setUp(command, cwd, signal) {
  const proc = shell(command, { cwd });
  try {
    const code = await unless(signal, Promise.race([proc.done, sleep(120_000).then(() => null)]));
    if (code !== 0) throw new Error(proc.tail().trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 400) || "The setup command didn't finish");
    return proc;
  } catch (e) {
    await stopped(proc);
    throw e;
  }
}

async function findSimulator(wanted) {
  const { devices } = JSON.parse(await run("xcrun", ["simctl", "list", "devices", "available", "-j"]));
  const all = Object.values(devices).flat();
  return all.find((d) => d.udid === wanted) ?? all.find((d) => d.name === wanted && d.state === "Booted") ?? all.find((d) => d.name === wanted) ?? null;
}

let building = null;
/** The driver built for this Xcode, kept until either changes. The first time takes about 20 seconds. */
export async function buildDriver(udid, say = () => {}) {
  if (building) return building;
  building = (async () => {
    const src = driverSource();
    if (!src) throw new Error("The iPhone driver is missing from the Prtl plugin: update it");
    const xcode = await run("xcodebuild", ["-version"]).catch(() => {
      throw new Error("Xcode isn't set up on this Mac: open it once");
    });
    const hash = createHash("sha256").update(xcode);
    for (const f of ["Driver/Driver.swift", "Driver.xcodeproj/project.pbxproj"]) hash.update(readFileSync(join(src, f)));
    const root = join(LIVE_DIR, `driver-${hash.digest("hex").slice(0, 12)}`);
    const products = join(root, "dd", "Build", "Products");
    const find = () => (existsSync(products) ? readdirSync(products).find((f) => f.endsWith(".xctestrun")) : null);
    if (!find()) {
      say("Getting this Mac ready. Only the first time");
      // Older Xcodes' drivers are only in the way.
      mkdirSync(LIVE_DIR, { recursive: true, mode: 0o700 });
      for (const d of readdirSync(LIVE_DIR)) if (d.startsWith("driver-") && join(LIVE_DIR, d) !== root) rmSync(join(LIVE_DIR, d), { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      cpSync(src, join(root, "src"), { recursive: true });
      await run("xcodebuild", ["build-for-testing", "-project", join(root, "src", "Driver.xcodeproj"), "-scheme", "Driver", "-destination", `platform=iOS Simulator,id=${udid}`, "-derivedDataPath", join(root, "dd"), "-quiet"], { timeout: 300_000 });
    }
    const file = find();
    if (!file) throw new Error("The iPhone driver didn't build on this Mac");
    return join(products, file);
  })().finally(() => (building = null));
  return building;
}

/** Opens the app after its setup. What that left running goes when the app is closed, or at once when it can't open. */
async function iosDriver(offer, io) {
  if (!offer.setup) return iosApp(offer, io);
  io.state("starting", "Getting the simulator ready");
  const left = await setUp(offer.setup, offer.cwd, io.signal);
  try {
    const app = await iosApp(offer, io);
    return { ...app, close: () => app.close().finally(() => stopped(left)) };
  } catch (e) {
    await stopped(left);
    throw e;
  }
}

async function iosApp(offer, { onFrame, send, state, signal }) {
  const sim = await findSimulator(offer.simulator);
  if (!sim) throw new Error(`There's no simulator named ${offer.simulator} on this Mac`);
  if (sim.state !== "Booted") {
    state("starting", `Starting ${sim.name}`);
    await run("xcrun", ["simctl", "bootstatus", sim.udid, "-b"], { timeout: 180_000, signal });
  }
  if (offer.app_path) {
    if (!existsSync(offer.app_path)) throw new Error("The built app is gone. Ask Claude to build it again");
    state("starting", "Installing the app");
    await run("xcrun", ["simctl", "install", sim.udid, offer.app_path], { signal });
  }
  const testrun = await unless(signal, buildDriver(sim.udid, (text) => state("starting", text))); // the driver itself is for next time too
  state("starting", "Opening the app");
  const key = randomBytes(16).toString("hex");
  let socket = null;
  let ready;
  let failed;
  const opened = new Promise((r, j) => ((ready = r), (failed = j)));
  opened.catch(() => {});
  const write = (m) => {
    if (!socket || socket.destroyed) return;
    const body = Buffer.from(JSON.stringify(m));
    const head = Buffer.alloc(5);
    head.writeUInt32BE(body.length + 1, 0);
    head[4] = 2;
    socket.write(Buffer.concat([head, body]));
  };
  const server = createServer((s) => {
    let buf = Buffer.alloc(0);
    let trusted = false;
    s.on("error", () => {});
    s.on("data", (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= 4) {
        const n = buf.readUInt32BE(0);
        if (n < 1 || n > 20_000_000) return s.destroy();
        if (buf.length < 4 + n) return;
        const type = buf[4];
        const body = buf.subarray(5, 4 + n);
        buf = buf.subarray(4 + n);
        if (!trusted) {
          // Anything on this Mac can connect to a local port: only the driver knows the key.
          const hi = type === 2 ? JSON.parse(body.toString()) : null;
          if (hi?.key !== key || socket) return s.destroy();
          trusted = true;
          socket = s;
        } else if (type === 1) onFrame(Buffer.from(body.subarray(4)), body.readUInt16BE(0), body.readUInt16BE(2), () => write({ t: "ack" }));
        else {
          const m = JSON.parse(body.toString());
          if (m.t === "ready") {
            send({ t: "hello", kind: "ios", title: offer.title ?? sim.name, w: m.w, h: m.h });
            ready();
          } else if (m.t === "element") send({ rect: null, detail: null, ...m });
          else if (m.t === "note") send(m);
        }
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = { ...process.env };
  for (const [k, v] of Object.entries({ PRTL_PORT: server.address().port, PRTL_KEY: key, PRTL_BUNDLE: offer.bundle_id, PRTL_ARGS: JSON.stringify(offer.launch_args ?? []) })) env[`TEST_RUNNER_${k}`] = String(v);
  const test = group("xcodebuild", ["test-without-building", "-xctestrun", testrun, "-destination", `platform=iOS Simulator,id=${sim.udid}`, "-derivedDataPath", join(dirname(dirname(dirname(testrun))), "runs")], { env });
  const gone = new Promise((r) => test.child.once("exit", r));
  gone.then(() => failed(new Error(`The app didn't open: ${test.tail().split("\n").filter((l) => /error|fail/i.test(l)).slice(-1)[0]?.trim().slice(0, 300) ?? "the simulator stopped"}`)));
  const timer = setTimeout(() => failed(new Error("The app didn't open within 90 seconds")), 90_000);
  const close = async () => {
    write({ t: "quit" });
    await Promise.race([gone, sleep(2500)]);
    await stopped(test);
    server.close();
    socket?.destroy();
  };
  try {
    await unless(signal, opened);
  } catch (e) {
    await close();
    throw e;
  } finally {
    clearTimeout(timer);
  }
  return { gone, close, do: async (m) => void (m.t !== "size" && write(m)) };
}

// ───────────────────────────── a preview, from the room's side ─────────────────────────────

/** A picture as the room relays it: 0x01, u32 seq, u16 width, u16 height (points), the JPEG. */
export function packFrame(seq, w, h, jpeg) {
  const head = Buffer.alloc(9);
  head[0] = 1;
  head.writeUInt32BE(seq >>> 0, 1);
  head.writeUInt16BE(Math.round(w), 5);
  head.writeUInt16BE(Math.round(h), 7);
  return Buffer.concat([head, jpeg]);
}

/** How often it says it's still there. */
const ALIVE_MS = 2000;
/** The time in epoch ms, by a clock that setting this Mac's doesn't move. */
const steady = () => Math.round(performance.timeOrigin + performance.now());
const open = new Map(); // run id → preview, until what it started is gone
export const livePreviews = () => open.size;
const DRIVERS = { web: webDriver, ios: iosDriver };

/**
 * Opens the offer for a run in a room. Pictures flow only as fast as the phone takes them: at most 2 are on their way,
 * and one that waits is replaced by the next.
 */
export async function openPreview({ run_id, url }, { log = () => {}, drivers = DRIVERS, project = "" } = {}) {
  while (open.has(run_id)) await open.get(run_id).end("It was opened again");
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  let driver = null;
  let opening = null;
  let ended = null;
  const closed = new AbortController();
  let seq = 0;
  let inFlight = 0;
  let waiting = null;
  let last = null;
  let size = null;
  let sized;
  const firstSize = new Promise((r) => (sized = r));
  const raw = (data) => ws.readyState === WebSocket.OPEN && ws.send(data);
  const send = (m) => raw(JSON.stringify(m));
  const state = (s, text, more) => send({ t: "state", state: s, text, ...more });
  const flush = () => {
    if (!waiting || inFlight >= 2) return;
    const f = waiting;
    waiting = null;
    inFlight++;
    raw(packFrame(++seq, f.w, f.h, f.jpeg));
    f.taken();
  };
  const onFrame = (jpeg, w, h, taken) => {
    waiting?.taken();
    last = { jpeg, w, h, taken: () => {} };
    waiting = { jpeg, w, h, taken };
    flush();
  };
  const end = (...how) => (ended ??= finishUp(...how));
  const finishUp = async (text, failed = false, why = {}) => {
    state(failed ? "error" : "ended", text, why);
    log("live ended", run_id, text);
    clearInterval(beat);
    clearInterval(sign);
    // Still starting: that stops, and what it had come to is closed.
    closed.abort(new Error("Closed"));
    const made = driver ?? (await opening?.catch(() => null));
    await made?.close().catch((e) => log("live close", e.message));
    open.delete(run_id);
    setTimeout(() => ws.close(), 200);
  };
  const preview = { end };
  open.set(run_id, preview);
  const beat = setInterval(() => raw("ping"), 25_000);
  beat.unref?.();
  // A sign of life: a still screen sends no pictures, and a phone can't tell that from a Mac that's gone.
  const sign = setInterval(() => send({ t: "alive", at: steady() }), ALIVE_MS);
  sign.unref?.();
  // One thing at a time, in the order the finger did them.
  let queue = Promise.resolve();
  ws.onmessage = (ev) => {
    if (typeof ev.data !== "string" || ev.data === "pong") return;
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (m.t === "ack") {
      inFlight = Math.max(0, inFlight - 1);
      flush();
    } else if (m.t === "bye") end("Closed");
    else if (m.t === "peer") {
      // A phone that came back starts clean: what it never acknowledged is gone, and a still screen is sent again.
      if (m.role !== "viewer" || !m.here) return;
      inFlight = 0;
      waiting ??= last;
      flush();
    } else if (m.t === "state") end(m.text ?? "The preview ended"); // the room closed
    else if (["size", "tap", "hold", "drag", "type", "key", "at"].includes(m.t)) {
      if (m.t === "size" && !size) return (size = m), sized(m);
      if (driver) queue = queue.then(() => !ended && driver.do(m)).catch((e) => log("live", m.t, e.message));
    }
  };
  ws.onclose = () => end("The connection closed");
  ws.onerror = () => {};
  try {
    await new Promise((r, j) => {
      ws.addEventListener("open", r, { once: true });
      ws.addEventListener("close", () => j(new Error("Couldn't reach the preview's room")), { once: true });
    });
    state("starting", "Opening it");
    const offer = readOffer(run_id);
    if (!offer) throw new Error("This Mac doesn't know how to open it any more. Ask Claude to offer it again");
    await Promise.race([firstSize, sleep(5000)]);
    if (ended) return;
    opening = drivers[offer.kind]({ ...offer, project }, { size, onFrame, send, state, log, signal: closed.signal });
    driver = await opening;
    if (ended) return;
    state("live", "Live");
    log("live", run_id, offer.kind);
    driver.gone.then(() => end("The app stopped on the Mac", true));
  } catch (e) {
    if (ended) return;
    log("live failed", run_id, e.message);
    await end(String(e.message ?? e).slice(0, 400), true, e.reason ? { reason: e.reason, ...(e.command ? { command: e.command } : {}) } : {});
  }
}

export async function endPreviews() {
  await Promise.all([...open.values()].map((p) => p.end("The Mac's Prtl agent stopped")));
}
