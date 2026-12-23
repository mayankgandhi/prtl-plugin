// Your Macs as one team, from one Mac's side (docs/plans/idea-to-live.md §3): how this Mac is doing, staying awake while
// it works, hearing that it's about to sleep, saving a chat's place so another Mac can carry on, picking one up, and
// waking a Mac on the same network.
import { execFile, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { gunzipSync, gzipSync } from "node:zlib";

const out = (cmd, args, opts = {}) =>
  new Promise((res, rej) => {
    execFile(cmd, args, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, ...opts }, (err, stdout, stderr) => (err ? rej(Object.assign(new Error(`${stderr || err.message}`.trim().split("\n").slice(-2).join(" ").slice(0, 300)), { code: err.code })) : res(String(stdout ?? ""))));
  });
const git = (cwd, args, opts) => out("git", ["-C", cwd, ...args], opts);
const gitOk = (cwd, ...args) => git(cwd, args).then(() => true, () => false);

// ───────────────────────────── how this Mac is doing ─────────────────────────────

/** `pmset -g batt` → {source, percent}; a Mac without a battery is on AC with no percent. */
export function parsePower(text) {
  const t = String(text ?? "");
  const pct = /(\d{1,3})%/.exec(t);
  return { source: /'Battery Power'/.test(t) ? "battery" : "ac", percent: pct ? Number(pct[1]) : null };
}
export const parseWomp = (text) => /^\s*womp\s+1\b/m.test(String(text ?? ""));

/** 192.168.1.7 with 255.255.255.0 → 192.168.1.255 */
export function broadcastOf(address, netmask) {
  const a = address.split(".").map(Number);
  const m = netmask.split(".").map(Number);
  return a.map((x, i) => (x & m[i]) | (~m[i] & 255)).join(".");
}

/** Power, and how another Mac on this network could wake this one. */
export async function macFacts() {
  const [batt, pm, route] = await Promise.all([out("/usr/bin/pmset", ["-g", "batt"]).catch(() => ""), out("/usr/bin/pmset", ["-g"]).catch(() => ""), out("/sbin/route", ["-n", "get", "default"]).catch(() => "")]);
  const name = /interface:\s*(\S+)/.exec(route)?.[1];
  const v4 = (networkInterfaces()[name] ?? []).find((i) => i.family === "IPv4" && !i.internal);
  return { power: parsePower(batt), ...(v4 && v4.mac !== "00:00:00:00:00:00" ? { wake: { mac: v4.mac, broadcast: broadcastOf(v4.address, v4.netmask), on: parseWomp(pm) } } : {}) };
}

// macOS tells any app in the login session that the Mac is about to sleep. JavaScript for Automation can listen, so
// there's nothing to compile or install.
const LISTENER = `
ObjC.import("AppKit");
ObjC.import("stdlib");
ObjC.registerSubclass({ name: "PrtlSleep", methods: {
  "sleep:": { types: ["void", ["id"]], implementation: () => console.log("sleep") },
  "wake:": { types: ["void", ["id"]], implementation: () => console.log("wake") },
  "gone:": { types: ["void", ["id"]], implementation: () => $.exit(0) } } });
const o = $.PrtlSleep.alloc.init, c = $.NSWorkspace.sharedWorkspace.notificationCenter;
c.addObserverSelectorNameObject(o, "sleep:", $.NSWorkspaceWillSleepNotification, $());
c.addObserverSelectorNameObject(o, "wake:", $.NSWorkspaceDidWakeNotification, $());
// Its input ends when the agent does, however that ends: then this ends too.
const input = $.NSFileHandle.fileHandleWithStandardInput;
$.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(o, "gone:", $.NSFileHandleReadToEndOfFileCompletionNotification, input);
input.readToEndOfFileInBackgroundAndNotify;
console.log("ready");
$.NSRunLoop.currentRunLoop.run;
`;

