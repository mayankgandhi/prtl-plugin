#!/usr/bin/env node
// Prtl agent for this Mac: runs the requests you start from Prtl's project pages.
//
// It keeps one socket open to your Prtl server (it dials out: no Tailscale, no open ports), and for each command
// it gets, it drives Claude Code's background sessions:
//
//   start    git worktree add (a new branch, an existing one or a PR's), attachments saved under .prtl/, then
//            claude --bg -n <name> [--model] [--effort] [--permission-mode] --append-system-prompt <brief> <request>
//            (or claude --bg --resume <session> for a terminal session that became a request, or, for a chat with no
//            project, claude --bg in a new empty folder under ~/Prtl)
//   end      a terminal session: claude stop <id> in the background, else SIGTERM to its process (conversation kept)
//   reply    claude stop <id>, then claude --bg --resume <session> <your reply>
//   inject   queue a message in inbox/<session>/<seq>.json: the session's hook hands it over at its next step
//   pr       the pull request as GitHub has it now (pull-request.mjs)
//   inspect  the worktree's diff against its base and its pull request;  merge  gh pr merge;  remove_rule
//   stop     claude stop <id>
//   cleanup, shelve  remove the worktree only when nothing in it would be lost (copies.mjs; cleanup with `force`
//            regardless); the branch and the conversation stay. A chat with no project keeps
//            its folder unless it's empty: there's no branch holding what it made)
//   adopt    carry on a chat from another Mac's checkpoint (team.mjs);  yield  let go of one that moved away
//
// Two messages come straight over the socket and are never queued: "live" opens what Claude offered to show
// (live.mjs), and "wake" wakes a sleeping Mac on this network.
//
// Every request runs in its own worktree, prtl-<id>, which this agent records in runs.json first: that's how the
// Prtl plugin's hooks in the session know it's a request (its questions go to your phone, its steps and final
// message to the request's page). A watcher notices sessions that die, and every few seconds the agent compares the
// sessions running here with what it last told Prtl, and sends the full list when it changed (sessions.mjs).
//
//   prtl agent run                      run in the foreground (what launchd runs)
//   prtl agent on | off                 keep it running with launchd (starts at login, restarts if it stops)
//   prtl agent status                   is it running, which projects are on this Mac
//   prtl project add [path] [--name N] [--slug S]   make a project for a folder (default: the current folder)
//   prtl project list                   this Mac's projects
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, statSync, rmSync, copyFileSync, readdirSync, renameSync, mkdtempSync, watch as fsWatch } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { looseRoot } from "./legacy-install.mjs";
import { OURS, removeCopy, restoreCopy, unsaved } from "./copies.mjs";
import { copyDriver, dropOffer, endPreviews, livePreviews, openPreview, reapPreviews } from "./live.mjs";
import { keepLink } from "./link.mjs";
import { outbox, runChat } from "./outbox.mjs";
import { PR_FIELDS, firstFolder, lookAtPullRequest } from "./pull-request.mjs";
import { liveSessions, repoOf, watchSessions } from "./sessions.mjs";
import { noteLink } from "./status.mjs";
import { adoptCheckpoint, awakeKeeper, checkpointSaved, fingerprint, macFacts, makeCheckpoint, wakeMac, watchSleep } from "./team.mjs";

const CONFIG_DIR = process.env.PRTL_CONFIG_DIR ?? join(homedir(), ".config", "prtl");
const CONFIG = join(CONFIG_DIR, "config.json");
const STATE = join(CONFIG_DIR, "agent-state.json");
/** worktree name → { run_id, project, project_name }: read by the plugin's hooks (see prtl.mjs detectRun). */
const RUNS_MAP = join(CONFIG_DIR, "runs.json");
/** Conversations that began with /clear inside a request (prtl.mjs noteCleared): session id → the request */
const CLEARED = join(CONFIG_DIR, "cleared.json");
const LOG = join(CONFIG_DIR, "agent.log");
const LABEL = "live.chance.prtl.agent";
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const COPY = join(CONFIG_DIR, "agent.mjs");
/** 3: runs chats with no project (cmd.loose), which the server asks for before it sends one. 4: live previews, moving chats. 5: the full list of sessions. */
const VERSION = "7";
/**
 * Where chats with no project get their folders: ~/Prtl/prtl-<id>. Outside the folders macOS guards, and one folder
 * for all of them, because Claude Code works only in folders you trusted: trusting this one once covers those inside it.
 */
const LOOSE_ROOT = process.env.PRTL_LOOSE_DIR ?? looseRoot(homedir());
/** Steer messages waiting for a session (inbox.mjs reads them) and the markers it leaves (see reportDelivered). */
const INBOX = join(CONFIG_DIR, "inbox");

// ───────────────────────────── basics ─────────────────────────────

/**
 * Where Prtl is. A Mac paired before the move saved a workers.dev address: it reads as the new one, and the sign-in
 * still works there because it's the same hub.
 */
const MOVED = {
  "https://portal.mayankgandhi50.workers.dev": "https://app.getprtl.ai",
  "https://portal-staging.mayankgandhi50.workers.dev": "https://staging.getprtl.ai",
};
const atNewAddress = (url) => MOVED[url.replace(/\/+$/, "").toLowerCase()] ?? url.replace(/\/+$/, "");
const moved = (cfg) => (typeof cfg?.url === "string" ? { ...cfg, url: atNewAddress(cfg.url) } : cfg);