/** Calls onSleep just before this Mac sleeps and onWake after. Restarts its listener if macOS ends it. */
export function watchSleep({ onSleep, onWake, log = () => {}, command = ["/usr/bin/osascript", ["-l", "JavaScript", "-e", LISTENER]] }) {
  let stopped = false;
  let child = null;
  const start = () => {
    if (stopped) return;
    child = spawn(command[0], command[1], { stdio: ["pipe", "pipe", "pipe"] });
    const line = (l) => {
      if (l.trim() === "sleep") onSleep();
      else if (l.trim() === "wake") onWake();
    };
    // console.log goes to stderr in JavaScript for Automation.
    for (const s of [child.stdout, child.stderr]) createInterface({ input: s }).on("line", line);
    child.on("error", (e) => log("sleep listener", e.message));
    child.on("exit", () => !stopped && setTimeout(start, 30_000).unref());
  };
  start();
  return () => {
    stopped = true;
    child?.kill();
  };
}

/** Holds one `caffeinate` while there's a reason to: a chat working, a preview open. A closed lid still sleeps. */
export function awakeKeeper({ log = () => {}, spawnIt = () => spawn("/usr/bin/caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore" }) } = {}) {
  let child = null;
  return (needed) => {
    if (needed && !child) {
      child = spawnIt();
      child.on?.("exit", () => (child = null));
      child.on?.("error", () => (child = null));
      log("keeping this Mac awake");
    } else if (!needed && child) {
      child.kill();
      child = null;
      log("letting this Mac sleep");
    }
    return !!child;
  };
}

// ───────────────────────────── waking another Mac ─────────────────────────────

/** A wake-on-LAN packet: six FF bytes, then the Mac's address 16 times. */
export function wakePacket(mac) {
  const m = Buffer.from(mac.replace(/[^0-9a-f]/gi, ""), "hex");
  if (m.length !== 6) throw new Error("Not a hardware address");
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(m)]);
}

/** Sends it a few times, to the network it was last on and to this one. */
export async function wakeMac({ mac, broadcast }, { port = 9, times = 4, gap = 700 } = {}) {
  const packet = wakePacket(mac);
  const socket = createSocket("udp4");
  await new Promise((r, j) => (socket.once("error", j), socket.bind(0, r)));
  socket.setBroadcast(true);
  const to = [...new Set([broadcast, "255.255.255.255"].filter(Boolean))];
  let sent = 0;
  for (let i = 0; i < times; i++) {
    for (const address of to) await new Promise((r) => socket.send(packet, port, address, (e) => (e || sent++, r())));
    if (i < times - 1) await new Promise((r) => setTimeout(r, gap));
  }
  socket.close();
  return sent;
}

// ───────────────────────────── a chat's place: saved here, picked up there ─────────────────────────────

/** Where Claude Code keeps a folder's conversations: the path with everything but letters and digits as "-". */
export const transcriptPath = (cwd, session, home = homedir()) => join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${session}.jsonl`);
const refOf = (runId) => `refs/prtl/${runId}`;
/** The server takes files up to 12 MB. */
const MAX_PART = 11_500_000;
const who = ["-c", "user.name=Prtl", "-c", "user.email=prtl@localhost"];

const saved = new Map(); // run id → what the last checkpoint was made from

/**
 * Saves where a chat is: its branch with uncommitted work as one last commit, and the conversation. Nothing in the
 * worktree changes (it goes through a throwaway index and a ref of its own). Null when nothing changed since the last.
 */
export async function makeCheckpoint({ runId, cwd, session, base, home = homedir() }) {
  const file = transcriptPath(cwd, session, home);
  if (!existsSync(file)) return null;
  const top = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  const tmp = mkdtempSync(join(tmpdir(), "prtl-place-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(tmp, "index") };
    const tip = (await git(top, ["rev-parse", "HEAD"])).trim();
    await git(top, ["read-tree", "HEAD"], { env });
    await git(top, ["add", "-A"], { env });
    // What the owner attached is kept out of git on purpose; it still has to come along.
    if (existsSync(join(top, ".prtl"))) await git(top, ["add", "-f", "--", ".prtl"], { env }).catch(() => {});
    const tree = (await git(top, ["write-tree"], { env })).trim();
    const size = statSync(file).size;
    const key = `${tip}:${tree}:${size}`;
    if (saved.get(runId) === key) return null;
    const head = (await git(top, [...who, "commit-tree", tree, "-p", tip, "-m", "Prtl: work in progress"])).trim();
    const baseRef = (await gitOk(top, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`)) ? `origin/${base}` : base;
    const from = (await git(top, ["merge-base", baseRef, tip])).trim();
    await git(top, ["update-ref", refOf(runId), head]);
    const bundleFile = join(tmp, "place.bundle");
    await git(top, ["bundle", "create", bundleFile, refOf(runId), `^${from}`]);
    const bundle = gzipSync(readFileSync(bundleFile));
    const transcript = gzipSync(readFileSync(file));
    if (bundle.length > MAX_PART || transcript.length > MAX_PART) throw Object.assign(new Error(`it's too large to move (${((bundle.length + transcript.length) / 1e6).toFixed(0)} MB)`), { tooLarge: true, key });
    return { key, bundle, transcript, base: from, head, wip: true, session_id: session };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
export const checkpointSaved = (runId, key) => saved.set(runId, key);

/** Keeps a branch's or worktree's old state under a ref of its own before it's replaced. */
async function keepOld(top, runId, commit) {
  await git(top, ["update-ref", `refs/prtl-old/${runId}/${Date.now()}`, commit]);
}

/**
 * Carries on a chat that was on another Mac: its commits, its uncommitted work as uncommitted work, and its
 * conversation, in a worktree of the same name. An older copy here (a chat that moved away and comes back) is kept
 * under refs/prtl-old first. Returns {path, branch}.
 */
export async function adoptCheckpoint({ runId, top, worktree, branch, checkpoint, session, oldCwd, bundle, transcript, home = homedir() }) {
  const path = join(top, ".claude", "worktrees", worktree);
  const tmp = mkdtempSync(join(tmpdir(), "prtl-place-"));
  try {
    const file = join(tmp, "place.bundle");
    writeFileSync(file, gunzipSync(bundle));
    if (!(await gitOk(top, "cat-file", "-e", `${checkpoint.base}^{commit}`))) await git(top, ["fetch", "origin"]).catch(() => {});
    if (!(await gitOk(top, "cat-file", "-e", `${checkpoint.base}^{commit}`))) throw new Error("This Mac's copy of the project is missing the commits it started from, and couldn't fetch them");
    await git(top, ["fetch", file, `+${refOf(runId)}:${refOf(runId)}`]);
    const name = branch || worktree;
    if (existsSync(path)) {
      const env = { ...process.env, GIT_INDEX_FILE: join(tmp, "index") };
      await git(path, ["read-tree", "HEAD"], { env });
      await git(path, ["add", "-A"], { env });
      const tree = (await git(path, ["write-tree"], { env })).trim();
      await keepOld(top, runId, (await git(path, [...who, "commit-tree", tree, "-p", "HEAD", "-m", "Prtl: before it came back"])).trim());
      await git(path, ["reset", "--hard", checkpoint.head]);
      await git(path, ["clean", "-fd"]);
    } else {
      if (await gitOk(top, "rev-parse", "--verify", "--quiet", `refs/heads/${name}`)) await keepOld(top, runId, (await git(top, ["rev-parse", `refs/heads/${name}`])).trim());
      mkdirSync(dirname(path), { recursive: true });
      await git(top, ["worktree", "add", "-B", name, path, checkpoint.head]);
    }
    // The last commit was the uncommitted work: take the commit back and leave the files.
    if (checkpoint.wip) await git(path, ["reset", "--mixed", "--quiet", "HEAD~1"]);
    let words = gunzipSync(transcript).toString("utf8");
    if (oldCwd && oldCwd !== path) words = words.split(JSON.stringify(oldCwd).slice(1, -1)).join(JSON.stringify(path).slice(1, -1));
    const to = transcriptPath(path, session, home);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, words, { mode: 0o600 });
    return { path, branch: name };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** A short fingerprint of files, to notice that the plugin was updated. */
export function fingerprint(files) {
  const h = createHash("sha256");
  for (const f of files) h.update(existsSync(f) ? readFileSync(f) : "-");
  return h.digest("hex").slice(0, 16);
}