function loadConfig() {
  if (process.env.PRTL_URL && process.env.PRTL_TOKEN) return moved({ url: process.env.PRTL_URL, token: process.env.PRTL_TOKEN, machine: process.env.PRTL_MACHINE });
  try {
    return moved(JSON.parse(readFileSync(CONFIG, "utf8")));
  } catch {
    return null;
  }
}
function log(...args) {
  const line = `${new Date().toISOString()} ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`;
  if (process.env.PRTL_AGENT_STDOUT) console.log(line);
  try {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    if (existsSync(LOG) && statSync(LOG).size > 2_000_000) rmSync(LOG);
    appendFileSync(LOG, `${line}\n`);
  } catch {}
}
async function http(cfg, method, path, body, { timeoutMs = 15000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(cfg.url + path, {
      method,
      signal: ctl.signal,
      headers: { authorization: `Bearer ${cfg.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    if (!res.ok) throw Object.assign(new Error(json?.error?.message ?? `HTTP ${res.status}`), { status: res.status, code: json?.error?.code });
    return json;
  } finally {
    clearTimeout(timer);
  }
}
const readJson = (p, d) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return d;
  }
};
const writeJson = (p, v) => {
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  writeFileSync(p, JSON.stringify(v, null, 2), { mode: 0o600 });
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs claude (or git) without a shell. Resolves with stdout+stderr; rejects with them on a non-zero exit. */
function run(cmd, args, opts = {}) {
  return new Promise((res, rej) => {
    execFile(cmd, args, { timeout: 90_000, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      const out = `${stdout ?? ""}${stderr ?? ""}`.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
      if (err) return rej(Object.assign(new Error(out || err.message), { out }));
      res(out);
    });
  });
}

/** Folders Claude Code already trusts on this Mac: the ones Prtl offers when you make a project. */
// Looking inside these makes macOS show a privacy prompt, and the read blocks until someone answers it: the agent
// would sit offline with nobody at the Mac. Folders here are offered without a look; the first request asks instead.
const PROTECTED = ["Desktop", "Documents", "Downloads", "Library/Mobile Documents"].map((d) => join(homedir(), d) + "/");
const guarded = (path) => PROTECTED.some((p) => (path + "/").startsWith(p));

function trustedFolders() {
  const d = readJson(join(homedir(), ".claude.json"), {});
  const out = [];
  for (const [path, v] of Object.entries(d.projects ?? {})) {
    if (!v?.hasTrustDialogAccepted || path.includes("/.claude/worktrees/") || path === homedir()) continue;
    const prot = PROTECTED.find((p) => (path + "/").startsWith(p));
    if (prot) {
      if (path + "/" !== prot) out.push({ path, name: basename(path), branch: null });
      continue;
    }
    // A worktree is part of its repository: that's what's offered.
    const root = repoOf(path)?.root;
    if (root && root !== path && statSync(join(path, ".git"), { throwIfNoEntry: false })?.isFile()) {
      add(root);
      continue;
    }
    add(path);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));

  function add(path) {
    if (out.some((f) => f.path === path)) return;
    if (guarded(path + "/")) return void out.push({ path, name: basename(path), branch: null }); // a worktree's repo: no look
    let branch = null;
    let isGit = false;
    try {
      const head = readFileSync(join(path, ".git", "HEAD"), "utf8").trim();
      isGit = true;
      branch = head.startsWith("ref: refs/heads/") ? head.slice(16) : head.slice(0, 7);
    } catch (e) {
      if (e.code === "ENOTDIR") isGit = true; // a worktree's .git file
      else if (e.code === "EPERM" || e.code === "EACCES") isGit = true; // macOS privacy: can't look yet, offer it anyway
    }
    if (isGit) out.push({ path, name: basename(path), branch });
  }
}

/** Whether you've told Claude Code it may work in `path`: trusted itself, or inside a trusted folder (read-only look). */
export function isTrusted(path, config = readJson(join(homedir(), ".claude.json"), {})) {
  for (let p = path; p !== dirname(p); p = dirname(p)) if (p !== homedir() && config.projects?.[p]?.hasTrustDialogAccepted) return true;
  return false;
}

/**
 * What hello says about chats with no project: the folder they'd go in, and whether you've trusted it. The phone shows
 * the command that does that (open Claude Code there once); nothing here answers Claude Code's question for you.
 */
function looseChats() {
  return { folder: LOOSE_ROOT, ready: isTrusted(LOOSE_ROOT) };
}

// ───────────────────────────── state ─────────────────────────────

/** run_id → { bg_id, session_id, cwd, status } for the requests this Mac is running; plus recently handled commands. */
function loadState() {
  const s = readJson(STATE, {});
  return { runs: s.runs ?? {}, done: s.done ?? [], injects: s.injects ?? {} };
}
let state = loadState();
const saveState = () => {
  // Injects wait for their delivered marker; ones older than a day never will get one.
  for (const [k, v] of Object.entries(state.injects)) if (Date.now() - (v?.at ?? 0) > 86_400_000) delete state.injects[k];
  writeJson(STATE, { runs: state.runs, done: state.done.slice(-200), injects: state.injects });
};

// ───────────────────────────── commands ─────────────────────────────

const claudeBin = () => process.env.PRTL_CLAUDE ?? "claude";
const safePrompt = (s) => (s.startsWith("-") ? ` ${s}` : s);

const worktreeName = (runId) => `prtl-${runId.replace(/^run_/, "").slice(0, 10).toLowerCase()}`;
function mapRun(wt, value) {
  const m = readJson(RUNS_MAP, {});
  if (value) m[wt] = value;
  else delete m[wt];
  writeJson(RUNS_MAP, m);
}
/** runs.json "_sessions": a session the agent resumed for a request → its run, so the hooks see it as a run. */
function mapSession(sessionId, value) {
  if (!sessionId) return;
  const m = readJson(RUNS_MAP, {});
  m._sessions = m._sessions ?? {};
  if (value) m._sessions[sessionId] = value;
  else delete m._sessions[sessionId];
  writeJson(RUNS_MAP, m);
}

/** Was this background session cleared? Then it holds a new chat now, and what's done to the request must leave it alone. */
async function heldByNewChat(bg) {
  const cleared = readJson(CLEARED, {});
  if (!bg || !Object.keys(cleared).length) return false;
  try {
    return JSON.parse(await stdout(claudeBin(), ["agents", "--json", "--all"], { timeout: 20_000 })).some((a) => a.id === bg && a.pid && cleared[a.sessionId]);
  } catch {
    return false;
  }
}

const END_STALE_MS = 10 * 60_000;

/** Did the process end? Waits a few seconds for it to tidy up. */
async function gone(pid) {
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await sleep(200);
  }
  return false;
}

function parseBgId(out) {
  return /backgrounded\s*·\s*([0-9a-f]{6,})/i.exec(out)?.[1] ?? null;
}

function explain(e, path) {
  const out = String(e.out ?? e.message ?? e);
  if (/not trusted/i.test(out)) return `Claude Code doesn't trust ${path} yet: open Claude Code in that folder once on this Mac and accept the prompt`;
  if (e.code === "ENOENT") return `Couldn't find the claude command on this Mac (PATH: ${process.env.PATH})`;
  if (/EPERM|Operation not permitted/i.test(out)) return `macOS blocked access to ${path}: allow node in System Settings → Privacy & Security → Files and Folders`;
  return out.split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 500) || "Claude Code didn't start";
}

// What the phone may choose. Never bypassPermissions or dontAsk, whatever the command says.
const MODELS = new Set(["fable", "opus", "sonnet", "haiku"]);
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const MODES = new Set(["acceptEdits", "auto", "plan"]); // "manual" is Claude Code's default: no flag

/** --model / --effort / --permission-mode for a run's options. */
function optionFlags(options) {
  const o = options && typeof options === "object" ? options : {};
  const flags = [];
  if (MODELS.has(o.model)) flags.push("--model", o.model);
  if (EFFORTS.has(o.effort)) flags.push("--effort", o.effort);
  if (MODES.has(o.permission_mode)) flags.push("--permission-mode", o.permission_mode);
  return flags;
}

/**
 * A project's coordinator (the server's lead.ts) may look, and do nothing else here: no edits, no commands, no other
 * MCP servers. What it can do goes through Prtl's own tools, which the server gives only to it.
 */
function leadFlags(options) {
  const lib = dirname(fileURLToPath(import.meta.url));
  const env = process.env.PRTL_CONFIG_DIR ? { env: { PRTL_CONFIG_DIR: process.env.PRTL_CONFIG_DIR } } : {};
  return [
    ...optionFlags({ ...(options ?? {}), permission_mode: null }),
    "--permission-mode", "default",
    "--tools", "Read,Grep,Glob,AskUserQuestion",
    "--allowedTools", "Read,Grep,Glob,mcp__prtl",
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { prtl: { command: process.execPath, args: [join(lib, "prtl.mjs"), "mcp"], ...env } } }),
  ];
}
const flagsFor = (cmd, options) => (cmd.kind === "lead" ? leadFlags(options) : optionFlags(options));

const git = (cwd, ...a) => stdout("git", ["-C", cwd, ...a], { maxBuffer: 64 * 1024 * 1024 });
const gitOk = (cwd, ...a) => git(cwd, ...a).then(() => true, () => false);

/** The repo's default branch name ("main"): origin's HEAD, else main or master, else the current branch. */
async function defaultBranch(top) {
  try {
    const ref = (await git(top, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")).trim();
    if (ref) return ref.replace(/^origin\//, "");
  } catch {}
  for (const b of ["main", "master"]) if ((await gitOk(top, "rev-parse", "--verify", "--quiet", `refs/heads/${b}`)) || (await gitOk(top, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`))) return b;
  try {
    return (await git(top, "branch", "--show-current")).trim() || null;
  } catch {
    return null;
  }
}

/** origin/<name> when it exists, else <name>. */
async function refFor(top, name) {
  if (await gitOk(top, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}`)) return `origin/${name}`;
  return name;
}

const safeName = (name, fallback) => {
  const n = basename(String(name ?? "")).replace(/[^A-Za-z0-9._ -]+/g, "_").replace(/^\.+/, "").trim().slice(0, 80);
  return n || fallback;
};

/** Adds .prtl/ to the repo's info/exclude once (shared by every worktree). */
async function excludePrtl(cwd) {
  try {
    const common = (await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim();
    const file = join(common, "info", "exclude");
    const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (cur.split("\n").some((l) => l.trim() === ".prtl/" || l.trim() === ".prtl")) return;
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${cur && !cur.endsWith("\n") ? "\n" : ""}.prtl/\n`);
  } catch (e) {
    log("exclude .prtl failed", e.message);
  }
}

async function fetchBlob(cfg, ref) {
  const res = await fetch(`${cfg.url}/v1/agent/blobs/${encodeURIComponent(ref)}`, { headers: { authorization: `Bearer ${cfg.token}` }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Saves a message's attachments into <cwd>/.prtl/attachments/<n>-<name> (n continues after what's there).
 * Returns [{path (relative to cwd), name, mime}]; throws with the file's name when one can't be fetched.
 */
async function saveAttachments(cfg, cwd, attachments) {
  const list = (Array.isArray(attachments) ? attachments : []).filter((a) => a && typeof a === "object" && typeof a.ref === "string");
  if (!list.length) return [];
  const dir = join(cwd, ".prtl", "attachments");
  mkdirSync(dir, { recursive: true });
  await excludePrtl(cwd);
  let n = 0;
  try {
    n = readdirSync(dir).length;
  } catch {}
  const saved = [];
  for (const a of list) {
    n++;
    const name = safeName(a.name, `file-${n}`);
    let bytes;
    try {
      bytes = await fetchBlob(cfg, a.ref);
    } catch (e) {
      throw new Error(`Couldn't get the attachment ${name} from Prtl (${e.message})`);
    }
    const rel = join(".prtl", "attachments", `${n}-${name}`);
    writeFileSync(join(cwd, rel), bytes);
    saved.push({ path: rel, name, mime: a.mime ?? null });
  }
  return saved;
}

const withAttachments = (text, saved) => (saved.length ? `${text}\n\nAttached files (saved in your working folder; read them as needed):\n${saved.map((s) => `- ${s.path}`).join("\n")}` : text);

/** The current branch of a folder, waiting a moment for a new session's checkout. */
async function currentBranch(cwd) {
  for (let i = 0; i < 10; i++) {
    try {
      return (await run("git", ["-C", cwd, "branch", "--show-current"])) || null;
    } catch {
      await sleep(500);
    }
  }
  return null;
}

/** Makes the request's worktree: a new branch off a base, an existing branch, or an open PR's head branch. */
async function makeWorktree(top, wt, options) {
  const path = join(top, ".claude", "worktrees", wt);
  if (existsSync(path)) return { path, branch: (await git(path, "branch", "--show-current").catch(() => "")).trim() || null, created: false, newBranch: false };
  mkdirSync(dirname(path), { recursive: true });
  const o = options ?? {};
  const fetchQuiet = (...a) => git(top, "fetch", "origin", ...a).catch((e) => log("fetch", a.join(" "), e.message));
  let branch = wt;
  let args;
  let newBranch = false;
  let existing = o.branch ?? null;
  if (!existing && o.pr) {
    await fetchQuiet();
    try {
      existing = JSON.parse(await stdout("gh", ["pr", "view", String(o.pr), "--json", "headRefName"], { cwd: top })).headRefName;
    } catch (e) {
      throw new Error(`Couldn't find PR #${o.pr} (${e.code === "ENOENT" ? "the GitHub CLI isn't installed on this Mac" : e.message})`);
    }
    if (!existing) throw new Error(`PR #${o.pr} has no head branch`);
  }
  if (existing) {
    branch = existing;
    await fetchQuiet(existing);
    if (await gitOk(top, "rev-parse", "--verify", "--quiet", `refs/heads/${existing}`)) args = ["worktree", "add", path, existing];
    else if (await gitOk(top, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${existing}`)) args = ["worktree", "add", "--track", "-b", existing, path, `origin/${existing}`];
    else throw new Error(`There's no branch ${existing} in this repository`);
  } else {
    const base = o.base || (await defaultBranch(top));
    if (!base) throw new Error("Couldn't tell which branch to start from: pick a base branch");
    await fetchQuiet(base);
    const start = await refFor(top, base);
    if (!(await gitOk(top, "rev-parse", "--verify", "--quiet", `${start}^{commit}`))) throw new Error(`There's no branch ${base} in this repository`);
    args = ["worktree", "add", "--no-track", "-b", wt, path, start];
    newBranch = true;
  }
  try {
    await git(top, ...args);
  } catch (e) {
    throw new Error(/already (checked out|used by worktree)/i.test(e.text ?? e.message) ? `Branch ${branch} is already checked out in another worktree on this Mac` : `Couldn't make the worktree: ${(e.text ?? e.message).split("\n")[0]}`);
  }
  return { path, branch, created: true, newBranch };
}

/**
 * The coordinator's folder: the default branch as it is now, on no branch of its own (it never commits). Looked at
 * again before each of its turns, so what it reads is what's there today.
 */
async function leadWorktree(top, wt) {
  const path = join(top, ".claude", "worktrees", wt);
  const base = await defaultBranch(top);
  if (base) await stdout("git", ["-C", top, "fetch", "origin", base], { timeout: 15_000 }).catch((e) => log("fetch", base, e.message));
  const start = base ? await refFor(top, base) : "HEAD";
  if (existsSync(path)) {
    await git(path, "checkout", "--detach", "--quiet", start).catch((e) => log("coordinator checkout", e.message));
    return { path, branch: null, created: false, newBranch: false };
  }
  mkdirSync(dirname(path), { recursive: true });
  await git(top, "worktree", "prune").catch(() => {});
  try {
    await git(top, "worktree", "add", "--detach", path, start);
  } catch (e) {
    throw new Error(`Couldn't make the worktree: ${(e.text ?? e.message).split("\n")[0]}`);
  }
  return { path, branch: null, created: true, newBranch: false };
}

async function dropWorktree(top, made, wt) {
  if (!made?.created) return;
  await git(top, "worktree", "remove", "--force", "--force", made.path).catch(() => {});
  if (made.newBranch) await git(top, "branch", "-D", wt).catch(() => {});
}

/**
 * A chat with no project: claude --bg in a new empty folder of its own. The folder's name is the request's worktree
 * name, so the session's hooks find their request the same way (prtl.mjs detectRun).
 */
async function startLoose(cfg, cmd) {
  const wt = worktreeName(cmd.run_id);
  const cwd = join(LOOSE_ROOT, wt);
  const made = !existsSync(cwd);
  const drop = () => {
    mapRun(wt, null);
    if (made) rmSync(cwd, { recursive: true, force: true });
  };
  let saved;
  try {
    mkdirSync(cwd, { recursive: true });
    saved = await saveAttachments(cfg, cwd, cmd.attachments);
  } catch (e) {
    drop();
    return { ok: false, error: e.message };
  }
  // No project: what it asks is shown under this Mac's name.
  mapRun(wt, { run_id: cmd.run_id, project: null, project_name: cfg.machine ?? null, at: new Date().toISOString() });
  let out;
  try {
    out = await run(claudeBin(), ["--bg", "-n", cmd.name ?? cmd.title ?? "Prtl chat", ...optionFlags(cmd.options), "--append-system-prompt", cmd.system ?? "", safePrompt(withAttachments(cmd.prompt, saved))], { cwd });
  } catch (e) {
    drop();
    return { ok: false, error: explain(e, LOOSE_ROOT) };
  }
  const bg = parseBgId(out);
  if (!bg) {
    drop();
    return { ok: false, error: `Claude Code said: ${out.slice(0, 300)}` };
  }
  state.runs[cmd.run_id] = { bg_id: bg, session_id: null, cwd, project: null, loose: true, status: "working", started_at: Date.now(), options: cmd.options ?? null };
  saveState();
  log("started with no project", cmd.run_id, bg, cwd);
  return { ok: true, bg_id: bg, worktree: cwd, branch: null };
}

/** Is there anything in a chat's folder besides what Prtl put there? */
function madeNothing(dir) {
  return readdirSync(dir).every((n) => n === ".prtl" || n === ".claude" || n === ".DS_Store");
}

/** Merges under way, by what they merge. */
const merging = new Map();
async function mergePullRequest(cmd) {
  const cwd = firstFolder([cmd.cwd, state.runs[cmd.run_id]?.cwd, cmd.path]) ?? cmd.cwd;
  if (!cwd || !existsSync(cwd)) return { ok: false, error: `The request's folder ${cwd ?? "(unknown)"} is gone on this Mac` };
  if (!cmd.number) return { ok: false, error: "There's no pull request to merge" };
  let method = ["merge", "squash", "rebase"].includes(cmd.method) ? cmd.method : null;
  try {
    if (!method) {
      const allowed = JSON.parse(await stdout("gh", ["repo", "view", "--json", "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed"], { cwd }));
      method = allowed.mergeCommitAllowed ? "merge" : allowed.squashMergeAllowed ? "squash" : allowed.rebaseMergeAllowed ? "rebase" : null;
      if (!method) return { ok: false, error: "This repository allows no merge method" };
    }
    // Only the commit whose checks were looked at: GitHub refuses when another came in since.
    await stdout("gh", ["pr", "merge", String(cmd.number), `--${method}`, ...(cmd.head ? ["--match-head-commit", String(cmd.head)] : [])], { cwd, timeout: 120_000 });
  } catch (e) {
    return { ok: false, error: e.code === "ENOENT" ? "The GitHub CLI isn't installed on this Mac: brew install gh" : String(e.text ?? e.message).trim().split("\n").slice(-2).join(" ").slice(0, 400) };
  }
  return { ok: true, pr: await pullRequestOf(cwd, String(cmd.number)) };
}

const HANDLERS = {
  async start(cfg, cmd) {
    if (cmd.loose) return startLoose(cfg, cmd);
    const p = cmd.project ?? {};
    const resume = typeof cmd.resume_session === "string" && cmd.resume_session ? cmd.resume_session : null;
    const folder = resume ? (cmd.cwd ?? p.path) : p.path;
    try {
      if (!statSync(folder).isDirectory()) throw new Error("not a folder");
    } catch (e) {
      if (e.code === "EPERM" || e.code === "EACCES") return { ok: false, error: explain(e, folder) };
      return { ok: false, error: `The folder ${folder} doesn't exist on ${cfg.machine ?? "this Mac"}` };
    }
    let top;
    try {
      top = (await run("git", ["-C", p.path ?? folder, "rev-parse", "--show-toplevel"])).split("\n")[0];
    } catch {
      return { ok: false, error: `${p.path ?? folder} isn't a git repository: requests run in their own git worktree` };
    }
    const wt = worktreeName(cmd.run_id);
    const name = cmd.name ?? cmd.title ?? "Prtl request";
    const lead = cmd.kind === "lead";
    const flags = flagsFor(cmd, cmd.options);
    const owner = { run_id: cmd.run_id, project: p.slug ?? null, project_name: p.name ?? null, ...(lead ? { kind: "lead" } : {}), at: new Date().toISOString() };

    // A terminal session that became a request: continue it where it ran. Its hooks see it as a run through _sessions.
    if (resume) {
      let saved;
      try {
        saved = await saveAttachments(cfg, folder, cmd.attachments);
      } catch (e) {
        return { ok: false, error: e.message };
      }
      mapSession(resume, owner);
      let out;
      try {
        out = await run(claudeBin(), ["--bg", "--resume", resume, "-n", name, ...flags, "--append-system-prompt", cmd.system ?? "", safePrompt(withAttachments(cmd.prompt, saved))], { cwd: folder });
      } catch (e) {
        mapSession(resume, null);
        return { ok: false, error: explain(e, folder) };
      }
      const bg = parseBgId(out);
      if (!bg) {
        mapSession(resume, null);
        return { ok: false, error: `Claude Code said: ${out.slice(0, 300)}` };
      }
      state.runs[cmd.run_id] = { bg_id: bg, session_id: resume, cwd: folder, project: p, status: "working", started_at: Date.now(), options: cmd.options ?? null, resumed: true };
      saveState();
      log("resumed session as a request", cmd.run_id, bg, folder);
      return { ok: true, bg_id: bg, worktree: folder, branch: await currentBranch(folder), session_id: resume };
    }

    // A coordinator starting over: the session it had here must not go on beside the new one, and it leaves Claude
    // Code's list so old ones don't pile up (the conversation stays on disk). Before the folder is made: rm takes it.
    const old = lead ? state.runs[cmd.run_id] : null;
    if (old?.bg_id && !(await heldByNewChat(old.bg_id))) {
      old.status = "starting"; // so the watcher doesn't report it gone
      await run(claudeBin(), ["stop", old.bg_id]).catch(() => {});
      await run(claudeBin(), ["rm", old.bg_id]).catch(() => {});
    }

    // Every request gets its own worktree, even a page change: it's how the session's hooks know it's a request.
    let made;
    try {
      made = lead ? await leadWorktree(top, wt) : await makeWorktree(top, wt, cmd.options);
    } catch (e) {
      return { ok: false, error: e.message };
    }
    let saved;
    try {
      saved = await saveAttachments(cfg, made.path, cmd.attachments);
    } catch (e) {
      await dropWorktree(top, made, wt);
      return { ok: false, error: e.message };
    }
    mapRun(wt, owner);
    let out;
    try {
      out = await run(claudeBin(), ["--bg", "-n", name, ...flags, "--append-system-prompt", cmd.system ?? "", safePrompt(withAttachments(cmd.prompt, saved))], { cwd: made.path });
    } catch (e) {
      mapRun(wt, null);
      await dropWorktree(top, made, wt);
      return { ok: false, error: explain(e, p.path) };
    }
    const bg = parseBgId(out);
    if (!bg) {
      mapRun(wt, null);
      await dropWorktree(top, made, wt);
      return { ok: false, error: `Claude Code said: ${out.slice(0, 300)}` };
    }
    state.runs[cmd.run_id] = { bg_id: bg, session_id: null, cwd: made.path, project: p, status: "working", started_at: Date.now(), options: cmd.options ?? null, checkpoint: cmd.checkpoint === true, ...(lead ? { kind: "lead" } : {}) };
    saveState();
    log("started", cmd.run_id, bg, made.path);
    return { ok: true, bg_id: bg, worktree: made.path, branch: lead ? null : (made.branch ?? (await currentBranch(made.path))) };
  },

  async reply(cfg, cmd) {
    const r = state.runs[cmd.run_id] ?? {};
    const bg = cmd.bg_id ?? r.bg_id;
    if (bg && !(await heldByNewChat(bg))) await run(claudeBin(), ["stop", bg]).catch(() => {}); // already stopped is fine (this is also "interrupt now")
    const cwd = cmd.cwd ?? r.cwd;
    if (cmd.kind === "lead") {
      // These words come with this turn: they mustn't reach it a second time from the inbox.
      if (/^[A-Za-z0-9_-]{1,100}$/.test(cmd.session_id ?? "")) for (const seq of Array.isArray(cmd.drop_inbox) ? cmd.drop_inbox : []) if (Number.isInteger(seq)) rmSync(join(INBOX, cmd.session_id, `${seq}.json`), { force: true });
      // Each turn is a new background session of the same conversation: the last one goes from Claude Code's list.
      const top = cwd && existsSync(cwd) ? await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir").then((d) => dirname(d.trim()), () => null) : null;
      if (bg && !(await heldByNewChat(bg))) await run(claudeBin(), ["rm", bg]).catch(() => {});
      if (top) await leadWorktree(top, basename(cwd)).catch((e) => log("coordinator folder", e.message));
    }
    // Archived, and its worktree removed since: put back from the branch first.
    if (cmd.restore && cwd && !existsSync(cwd)) {
      try {
        await restoreCopy(cwd, cmd.restore.branch);
        mapRun(basename(cwd), { run_id: cmd.run_id, project: cmd.restore.project ?? null, project_name: cmd.restore.project_name ?? null, at: new Date().toISOString() });
      } catch (e) {
        return { ok: false, error: `Couldn't bring back its copy of the code: ${e.message}` };
      }
    }
    if (!cwd || !existsSync(cwd)) return { ok: false, error: `The request's folder ${cwd ?? "(unknown)"} is gone on this Mac` };
    let saved;
    try {
      saved = await saveAttachments(cfg, cwd, cmd.attachments);
    } catch (e) {
      return { ok: false, error: e.message };
    }
    let out;
    try {
      out = await run(claudeBin(), ["--bg", "--resume", cmd.session_id, ...flagsFor(cmd, cmd.options ?? r.options), "--append-system-prompt", cmd.system ?? "", safePrompt(withAttachments(cmd.text, saved))], { cwd });
    } catch (e) {
      return { ok: false, error: explain(e, cwd) };
    }
    const newBg = parseBgId(out) ?? bg;
    state.runs[cmd.run_id] = { ...r, bg_id: newBg, bg_ids: [...new Set([...(r.bg_ids ?? []), bg, newBg].filter(Boolean))], session_id: cmd.session_id, cwd, status: "working", started_at: Date.now() };
    saveState();
    log("resumed", cmd.run_id, newBg);
    return { ok: true, bg_id: newBg, session_id: cmd.session_id };
  },

  /** Steer: the owner's words wait in the inbox until the session's next tool call (inbox.mjs) or its Stop. */
  async inject(cfg, cmd) {
    const sid = typeof cmd.session_id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(cmd.session_id) ? cmd.session_id : null;
    if (!sid) return { ok: false, error: "That session's id is missing, so the message couldn't be queued" };
    const cwd = cmd.cwd ?? state.runs[cmd.run_id]?.cwd ?? null;
    let saved = [];
    if (Array.isArray(cmd.attachments) && cmd.attachments.length) {
      if (!cwd || !existsSync(cwd)) return { ok: false, error: `The folder ${cwd ?? "(unknown)"} is gone on this Mac, so the attachments couldn't be saved` };
      try {
        saved = await saveAttachments(cfg, cwd, cmd.attachments);
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }
    const seq = Number(cmd.event_seq);
    if (!Number.isInteger(seq) || seq < 0) return { ok: false, error: "That message has no place in the chat, so it couldn't be queued" };
    // One file per message, written whole then renamed in: the session's hook claims each file atomically, so a
    // message never arrives twice or half-written, even while the hook is reading the others.
    const box = join(INBOX, sid);
    mkdirSync(box, { recursive: true, mode: 0o700 });
    const file = join(box, `${seq}.json`);
    const tmp = join(INBOX, `${sid}-${seq}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify({ event_seq: seq, text: String(cmd.text ?? ""), attachments: saved.map((s) => s.path), ...(cwd ? { cwd } : {}), ...(cmd.from === "lead" ? { from: "lead" } : {}), ...(cmd.about === "answer" ? { about: "answer" } : {}), at: new Date().toISOString() }), { mode: 0o600 });
    renameSync(tmp, file);
    state.injects[`${sid}-${cmd.event_seq}`] = { run_id: cmd.run_id ?? null, cwd, at: Date.now() };
    saveState();
    return { ok: true };
  },

  /** What changed in a request's worktree against its base, and the pull request for its branch. */
  async inspect(cfg, cmd) {
    const cwd = cmd.cwd ?? state.runs[cmd.run_id]?.cwd;
    if (!cwd || !existsSync(cwd)) return { ok: false, error: `The request's folder ${cwd ?? "(unknown)"} is gone on this Mac` };
    let result;
    try {
      result = await diffAgainstBase(cwd, cmd.base);
    } catch (e) {
      return { ok: false, error: `Couldn't read the changes: ${String(e.text ?? e.message).split("\n")[0]}` };
    }
    const pr = await pullRequestOf(cwd, cmd.branch);
    return { ok: true, pr, diffstat: result.diffstat, patch: result.patch, truncated: result.truncated };
  },

  /** The pull request as GitHub has it now, whether or not the request's worktree is still here. */
  pr: (cfg, cmd) => lookAtPullRequest(cmd, { stdout, map: toPullRequest }),

  /** Sent again after a short drop, while the first is still at it: it's the same merge, and says how that one went. */
  merge(cfg, cmd) {
    const key = JSON.stringify([cmd.run_id, cmd.number, cmd.method, cmd.head]);
    if (!merging.has(key)) merging.set(key, mergePullRequest(cmd).finally(() => merging.delete(key)));
    return merging.get(key);
  },

  /** Takes back a rule added with "always allow" from Prtl. */
  async remove_rule(cfg, cmd) {
    const file = settingsFile(cmd.destination, cmd.cwd);
    if (!file) return { ok: false, error: `Don't know where "${cmd.destination}" settings live` };
    if (!existsSync(file)) return { ok: true }; // nothing to take back
    let json;
    try {
      json = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return { ok: false, error: `Couldn't read ${file}` };
    }
    const allow = json?.permissions?.allow;
    if (Array.isArray(allow) && allow.includes(cmd.rule)) {
      json.permissions.allow = allow.filter((r) => r !== cmd.rule);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(json, null, 2)}\n`);
      renameSync(tmp, file);
    }
    return { ok: true };
  },

  /** Carries on a chat whose Mac fell asleep, from its last checkpoint. */
  async adopt(cfg, cmd) {
    const p = cmd.project ?? {};
    const c = cmd.checkpoint ?? {};
    let top;
    try {
      top = (await run("git", ["-C", p.path, "rev-parse", "--show-toplevel"])).split("\n")[0];
    } catch (e) {
      return { ok: false, error: /EPERM|EACCES|not permitted/i.test(String(e.out ?? e.message)) ? explain(e, p.path) : `${p.path} isn't a git repository on ${cfg.machine ?? "this Mac"}` };
    }
    const wt = worktreeName(cmd.run_id);
    let place;
    try {
      const [bundle, transcript] = [await fetchBlob(cfg, c.bundle), await fetchBlob(cfg, c.transcript)];
      place = await adoptCheckpoint({ runId: cmd.run_id, top, worktree: wt, branch: cmd.branch, checkpoint: c, session: cmd.session_id, oldCwd: cmd.cwd, bundle, transcript });
      await excludePrtl(place.path);
    } catch (e) {
      return { ok: false, error: String(e.message ?? e).slice(0, 400) };
    }
    let saved;
    try {
      saved = await saveAttachments(cfg, place.path, cmd.attachments);
    } catch (e) {
      return { ok: false, error: e.message };
    }
    mapRun(wt, { run_id: cmd.run_id, project: p.slug ?? null, project_name: p.name ?? null, at: new Date().toISOString() });
    let text;
    try {
      text = await run(claudeBin(), ["--bg", "--resume", cmd.session_id, "-n", cmd.name ?? "Prtl request", ...optionFlags(cmd.options), "--append-system-prompt", cmd.system ?? "", safePrompt(withAttachments(cmd.prompt, saved))], { cwd: place.path });
    } catch (e) {
      mapRun(wt, null);
      return { ok: false, error: explain(e, p.path) };
    }
    const bg = parseBgId(text);
    if (!bg) {
      mapRun(wt, null);
      return { ok: false, error: `Claude Code said: ${text.slice(0, 300)}` };
    }
    state.runs[cmd.run_id] = { bg_id: bg, session_id: cmd.session_id, cwd: place.path, project: p, status: "working", started_at: Date.now(), options: cmd.options ?? null, checkpoint: true };
    saveState();
    log("adopted", cmd.run_id, bg, place.path);
    return { ok: true, bg_id: bg, worktree: place.path, branch: place.branch, session_id: cmd.session_id };
  },

  /** The chat carried on at another Mac while this one slept: stop this copy. Its files stay as they are. */
  async yield(cfg, cmd) {
    const r = state.runs[cmd.run_id];
    for (const id of new Set([cmd.bg_id, r?.bg_id].filter(Boolean))) await run(claudeBin(), ["stop", id]).catch(() => {});
    if (r) {
      r.status = "moved";
      r.checkpoint = false;
      if (r.cwd) mapRun(basename(r.cwd), null);
      saveState();
    }
    log("yielded", cmd.run_id, cmd.moved_to ?? "");
    return { ok: true };
  },

  /**
   * Stop a chat you started at this Mac's terminal. A background session has Claude Code's own `stop`; one in a
   * terminal window has nothing like it, so its process is asked to quit, as closing the window would. Either way the
   * conversation is kept. The pid is the one Claude Code lists now for that session, never one from elsewhere.
   */
  async end(cfg, cmd) {
    if (Date.now() - (cmd.asked_at ?? 0) > END_STALE_MS) return { ok: false, error: `${cfg.machine ?? "The Mac"} got this too late, so nothing was stopped` };
    let list;
    try {
      list = JSON.parse(await stdout(claudeBin(), ["agents", "--json", "--all"], { timeout: 20_000 }));
    } catch (e) {
      return { ok: false, error: explain(e, "") };
    }
    for (const a of list.filter((s) => s.sessionId === cmd.session_id && Number.isInteger(s.pid) && s.pid > 1)) {
      try {
        if (a.kind === "background" && a.id) await run(claudeBin(), ["stop", a.id]);
        else process.kill(a.pid, "SIGTERM");
      } catch (e) {
        if (e.code !== "ESRCH" && !/not running|no such|already|not found/i.test(String(e.out ?? e.message))) return { ok: false, error: explain(e, "") };
      }
      if (!(await gone(a.pid))) return { ok: false, error: "Claude didn't quit: close it on the Mac" };
    }
    return { ok: true, at: Date.now() };
  },

  async stop(cfg, cmd) {
    try {
      if (!(await heldByNewChat(cmd.bg_id))) await run(claudeBin(), ["stop", cmd.bg_id]);
    } catch (e) {
      if (!/not running|no such|already|not found/i.test(String(e.out ?? e.message))) return { ok: false, error: explain(e, "") };
    }
    if (state.runs[cmd.run_id]) state.runs[cmd.run_id].status = "stopped";
    saveState();
    return { ok: true };
  },

  /** The request was archived: its worktree goes, if nothing in it would be lost. */
  async shelve(cfg, cmd) {
    const r = state.runs[cmd.run_id] ?? {};
    const path = cmd.worktree ?? r.cwd ?? null;
    if (!path || !OURS.test(path)) return { ok: true, removed: false };
    if (!existsSync(path)) return { ok: true, removed: true };
    const ids = [...new Set([...(r.bg_ids ?? []), r.bg_id, cmd.bg_id].filter(Boolean))];
    // A reply started a session here that the server didn't know of when it asked.
    if (r.bg_id && cmd.bg_id && r.bg_id !== cmd.bg_id) return { ok: true, removed: false, reason: "it's working again" };
    for (const id of ids) if (await heldByNewChat(id)) return { ok: true, removed: false, reason: "a new chat is working in it" };
    for (const id of ids) await run(claudeBin(), ["stop", id]).catch(() => {});
    const reason = await unsaved(path, await currentBranch(path));
    if (reason) return { ok: true, removed: false, reason };
    try {
      await removeCopy(path);
    } catch (e) {
      return { ok: true, removed: false, reason: e.message.slice(0, 200) };
    }
    for (const id of ids) await run(claudeBin(), ["rm", id]).catch(() => {});
    mapRun(basename(path), null);
    dropOffer(cmd.run_id);
    delete state.runs[cmd.run_id];
    saveState();
    return { ok: true, removed: true };
  },

  async cleanup(cfg, cmd) {
    const r = state.runs[cmd.run_id] ?? {};
    const wtPath = cmd.worktree ?? r.cwd ?? null;
    // A reply resumes the conversation as a new background session, so a request can have several.
    const ids = [...new Set([...(r.bg_ids ?? []), r.bg_id, cmd.bg_id].filter(Boolean))];
    // Only a worktree Prtl made is removed: a request resumed in a terminal session's own folder keeps it.
    const ours = !!wtPath && OURS.test(wtPath);
    for (const id of ids) if (await heldByNewChat(id)) return { ok: false, error: `You cleared this chat on ${cfg.machine ?? "the Mac"} and a new one is working in its folder: end that one first` };
    // Work that isn't saved is never thrown away unasked: `force` is your yes, after being told what's in it.
    if (ours && !cmd.force && existsSync(wtPath)) {
      const reason = await unsaved(wtPath, await currentBranch(wtPath));
      if (reason) return { ok: false, unsaved: reason, error: `${reason}, so its copy was kept` };
    }
    for (const id of ids) {
      await run(claudeBin(), ["stop", id]).catch(() => {});
      await run(claudeBin(), ["rm", id]).catch(() => {}); // refuses while the worktree has unpushed commits
    }
    // A chat with no project: nothing else holds what it made, so its folder goes only when that's nothing.
    let kept;
    if (cmd.loose || r.loose) {
      const own = wtPath && dirname(wtPath) === LOOSE_ROOT && /^prtl-[a-z0-9]+$/.test(basename(wtPath));
      kept = true;
      if (own && existsSync(wtPath) && madeNothing(wtPath)) {
        rmSync(wtPath, { recursive: true, force: true });
        kept = false;
      } else if (own && !existsSync(wtPath)) kept = false;
      if (own) mapRun(basename(wtPath), null);
      if (r.session_id) mapSession(r.session_id, null);
    }
    if (ours && existsSync(wtPath)) {
      // Prtl keeps the work on the branch and removes only the worktree.
      try {
        await run("git", ["-C", wtPath.split("/.claude/worktrees/")[0], "worktree", "remove", "--force", "--force", wtPath]);
      } catch (e) {
        return { ok: false, error: explain(e, wtPath) };
      }
      for (const id of ids) await run(claudeBin(), ["rm", id]).catch(() => {});
    }
    if (ours) mapRun(basename(wtPath), null);
    dropOffer(cmd.run_id);
    if (r.resumed && r.session_id) mapSession(r.session_id, null);
    delete state.runs[cmd.run_id];
    saveState();
    return kept === undefined ? { ok: true } : { ok: true, kept };
  },
};

/** Where a permission rule of this destination is written. */
function settingsFile(destination, cwd) {
  if (destination === "userSettings") return join(homedir(), ".claude", "settings.json");
  if (!cwd) return null;
  if (destination === "projectSettings") return join(cwd, ".claude", "settings.json");
  if (destination === "localSettings") return join(cwd, ".claude", "settings.local.json");
  return null;
}

// ── changes and pull requests ──

const PATCH_MAX = 400_000;

/** `git diff -z --numstat` → Map(path → [additions, deletions]); renames keep their new path. */
function parseNumstatZ(text) {
  const out = new Map();
  const parts = text.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i]);
    if (!m) continue;
    let path = m[3];
    if (path === "") {
      path = parts[i + 2] ?? ""; // a rename: "a\td\t" then old, new
      i += 2;
    }
    out.set(path, [m[1] === "-" ? 0 : Number(m[1]), m[2] === "-" ? 0 : Number(m[2])]);
  }
  return out;
}

/** `git diff -z --name-status -M` → [{path, status}] */
function parseNameStatusZ(text) {
  const out = [];
  const parts = text.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (!code) continue;
    const c = code[0];
    if (c === "R" || c === "C") {
      out.push({ path: parts[i + 2], status: c === "R" ? "renamed" : "added" });
      i += 2;
    } else {
      out.push({ path: parts[i + 1], status: c === "A" ? "added" : c === "D" ? "deleted" : "modified" });
      i += 1;
    }
  }
  return out;
}

/**
 * The worktree's changes against its merge base with origin/<base>, committed or not (untracked files too, through a
 * throwaway index, so the worktree's own index is never touched).
 */
async function diffAgainstBase(cwd, base) {
  const top = (await git(cwd, "rev-parse", "--show-toplevel")).trim();
  const baseName = base || (await defaultBranch(top)) || "main";
  const baseRef = await refFor(top, baseName);
  let mergeBase;
  try {
    mergeBase = (await git(top, "merge-base", baseRef, "HEAD")).trim();
  } catch {
    mergeBase = (await git(top, "rev-parse", "HEAD")).trim(); // no common history: only what's uncommitted
  }
  const dir = mkdtempSync(join(tmpdir(), "prtl-idx-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
  const g = (...a) => stdout("git", ["-C", top, ...a], { env, maxBuffer: 64 * 1024 * 1024 });
  try {
    await g("read-tree", "HEAD");
    await g("add", "-A");
    const [numstat, names, patch] = await Promise.all([g("diff", "--cached", "-M", "-z", "--numstat", mergeBase), g("diff", "--cached", "-M", "-z", "--name-status", mergeBase), g("diff", "--cached", "-M", "--patch", mergeBase)]);
    const counts = parseNumstatZ(numstat);
    const files = parseNameStatusZ(names).map((f) => ({ path: f.path, additions: counts.get(f.path)?.[0] ?? 0, deletions: counts.get(f.path)?.[1] ?? 0, status: f.status }));
    const additions = files.reduce((n, f) => n + f.additions, 0);
    const deletions = files.reduce((n, f) => n + f.deletions, 0);
    return {
      diffstat: { base: baseName, files, additions, deletions, at: new Date().toISOString() },
      patch: patch.slice(0, PATCH_MAX),
      truncated: patch.length > PATCH_MAX,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One check from `gh`'s statusCheckRollup (a CheckRun or a StatusContext) in Prtl's words. */
function checkItem(c) {
  const name = String(c.name ?? c.context ?? "check");
  const url = c.detailsUrl ?? c.targetUrl ?? null;
  let state;
  if (c.__typename === "StatusContext" || (c.context && !c.conclusion && !c.status)) {
    const s = String(c.state ?? "").toUpperCase();
    state = s === "SUCCESS" ? "passing" : s === "FAILURE" || s === "ERROR" ? "failing" : "pending";
  } else if (String(c.status ?? "").toUpperCase() !== "COMPLETED") state = "pending";
  else {
    const k = String(c.conclusion ?? "").toUpperCase();
    state = k === "SUCCESS" ? "passing" : k === "SKIPPED" || k === "NEUTRAL" ? "skipped" : "failing";
  }
  return { name, state, url: url || null };
}

/** `gh pr view --json …` as a PullRequest (merge_requested is the server's to set). */
export function toPullRequest(v) {
  const items = (Array.isArray(v.statusCheckRollup) ? v.statusCheckRollup : []).map(checkItem);
  const count = (s) => items.filter((i) => i.state === s).length;
  const passed = count("passing");
  const failed = count("failing");
  const pending = count("pending");
  const counted = passed + failed + pending;
  return {
    number: v.number,
    title: String(v.title ?? ""),
    url: String(v.url ?? ""),
    state: String(v.state).toUpperCase() === "MERGED" ? "merged" : String(v.state).toUpperCase() === "CLOSED" ? "closed" : "open",
    draft: !!v.isDraft,
    base: String(v.baseRefName ?? ""),
    head: String(v.headRefName ?? ""),
    head_sha: v.headRefOid ? String(v.headRefOid) : null,
    checks: { state: !counted ? "none" : failed ? "failing" : pending ? "pending" : "passing", passed, failed, pending, items },
    mergeable: v.mergeable === "MERGEABLE" ? "mergeable" : v.mergeable === "CONFLICTING" ? "conflicting" : "unknown",
    merge_requested: false,
    additions: Number(v.additions ?? 0),
    deletions: Number(v.deletions ?? 0),
    changed_files: Number(v.changedFiles ?? 0),
    checked_at: new Date().toISOString(),
  };
}

/** The pull request for a branch (or PR number) in this folder; null with no gh, no PR or no network. */
async function pullRequestOf(cwd, branchOrNumber) {
  try {
    const args = ["pr", "view", ...(branchOrNumber ? [String(branchOrNumber)] : []), "--json", PR_FIELDS];
    const v = JSON.parse(await stdout("gh", args, { cwd }));
    return v?.number ? toPullRequest(v) : null;
  } catch {
    return null;
  }
}

// ───────────────────────────── delivered steer messages ─────────────────────────────
// inbox.mjs (a hook in the session) leaves inbox/delivered/<session_id>-<event_seq>.json when it hands the owner's
// words to Claude. This reports each one (a run's event, or the terminal session's chat) and deletes the marker once
// the post succeeded.

const DELIVERED = join(INBOX, "delivered");
const reportingMarkers = new Set();

async function reportDelivered(cfg) {
  let names;
  try {
    names = readdirSync(DELIVERED).filter((n) => n.endsWith(".json"));
  } catch {
    return;
  }
  for (const n of names) {
    if (reportingMarkers.has(n)) continue;
    reportingMarkers.add(n);
    try {
      const file = join(DELIVERED, n);
      const m = readJson(file, null);
      if (!m?.session_id || m.event_seq === undefined) {
        // Half-written right now, or not ours: it goes only once it has sat unreadable for a minute.
        if (Date.now() - statSync(file).mtimeMs > 60_000) rmSync(file, { force: true });
        continue;
      }
      const key = `${m.session_id}-${m.event_seq}`;
      const known = state.injects[key];
      const runId = known?.run_id ?? readJson(RUNS_MAP, {})._sessions?.[m.session_id]?.run_id ?? Object.entries(state.runs).find(([, r]) => r.session_id === m.session_id)?.[0] ?? null;
      const body = { kind: "delivered", data: { event_seq: m.event_seq } };
      if (runId) await http(cfg, "POST", `/v1/runs/${runId}/events`, body);
      else await http(cfg, "POST", `/v1/macs/sessions/${encodeURIComponent(m.session_id)}/events`, { ...body, cwd: known?.cwd ?? "" });
      rmSync(file, { force: true });
      delete state.injects[key];
      saveState();
    } catch (e) {
      log("delivered report failed", n, e.message); // the marker stays: the next scan tries again
    } finally {
      reportingMarkers.delete(n);
    }
  }
}

let markerWatcher = null;
function watchDelivered(cfg) {
  try {
    mkdirSync(DELIVERED, { recursive: true, mode: 0o700 });
    markerWatcher?.close();
    markerWatcher = fsWatch(DELIVERED, () => reportDelivered(cfg).catch((e) => log("delivered", e.message)));
    markerWatcher.on("error", () => {});
  } catch (e) {
    log("delivered watch failed", e.message); // the 15 s scan still covers it
  }
}

// ───────────────────────────── what hasn't reached Prtl yet (outbox.mjs) ─────────────────────────────

const BOX = outbox(CONFIG_DIR, { log });
let sendingLater = null;
let sendAgainAt = 0;
let sendWait = 2000;
/** Sends what the hooks couldn't, oldest first in each chat. `now`: Prtl just answered, so don't wait any longer. */
function sendWaiting(cfg, { now = false } = {}) {
  if (now) [sendAgainAt, sendWait] = [0, 2000];
  if (sendingLater || Date.now() < sendAgainAt) return sendingLater ?? Promise.resolve();
  const chats = BOX.chats();
  if (!chats.length) return Promise.resolve();
  sendingLater = (async () => {
    let asked;
    const shared = () => (asked ??= http(cfg, "GET", "/v1/me", undefined, { timeoutMs: 5000 }).then((m) => m.share_sessions !== false, (e) => (log("sharing unknown", e.message), null)));
    let failed = false;
    for (const chat of chats) if ((await BOX.deliver(chat, cfg, { budgetMs: 20_000, sendMs: 10_000, shared })) === "later") failed = true;
    if (failed) [sendAgainAt, sendWait] = [Date.now() + sendWait, Math.min(sendWait * 2, 60_000)];
    else sendWait = 2000;
  })()
    .catch((e) => log("outbox", e.message))
    .finally(() => (sendingLater = null));
  return sendingLater;
}
/** Something the agent saw happen to a request. */
function tellRun(cfg, runId, body) {
  try {
    BOX.save(runChat(runId), cfg, `/v1/runs/${runId}/events`, body);
  } catch (e) {
    log("run event error", body.kind, e.message);
  }
  return sendWaiting(cfg);
}

const handling = new Set();
async function handle(cfg, cmd) {
  if (!cmd?.id || handling.has(cmd.id)) return;
  if (state.done.includes(cmd.id)) {
    // Done before, but the ack didn't arrive: ack again (the server ignores duplicates).
    await http(cfg, "POST", `/v1/agent/cmds/${cmd.id}/ack`, { ok: true }).catch(() => {});
    return;
  }
  handling.add(cmd.id);
  log("cmd", cmd.type, cmd.run_id, cmd.id);
  let result;
  try {
    result = HANDLERS[cmd.type] ? await HANDLERS[cmd.type](cfg, cmd) : { ok: false, error: `This Mac's Prtl agent doesn't know "${cmd.type}": update the plugin` };
  } catch (e) {
    result = { ok: false, error: String(e.message ?? e).slice(0, 500) };
  }
  state.done.push(cmd.id);
  saveState();
  for (let i = 0; i < 5; i++) {
    try {
      await http(cfg, "POST", `/v1/agent/cmds/${cmd.id}/ack`, result);
      break;
    } catch (e) {
      log("ack failed", cmd.id, e.message);
      await sleep(2000 * (i + 1));
    }
  }
  handling.delete(cmd.id);
}

// ───────────────────────────── watcher ─────────────────────────────

/** Notices sessions that ended without saying so (crash, killed, Mac restarted). */
async function watch(cfg) {
  await reportDelivered(cfg).catch((e) => log("delivered", e.message));
  // A folder was just trusted (or is gone): say so now, the phone may be waiting to start a chat there.
  await watchFolders(cfg).catch((e) => log("folders", e.message));
  const mine = Object.entries(state.runs).filter(([, r]) => r.status === "working" && r.bg_id);
  if (!mine.length) return;
  let list;
  try {
    list = JSON.parse(await run(claudeBin(), ["agents", "--json", "--all"], { timeout: 20_000 }));
  } catch (e) {
    return log("watch error", e.message);
  }
  for (const [runId, r] of mine) {
    // While Claude Code was listing, a command may have replaced this session (a coordinator starting over).
    if (state.runs[runId] !== r || r.status !== "working") continue;
    const s = list.find((a) => a.id === r.bg_id || a.sessionId === r.session_id || (r.bg_id && a.sessionId?.startsWith(r.bg_id)));
    if (s?.sessionId && !r.session_id) {
      r.session_id = s.sessionId;
      // A chat with no project may move to another folder: its hooks then know it by its session.
      if (r.loose) mapSession(s.sessionId, { run_id: runId, project: null, project_name: cfg.machine ?? null, at: new Date().toISOString() });
      saveState();
    }
    // Give a session a minute to show up after it starts.
    if (!s && Date.now() - (r.started_at ?? 0) > 60_000) {
      r.status = "gone";
      saveState();
      tellRun(cfg, runId, { kind: "gone", text: "The Claude Code session isn't running on the Mac any more" });
    } else if (s && /^(exited|failed|error|killed|crashed)$/i.test(String(s.state ?? ""))) {
      r.status = "gone";
      saveState();
      tellRun(cfg, runId, { kind: "gone", text: `The Claude Code session ${s.state}` });
    }
  }
}

// The sessions running here, all of them, whenever that changes: Prtl shows exactly this list. A closed window, a crash
// or a restart never runs the SessionEnd hook, and an interrupted turn runs no hook at all, so hooks alone can't say it.
// Each list has a number (rev, counted from this agent's start) and this Mac's clock, so Prtl can tell an old list from
// a new one and a list from the hook events around it.

const SESSIONS_LOOK_MS = 5000;
const SESSIONS_AGAIN_MS = 5 * 60_000;
const BOOT = `${Date.now().toString(36)}-${process.pid}`;
let rev = 0;
let sessionsSent = { key: null, at: 0 };
let resync = true; // the first list after connecting: what's missing may have ended long ago
let forced = false;
let sessionsError = null;
let looking = null;
let lookAgain = false;

/** May this Mac's terminal sessions show in Prtl? Asked once a minute; throws when Prtl can't be reached. */
let shares = { at: 0, on: true };
async function sharesSessions(cfg) {
  if (Date.now() - shares.at > 60_000) shares = { at: Date.now(), on: (await http(cfg, "GET", "/v1/me", undefined, { timeoutMs: 5000 })).share_sessions !== false };
  return shares.on;
}

/** One look at a time; a look asked for during another runs after it. `force` sends the list even if it's the same. */
async function reportSessions(cfg, { force = false } = {}) {
  forced ||= force;
  if (looking) {
    lookAgain = true;
    return looking;
  }
  looking = (async () => {
    do {
      lookAgain = false;
      await sendSessions(cfg);
    } while (lookAgain);
  })().finally(() => (looking = null));
  return looking;
}

async function sendSessions(cfg) {
  let key = null;
  try {
    const at = Date.now(); // before the look: anything that happens during it is newer than the list
    const bgRuns = Object.fromEntries(Object.entries(state.runs).flatMap(([id, r]) => [...(r.bg_ids ?? []), r.bg_id].filter(Boolean).map((bg) => [bg, id])));
    const all = liveSessions(JSON.parse(await stdout(claudeBin(), ["agents", "--json", "--all"], { timeout: 20_000 })), { runs: readJson(RUNS_MAP, {}), cleared: readJson(CLEARED, {}), bgRuns });
    if (!all) return;
    // Which repository each is in, so a worktree's chat is filed with its project. Not for folders macOS guards: the
    // look would block on a privacy prompt. Their own hooks say it (prtl.mjs).
    const list = ((await sharesSessions(cfg)) ? all : all.filter((s) => s.run_id)).map((s) => (guarded(s.cwd) ? s : { ...s, ...repoOf(s.cwd) }));
    key = JSON.stringify(list);
    if (!forced && key === sessionsSent.key && Date.now() - sessionsSent.at < SESSIONS_AGAIN_MS) return;
    // `sessions` is what a server from before the full list reads.
    const r = await http(cfg, "POST", "/v1/agent/sessions", { sessions: list.map((s) => s.session_id), list, boot: BOOT, rev: ++rev, at, resync });
    // "again": something newer than this list happened, so Prtl wants the next one even if it's the same.
    sessionsSent = { key: r?.again ? null : key, at: Date.now() };
    forced = false;
    resync = false;
    sessionsError = null;
    if (r?.again) setTimeout(() => reportSessions(cfg), 1000).unref();
    if (r?.ended) log(`sessions · ${list.length} running · ${r.ended} ended`);
  } catch (e) {
    // No list, or nobody to tell: say nothing, rather than end chats that are fine. The next look tries again.
    if (e.status === 404) {
      sessionsSent = { key, at: Date.now() }; // a server from before lists: not every few seconds
      forced = false;
    }
    if (e.message !== sessionsError) log("sessions", e.message);
    sessionsError = e.message;
  }
}

// What else Prtl shows of this Mac, kept as fresh: the folders Claude Code may work in, and whether a project's is there.

let foldersSent = null;
const foldersKey = () => JSON.stringify([trustedFolders(), looseChats()]);
const missing = new Set();

async function watchFolders(cfg) {
  if (foldersSent !== null && foldersKey() !== foldersSent) await hello(cfg);
  for (const p of knownProjects) {
    if (existsSync(p.path) !== missing.has(p.slug)) continue;
    if (missing.has(p.slug)) missing.delete(p.slug);
    else missing.add(p.slug);
    reportRepo(cfg, p);
  }
}

// ───────────────────────────── the loop ─────────────────────────────

// ───────────────────────────── repo numbers ─────────────────────────────
// Every project page starts with numbers that need no keys: what git and the GitHub CLI on this Mac say about the
// project's folder. Reported after connecting, every 15 minutes, and when the page asks for a refresh.

/** stdout only (git's warnings stay out of the numbers); rejects with a short reason. */
function stdout(cmd, args, opts = {}) {
  return new Promise((res, rej) => {
    execFile(cmd, args, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, out, errOut) => {
      if (!err) return res(String(out ?? ""));
      const text = `${errOut ?? ""}`.trim() || err.message;
      rej(Object.assign(new Error(text.split("\n")[0].slice(0, 200)), { killed: err.killed, code: err.code, text }));
    });
  });
}

function repoError(e, machine) {
  if (e.killed) return `macOS is asking whether Prtl's agent may read this folder: allow it on ${machine}`;
  if (/Operation not permitted/i.test(e.text ?? e.message))
    return `Prtl's agent can't read this folder: on ${machine}, allow node in System Settings → Privacy & Security → Files and Folders`;
  if (/cannot change to .*No such file/i.test(e.text ?? e.message)) return `This folder isn't on ${machine} any more: pick its new place in the project's settings`;
  if (/not a git repository/i.test(e.text ?? e.message)) return "This folder isn't a git repository";
  return e.message;
}

const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function githubRepo(url) {
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url ?? "");
  return m ? `${m[1]}/${m[2]}` : null;
}

export async function repoValues(path, machine) {
  const git = (...a) => stdout("git", ["-C", path, ...a]);
  const values = {};
  // One cheap call first: it's also where macOS's privacy prompt would hold things up.
  try {
    await git("rev-parse", "--git-dir");
  } catch (e) {
    const error = repoError(e, machine);
    return { commits: { error }, recent_commits: { error }, prs: { error } };
  }
  const remote = await git("remote", "get-url", "origin").then((s) => s.trim(), () => "");
  const gh = githubRepo(remote);

  try {
    const since = new Date();
    since.setHours(0, 0, 0, 0);
    since.setDate(since.getDate() - 13);
    const out = await git("log", "--branches", "--remotes", "--no-merges", `--since=${since.toISOString()}`, "--format=%ct");
    const counts = new Map();
    for (let i = 0; i < 14; i++) {
      const d = new Date(since);
      d.setDate(since.getDate() + i);
      counts.set(dayKey(d), 0);
    }
    for (const line of out.split("\n")) {
      const t = Number(line);
      if (!t) continue;
      const k = dayKey(new Date(t * 1000));
      if (counts.has(k)) counts.set(k, counts.get(k) + 1);
    }
    const series = [...counts.entries()];
    const week = series.slice(7).reduce((n, [, c]) => n + c, 0);
    const before = series.slice(0, 7).reduce((n, [, c]) => n + c, 0);
    values.commits = {
      value: {
        type: "metric",
        value: week,
        caption: "Last 7 days, all branches",
        ...(before ? { delta: (week - before) / before, delta_unit: "fraction", delta_label: "vs the week before" } : {}),
        series,
      },
    };
  } catch (e) {
    values.commits = { error: repoError(e, machine) };
  }

  try {
    const out = await git("log", "--branches", "--remotes", "--no-merges", "-6", "--format=%H%x1f%ct%x1f%an%x1f%s");
    const items = out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, ct, author, subject] = line.split("\x1f");
        return {
          title: (subject ?? "").slice(0, 160),
          detail: `${author} · ${sha.slice(0, 7)}`,
          at: new Date(Number(ct) * 1000).toISOString(),
          ...(gh ? { url: `https://github.com/${gh}/commit/${sha}` } : {}),
        };
      });
    values.recent_commits = { value: { type: "list", items } };
  } catch (e) {
    values.recent_commits = { error: repoError(e, machine) };
  }

  if (!gh) values.prs = { remove: true }; // not on GitHub: the card would only ever say so
  else
    try {
      const prs = JSON.parse(
        await stdout("gh", ["pr", "list", "--repo", gh, "--state", "open", "--limit", "100", "--json", "number,title,author,url,updatedAt,isDraft,reviewDecision"]),
      );
      prs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      values.prs = {
        value: {
          type: "list",
          total: prs.length,
          items: prs.slice(0, 8).map((p) => ({
            title: `#${p.number} ${p.title}`.slice(0, 160),
            detail: [p.author?.login, p.isDraft ? "draft" : p.reviewDecision === "APPROVED" ? "approved" : p.reviewDecision === "CHANGES_REQUESTED" ? "changes requested" : null]
              .filter(Boolean)
              .join(" · "),
            status: p.isDraft ? "info" : p.reviewDecision === "APPROVED" ? "ok" : p.reviewDecision === "CHANGES_REQUESTED" ? "warn" : "info",
            at: p.updatedAt,
            url: p.url,
          })),
        },
      };
    } catch (e) {
      values.prs = {
        error:
          e.code === "ENOENT" ? `Install the GitHub CLI on ${machine} to see pull requests: brew install gh`
          : /auth login|not logged/i.test(e.text ?? e.message) ? `Sign in to the GitHub CLI on ${machine}: gh auth login`
          : repoError(e, machine),
      };
    }
  return values;
}


// ───────────────────────────── repo refs: branches, PRs, commands ─────────────────────────────
// What New chat offers for a project: the branches to start from, open PRs to continue, and the slash commands and
// skills Claude would find there. Reported with the repo numbers.

/** The first line of a markdown file's frontmatter `key: value`, or the first prose line. */
function frontmatter(text) {
  const out = {};
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (m) for (const line of m[1].split("\n")) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line.trim());
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  const body = m ? text.slice(m[0].length) : text;
  out.firstLine = (body.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "").slice(0, 200);
  return out;
}

function walkMarkdown(dir, rel = "", out = [], depth = 0) {
  let names;
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of names) {
    if (d.name.startsWith(".")) continue;
    if (d.isDirectory() && depth < 3) walkMarkdown(join(dir, d.name), rel ? `${rel}:${d.name}` : d.name, out, depth + 1);
    else if (d.isFile() && d.name.endsWith(".md")) out.push({ name: rel ? `${rel}:${d.name.slice(0, -3)}` : d.name.slice(0, -3), file: join(dir, d.name) });
  }
  return out;
}

/** Slash commands and skills under one `.claude`-style root: every .md under commands, and SKILL.md in each skills folder. */
function commandsIn(root, scope, prefix = "") {
  const out = [];
  for (const c of walkMarkdown(join(root, "commands"))) {
    const fm = frontmatter(safeRead(c.file));
    out.push({ name: `${prefix}${c.name}`, description: (fm.description ?? fm.firstLine ?? "").slice(0, 200), kind: "command", scope });
  }
  let skills = [];
  try {
    skills = readdirSync(join(root, "skills"), { withFileTypes: true }).filter((d) => d.isDirectory() || d.isSymbolicLink());
  } catch {}
  for (const d of skills) {
    const file = join(root, "skills", d.name, "SKILL.md");
    if (!existsSync(file)) continue;
    const fm = frontmatter(safeRead(file));
    out.push({ name: `${prefix}${fm.name || d.name}`, description: (fm.description ?? fm.firstLine ?? "").slice(0, 200), kind: "skill", scope });
  }
  return out;
}
const safeRead = (f) => {
  try {
    return readFileSync(f, "utf8").slice(0, 8000);
  } catch {
    return "";
  }
};

/** Project, user and installed-plugin commands and skills (project first, a name once). */
export function slashCommands(projectPath, home = homedir()) {
  const all = [...commandsIn(join(projectPath, ".claude"), "project"), ...commandsIn(join(home, ".claude"), "user")];
  const installed = readJson(join(home, ".claude", "plugins", "installed_plugins.json"), {}).plugins ?? {};
  for (const [key, versions] of Object.entries(installed)) {
    const plugin = key.split("@")[0];
    const path = Array.isArray(versions) ? versions[versions.length - 1]?.installPath : null;
    if (path) all.push(...commandsIn(path, "plugin", `${plugin}:`));
  }
  const seen = new Set();
  return all.filter((c) => (seen.has(c.name) ? false : (seen.add(c.name), true))).slice(0, 300);
}

/** {default_branch, branches, prs, commands} for the project's folder; a part that can't be read is empty. */
export async function repoRefs(path) {
  const refs = { default_branch: null, branches: [], prs: [], commands: [] };
  try {
    refs.default_branch = await defaultBranch(path);
    const out = await git(path, "for-each-ref", "--sort=-committerdate", "--count=80", "--format=%(refname)%09%(committerdate:iso-strict)", "refs/heads", "refs/remotes/origin");
    const seen = new Set();
    for (const line of out.split("\n").filter(Boolean)) {
      const [ref, at] = line.split("\t");
      const name = ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\/origin\//, "");
      if (name === "HEAD" || seen.has(name)) continue;
      seen.add(name);
      refs.branches.push({ name, updated_at: at ? new Date(at).toISOString() : null });
      if (refs.branches.length >= 30) break;
    }
  } catch (e) {
    log("refs branches", e.message);
  }
  try {
    const prs = JSON.parse(await stdout("gh", ["pr", "list", "--state", "open", "--limit", "30", "--json", "number,title,headRefName,url,updatedAt,reviewDecision,statusCheckRollup"], { cwd: path }));
    prs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    refs.prs = prs.map((p) => ({
      number: p.number,
      title: String(p.title ?? "").slice(0, 200),
      head: p.headRefName,
      url: p.url,
      checks: toPullRequest({ ...p, state: "OPEN" }).checks.state,
      review: p.reviewDecision === "APPROVED" ? "approved" : p.reviewDecision === "CHANGES_REQUESTED" ? "changes_requested" : p.reviewDecision === "REVIEW_REQUIRED" ? "review_required" : null,
      updated_at: p.updatedAt ?? null,
    }));
  } catch {} // no gh, no GitHub remote or not signed in: the page just offers no PRs
  try {
    refs.commands = slashCommands(path);
  } catch (e) {
    log("refs commands", e.message);
  }
  return refs;
}

/** The project's icon pictures when they changed since Prtl last got them (a server from before icons sends no icon_sig). */
async function newIcons(project) {
  if (!("icon_sig" in project)) return null;
  try {
    const { projectIcons } = await import("./project-icons.mjs");
    return await projectIcons(project.path, project.icon_sig ?? undefined);
  } catch (e) {
    log("icons", project.slug, e.message);
    return null;
  }
}
/** The folder's git remote without any sign-in in it, so Prtl can tell the same project on another Mac; null when it has none. */
async function remoteOf(path) {
  const url = await git(path, "remote", "get-url", "origin").then((s) => s.trim(), () => "");
  return url.replace(/^([a-z+]+:\/\/)[^@/]*@/i, "$1") || null;
}

const reporting = new Set();
async function reportRepo(cfg, project) {
  if (!project?.slug || !project.path || reporting.has(project.slug)) return;
  reporting.add(project.slug);
  try {
    const [values, refs, repo, icons] = await Promise.all([repoValues(project.path, cfg.machine), repoRefs(project.path), remoteOf(project.path), newIcons(project)]);
    await http(cfg, "POST", `/v1/agent/projects/${encodeURIComponent(project.slug)}/repo`, { values, refs, ...(repo ? { repo } : {}), ...(icons ? { icons } : {}) });
    if (icons) for (const p of [project, ...knownProjects.filter((k) => k.slug === project.slug)]) p.icon_sig = icons.sig;
  } catch (e) {
    log("repo", project.slug, e.message);
  } finally {
    reporting.delete(project.slug);
  }
}

let knownProjects = [];
async function reportRepos(cfg) {
  for (const p of knownProjects) await reportRepo(cfg, p);
}

async function hello(cfg) {
  const folders = foldersKey();
  const res = await http(cfg, "POST", "/v1/agent/hello", { folders: trustedFolders(), version: VERSION, loose: looseChats(), can: ["pr"] });
  foldersSent = folders;
  if (Array.isArray(res.projects)) knownProjects = res.projects.filter((p) => p.path);
  // Requests the server thinks are running here: track them again after a restart.
  for (const o of res.open_runs ?? []) {
    if (!state.runs[o.run_id]) state.runs[o.run_id] = { bg_id: o.bg_id, session_id: o.session_id, cwd: null, status: "working", started_at: 0 };
    if (o.checkpoint !== undefined) state.runs[o.run_id].checkpoint = o.checkpoint === true;
  }
  // Mark runs the server has finished so the watcher leaves them alone.
  const open = new Set((res.open_runs ?? []).map((o) => o.run_id));
  for (const [id, r] of Object.entries(state.runs)) if (r.status === "working" && !open.has(id) && Date.now() - (r.started_at ?? 0) > 120_000) r.status = "idle";
  saveState();
  return res;
}

// ───────────────────────────── this Mac among the others (team.mjs) ─────────────────────────────

const CHECKPOINT_EVERY_MS = Number(process.env.PRTL_CHECKPOINT_MS) || 3 * 60_000;
const CHECKPOINT_FOR_MS = 24 * 3600_000;
const checkpointing = new Set();

/** Saves each chat's place, so another Mac can carry on if this one sleeps. Nothing to do when only this Mac has the project. */
async function saveCheckpoints(cfg) {
  for (const [runId, r] of Object.entries(state.runs)) {
    if (!r.checkpoint || r.resumed || !r.cwd || !r.session_id || checkpointing.has(runId) || Date.now() - (r.started_at ?? 0) > CHECKPOINT_FOR_MS || !existsSync(r.cwd)) continue;
    checkpointing.add(runId);
    try {
      const c = await makeCheckpoint({ runId, cwd: r.cwd, session: r.session_id, base: r.options?.base || (await defaultBranch(r.cwd)) || "main" });
      if (!c) continue;
      const [bundle, transcript] = [await putBlob(cfg, c.bundle), await putBlob(cfg, c.transcript)];
      await http(cfg, "POST", `/v1/runs/${runId}/events`, { kind: "checkpoint", data: { bundle, transcript, base: c.base, head: c.head, wip: c.wip, session_id: c.session_id } });
      checkpointSaved(runId, c.key);
      log("checkpoint", runId, `${Math.round((c.bundle.length + c.transcript.length) / 1024)} KB`);
    } catch (e) {
      if (e.tooLarge) checkpointSaved(runId, e.key);
      log("checkpoint failed", runId, e.message);
    } finally {
      checkpointing.delete(runId);
    }
  }
}

async function putBlob(cfg, bytes) {
  const res = await fetch(`${cfg.url}/v1/blobs`, { method: "POST", headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/gzip" }, body: bytes, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`upload: HTTP ${res.status}`);
  return (await res.json()).ref;
}

let facts = null;
/**
 * From "about to sleep" to "awake". macOS runs everything for a few seconds now and then while a Mac sleeps: that isn't
 * being awake, and saying so would take back the question on your phone. Only a real wake ends it, or 5 minutes of
 * actually running (timers stand still in real sleep), in case macOS never said.
 */
let sleeping = 0;
const SLEEP_TICK_MS = 15_000;
const notAsleep = () => {
  if (!sleeping) return false;
  sleeping = 0;
  return true;
};
async function tellState(cfg, what) {
  if (what === "awake" && sleeping) return;
  if (what === "awake" || !facts) facts = await macFacts().catch(() => ({}));
  await http(cfg, "POST", "/v1/agent/state", { state: what, ...facts }, { timeoutMs: 5000 }).catch((e) => e.status !== 404 && log("state", e.message));
}

const keepAwake = awakeKeeper({ log });
const busy = () => handling.size > 0 || livePreviews() > 0 || checkpointing.size > 0;
const needAwake = () => livePreviews() > 0 || Object.values(state.runs).some((r) => r.status === "working");

/** The files launchd's copy is made of. A new Claude Code session refreshes them when the plugin was updated. */
// prtl.mjs and inbox.mjs: the coordinator's session runs Prtl's MCP server from here.
// Copied in this order: what older copies don't have comes before the files that need it.
const COPIED = ["outbox.mjs", "link.mjs", "status.mjs", "copies.mjs", "pull-request.mjs", "agent.mjs", "prtl.mjs", "inbox.mjs", "legacy-install.mjs", "live.mjs", "sessions.mjs", "team.mjs", "project-icons.mjs"];
const ownFiles = () => COPIED.map((f) => join(dirname(fileURLToPath(import.meta.url)), f));

async function runAgent() {
  const cfg = loadConfig();
  if (!cfg) throw new Error("This Mac isn't paired with Prtl. Run: prtl pair");
  log(`agent starting · ${cfg.machine} · ${cfg.url}`);
  reapPreviews().then((n) => n && log(`ended ${n} left over from a preview`), () => {});
  const started = fingerprint(ownFiles());
  // launchd starts it again at once, with the new files.
  setInterval(() => {
    if (!busy() && fingerprint(ownFiles()) !== started) {
      log("the plugin was updated: restarting");
      process.exit(0);
    }
  }, 60_000);
  const stopWatching = watchSleep({
    log,
    onSleep: () => {
      log("going to sleep");
      sleeping = 1;
      tellState(cfg, "sleeping");
      saveCheckpoints(cfg).catch((e) => log("checkpoint", e.message));
    },
    onWake: () => {
      log("awake");
      notAsleep();
      // The old socket died in its sleep, whatever it says: start a new one now rather than when a ping goes missing.
      link.renew();
      setTimeout(() => tellState(cfg, "awake"), 2000);
    },
  });
  process.once("SIGTERM", () => {
    stopWatching();
    keepAwake(false);
    endPreviews().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  });
  setInterval(() => keepAwake(needAwake()), 15_000);
  setInterval(() => saveCheckpoints(cfg).catch((e) => log("checkpoint", e.message)), CHECKPOINT_EVERY_MS);
  setInterval(() => tellState(cfg, "awake"), 5 * 60_000);
  setInterval(() => {
    if (sleeping && ++sleeping * SLEEP_TICK_MS > 5 * 60_000 && notAsleep()) {
      log("still running 5 minutes after going to sleep: awake");
      tellState(cfg, "awake");
    }
  }, SLEEP_TICK_MS);
  setInterval(() => watch(cfg).catch((e) => log("watch", e.message)), 15_000);
  watchDelivered(cfg);
  // Only while connected and awake: a list that can't be sent is old by the time it can.
  let connected = false;
  const look = (opts) => connected && !sleeping && reportSessions(cfg, opts);
  watchSessions(() => look(), { log });
  setInterval(() => look(), SESSIONS_LOOK_MS);
  setInterval(() => hello(cfg).catch((e) => log("hello", e.message)), 10 * 60_000);
  setInterval(() => reportRepos(cfg), 15 * 60_000);
  // The mark the line under the prompt goes by (status.mjs): old within half a minute, so it's never taken for granted.
  let since = Date.now();
  const mark = (extra) => noteLink(CONFIG_DIR, { pid: process.pid, connected, since, ...extra });
  setInterval(() => mark(), LINK_MARK_MS);
  setInterval(() => !sleeping && sendWaiting(cfg), 2000);
  setInterval(() => BOX.tidy(), 10 * 60_000);
  BOX.tidy();
  mark();
  const link = keepLink({
    log,
    // Connecting says "awake": not during a brief wake-up in the middle of sleep.
    asleep: () => !!sleeping,
    ready: async () => {
      // First what happened here while Prtl couldn't be reached: a finished chat is finished before its next message comes.
      await Promise.race([sendWaiting(cfg, { now: true }), sleep(5000)]);
      const res = await hello(cfg);
      log(`hello · ${res.projects?.length ?? 0} projects on this Mac`);
    },
    open: () => new WebSocket(`${cfg.url.replace(/^http/, "ws")}/v1/agent/live`, { headers: { authorization: `Bearer ${cfg.token}` } }),
    onUp: () => {
      log("socket open");
      connected = true;
      since = Date.now();
      mark();
      resync = true;
      look({ force: true });
      tellState(cfg, "awake");
      reportRepos(cfg);
      sendWaiting(cfg, { now: true });
    },
    onDown: (why) => {
      log("socket gone", why);
      connected = false;
      since = Date.now();
      mark();
    },
    onMessage: (data) => {
      let m;
      try {
        m = JSON.parse(String(data));
      } catch {
        return;
      }
      if (m.type === "cmd") handle(cfg, m.cmd);
      else if (m.type === "live" && m.run_id && m.url) {
        openPreview(m, { log, project: state.runs[m.run_id]?.project?.slug ?? "" }).catch((e) => log("live", e.message));
        keepAwake(true);
      } else if (m.type === "wake" && m.mac) wakeMac(m).then((n) => log("wake sent", m.mac, n), (e) => log("wake", e.message));
      else if (m.type === "repo" && m.project) {
        knownProjects = [...knownProjects.filter((p) => p.slug !== m.project.slug), m.project]; // new here, or its folder changed
        reportRepo(cfg, m.project);
      }
    },
    refused: (e) => {
      if (e.status !== 401) return false;
      log(e.code === "token_expired" ? "This Mac's sign-in ended after 90 days unused. Run prtl pair. Stopping." : "Prtl refused this Mac's token: pair it again. Stopping.");
      BOX.clear();
      mark({ refused: true });
      process.exit(1);
    },
    ...LINK_TIMES,
  });
  await link.run();
}

const LINK_MARK_MS = Number(process.env.PRTL_LINK_MARK_MS) || 10_000;
/** Tests only: the connection's times (link.mjs), as JSON. */
const LINK_TIMES = process.env.PRTL_LINK_TIMES ? JSON.parse(process.env.PRTL_LINK_TIMES) : {};

// ───────────────────────────── launchd ─────────────────────────────

function nodePath() {
  return process.execPath;
}

/**
 * Called by the plugin's SessionStart hook: brings launchd's copy up to date when the plugin was updated. The running
 * agent notices and restarts itself when it's idle; one from before it could is restarted here.
 */
export function updateCopy() {
  if (!existsSync(PLIST) || !existsSync(COPY)) return false;
  if (fingerprint(ownFiles()) === fingerprint(COPIED.map((f) => join(CONFIG_DIR, f)))) return false;
  const restartsItself = readFileSync(COPY, "utf8").includes("the plugin was updated: restarting");
  refreshCopy();
  if (!restartsItself)
    try {
      execFileSync("launchctl", ["kickstart", "-k", `gui/${process.getuid()}/${LABEL}`], { stdio: "ignore", timeout: 5000 });
    } catch {}
  return true;
}

/** launchd can't read ~/Desktop without a privacy prompt, so it runs a copy kept in ~/.config/prtl. */
function refreshCopy() {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    for (const f of ownFiles()) if (resolve(f) !== resolve(CONFIG_DIR, basename(f))) copyFileSync(f, join(CONFIG_DIR, basename(f)));
    copyDriver(join(CONFIG_DIR, "ios-driver"));
  } catch (e) {
    log("copy failed", e.message);
  }
}

async function agentOn() {
  refreshCopy();
  const claude = (() => {
    try {
      return execFileSync("/bin/sh", ["-lc", "command -v claude"], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  })();
  const path = [...new Set([dirname(nodePath()), claude ? dirname(claude) : null, ...(process.env.PATH ?? "").split(":"), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"].filter(Boolean))].join(":");
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${esc(nodePath())}</string><string>${esc(COPY)}</string><string>run</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${esc(path)}</string><key>HOME</key><string>${esc(homedir())}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${esc(join(CONFIG_DIR, "agent.out.log"))}</string>
  <key>StandardErrorPath</key><string>${esc(join(CONFIG_DIR, "agent.out.log"))}</string>
</dict></plist>
`;
  mkdirSync(dirname(PLIST), { recursive: true });
  writeFileSync(PLIST, plist);
  const uid = process.getuid();
  try {
    execFileSync("launchctl", ["bootout", `gui/${uid}/${LABEL}`], { stdio: "ignore" });
  } catch {}
  // bootout returns before the old one is gone; bootstrap fails ("5: Input/output error") until it is.
  for (let i = 0; ; i++) {
    try {
      execFileSync("launchctl", ["bootstrap", `gui/${uid}`, PLIST], { stdio: "pipe" });
      break;
    } catch (e) {
      if (i >= 10) throw new Error(`launchctl couldn't load ${PLIST}: ${String(e.stderr ?? e.message).trim()}`);
      await sleep(400);
    }
  }
  console.log(`The Prtl agent is running and starts at login (launchd: ${LABEL}). Log: ${LOG}`);
  console.log("The first request in a folder under ~/Desktop, ~/Documents or ~/Downloads makes macOS ask whether node may access it: allow it once.");
}

function agentOff() {
  try {
    execFileSync("launchctl", ["bootout", `gui/${process.getuid()}/${LABEL}`], { stdio: "ignore" });
  } catch {}
  rmSync(PLIST, { force: true });
  console.log("The Prtl agent is off: requests from Prtl wait until it's back on (prtl agent on).");
}

function agentRunning() {
  try {
    const out = execFileSync("launchctl", ["print", `gui/${process.getuid()}/${LABEL}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return /state = running/.test(out);
  } catch {
    return false;
  }
}

// ───────────────────────────── CLI ─────────────────────────────

export async function cli(cmd, args) {
  if (cmd === "agent") {
    const sub = args[0] ?? "status";
    if (sub === "run") return runAgent();
    if (sub === "on") return agentOn();
    if (sub === "off") return agentOff();
    if (sub === "refresh-copy") return refreshCopy();
    const cfg = loadConfig();
    const projects = cfg ? await http(cfg, "GET", "/v1/agent/projects").catch((e) => ({ error: e.message })) : null;
    console.log(JSON.stringify({ running: agentRunning(), launchd: existsSync(PLIST), log: LOG, projects: projects?.projects ?? projects }, null, 2));
    return;
  }
  if (cmd === "project") {
    const cfg = loadConfig();
    if (!cfg) throw new Error("This Mac isn't paired. Run: prtl pair");
    const sub = args[0] ?? "list";
    if (sub === "list") {
      const { projects } = await http(cfg, "GET", "/v1/agent/projects");
      if (!projects.length) console.log("No projects on this Mac yet. Make one with: prtl project add [folder] [--name Name]");
      for (const p of projects) console.log(`${p.name}  ${p.path}  ${p.url}`);
      return;
    }
    if (sub === "add") {
      const opt = (k) => {
        const i = args.indexOf(k);
        return i >= 0 ? args[i + 1] : undefined;
      };
      const folder = resolve(args.slice(1).find((a, i, all) => !a.startsWith("--") && !["--name", "--slug"].includes(all[i - 1])) ?? process.cwd());
      let top = folder;
      let repo = null;
      try {
        top = execFileSync("git", ["-C", folder, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
        top = repoOf(top)?.root ?? top; // run inside a worktree: the project is the repository
        repo = await remoteOf(top);
      } catch {
        console.error(`Note: ${folder} isn't a git repository. Requests need git (each runs in its own worktree); page changes still work.`);
      }
      const res = await http(cfg, "POST", "/v1/agent/projects", { path: top, name: opt("--name") ?? basename(top), slug: opt("--slug"), ...(repo && !opt("--name") ? { repo } : {}) });
      const others = (res.project.macs ?? []).map((m) => m.machine).filter((m) => m !== cfg.machine);
      console.log(`${res.project.name} is a Prtl project on ${cfg.machine}${others.length ? ` (also on ${others.join(", ")})` : ""}: ${cfg.url}/projects/${res.project.slug}`);
      if (!agentRunning()) console.log("Requests need the Prtl agent running on this Mac: prtl agent on");
      return;
    }
  }
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 19).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
}

// Run directly (the launchd copy): node agent.mjs run
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  cli(process.argv[2] === "project" ? "project" : "agent", process.argv[2] === "project" ? process.argv.slice(3) : process.argv.slice(2)).catch((e) => {
    console.error(e.message ?? String(e));
    process.exit(1);
  });
}

// For plugin/test: the command handlers and what they share. Importing this file runs nothing.
export { COPIED, HANDLERS, saveCheckpoints, state as agentState, reportDelivered, reportSessions, watch, watchFolders, hello, optionFlags, parseNumstatZ, parseNameStatusZ, diffAgainstBase, looseChats, LOOSE_ROOT, remoteOf };
