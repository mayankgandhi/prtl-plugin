#!/usr/bin/env node
// Prtl for Claude Code: the CLI, the hook handlers and the MCP proxy, in one file with no dependencies (a copy runs
// alone from ~/.config/prtl, so it must stay self-contained).
//
//   prtl pair [url] [name]              pair this Mac: scan the QR code (or type the word code) in Prtl, approve on the phone
//   prtl pair --start | --wait          the same in two steps, for Claude Code (no terminal, output shown at the end)
//   prtl pair [url] <code> [name]       pair with a 6-digit code from Prtl's Pair a Mac (older servers)
//   prtl status [--json]                what waits on you, this Mac and its server (exit 1 when unpaired or unreachable)
//   prtl ask <ask.json|-> [--no-wait] [--race]   send a page, uploading local files, and wait (prints JSON)
//   prtl upload <file…> [--json]        upload images, recordings or fonts, print their refs
//   prtl look [set <theme.json>] [--project P] [--css|--json]   the project's Look
//   prtl unpair                         forget this Mac's token
//   prtl hook <Event>                   (used by hooks/hooks.json)
//   prtl mcp                            (used by .mcp.json) stdio MCP that forwards to your Prtl server
//   prtl agent [on|off|status|run]      the Prtl agent: runs requests from Prtl's project pages (lib/agent.mjs)
//   prtl project [add [folder]|list]    make this folder a Prtl project (a page for the app, requests run here)

import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, rmSync, statSync, copyFileSync, realpathSync, renameSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { OLDEST_NODE, PLIST, job, whyNot } from "./launchd.mjs";
import { ANSWERS, outbox, runChat, sessionChat } from "./outbox.mjs";
import { ownFile } from "./own.mjs";
import { MAX_MESSAGE_CHARS, lastSaid, newWords, patchTable, safeId } from "./said.mjs";
import { repoOf } from "./sessions.mjs";
import { forgetStatus, noteAsk, notePickedUp, noteSent, noteSession, sentAsks } from "./status.mjs";

const CONFIG_DIR = process.env.PRTL_CONFIG_DIR ?? join(homedir(), ".config", "prtl");
/**
 * The launchd jobs (the Prtl agent) belong to the default config. A CLI run with its own
 * PRTL_CONFIG_DIR (tests, a second hub) must never read them as its own or stop them.
 */
const OWNS_LAUNCHD = resolve(CONFIG_DIR) === join(homedir(), ".config", "prtl");
const CONFIG = join(CONFIG_DIR, "config.json");
const STATE = join(CONFIG_DIR, "state.json");
const LOG = join(CONFIG_DIR, "hook.log");
const MAX_HOOK_WAIT_S = 570; // Elicitation and Prtl requests; Claude Code gives hooks 600 s by default.
// Questions, permission prompts and "Keep going?" leave the terminal usable, so they stay open for a day
// (hooks.json gives those hooks a 24 h timeout).
const LONG_WAIT_S = 86400 - 60;
const AT_MAC_IDLE_S = 120; // touched more recently than this: you're at the Mac, so the phone isn't buzzed yet
// Kept here, not read from plugin.json: the launchd copy of this file runs alone (plugin/test checks they match).
const PLUGIN_VERSION = "0.9.0";
const CONTRACT = 2;
const CLIENT_HEADER = `plugin/${PLUGIN_VERSION} contract/${CONTRACT}`;

// ───────────────────────────── config & http ─────────────────────────────

/**
 * Where Prtl is. A Mac paired before the move saved a workers.dev address: it reads as the new one, and the sign-in
 * still works there because it's the same hub.
 */
const MOVED = {
  "https://portal.mayankgandhi50.workers.dev": "https://app.getprtl.ai",
  "https://portal-staging.mayankgandhi50.workers.dev": "https://staging.getprtl.ai",
};
const atNewAddress = (url) => MOVED[url.replace(/\/+$/, "").toLowerCase()] ?? url.replace(/\/+$/, "");
/** The server `prtl pair` uses when none is named (tests point it at their own hub). */
const DEFAULT_SERVER = process.env.PRTL_DEFAULT_URL ?? "https://app.getprtl.ai";
const moved = (cfg) => (typeof cfg?.url === "string" ? { ...cfg, url: atNewAddress(cfg.url) } : cfg);

function loadConfig() {
  if (process.env.PRTL_URL && process.env.PRTL_TOKEN) return moved({ url: process.env.PRTL_URL, token: process.env.PRTL_TOKEN, machine: process.env.PRTL_MACHINE });
  try {
    return moved(JSON.parse(readFileSync(CONFIG, "utf8")));
  } catch {
    return null;
  }
}

function saveConfig(c) {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG, JSON.stringify(c, null, 2), { mode: 0o600 });
}

function log(...args) {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    if (existsSync(LOG) && statSync(LOG).size > 1_000_000) rmSync(LOG);
    appendFileSync(LOG, `${new Date().toISOString()} ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`);
  } catch {}
}

class PrtlError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

async function http(cfg, method, path, body, { timeoutMs = 15000, headers = {} } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const raw = body instanceof Uint8Array || Buffer.isBuffer(body);
    const res = await fetch(cfg.url + path, {
      method,
      signal: ctl.signal,
      headers: {
        ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
        "x-prtl-client": CLIENT_HEADER,
        ...(body !== undefined && !raw ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    if (!res.ok) throw new PrtlError(res.status, json?.error?.message ?? `HTTP ${res.status}`, json);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

// ───────────────────────────── state (small caches, one file) ─────────────────────────────
// state.json holds: `me` (this Mac, 10 s), `meta` per server URL (10 min), `projects` per cwd. Writers patch it.

function readState() {
  return readJson(STATE) ?? {};
}
function patchState(patch) {
  try {
    writeJson(STATE, { ...readState(), ...patch });
  } catch {}
}
/** Drops the cached `me` so the next look asks the server (the other caches stay). */
function forgetMe() {
  const { at: _a, me: _m, ...rest } = readState();
  try {
    writeJson(STATE, rest);
  } catch {}
}

// ───────────────────────────── what the server can do ─────────────────────────────
// A server from before the rebuild (release-3) answers GET /v1/meta with 404: it speaks contract 1, so pages it
// gets are simpler (see downgrade). Asked only before an ask and in `prtl status`, never by the board hooks.

const LEGACY_META = Object.freeze({
  contract: 1,
  min_client_contract: 1,
  server_version: null,
  features: [],
  limits: { blob_bytes: 12_000_000, font_bytes: 2_000_000, artifacts: 12, artifacts_decide: 12, questions: 8, options: 20, inline_bytes: 1_500_000 },
  legacy: true,
});
const META_TTL_MS = 10 * 60_000;

async function serverMeta(cfg, { fresh = false } = {}) {
  const cached = readState().meta?.[cfg.url];
  if (!fresh && cached && Date.now() - cached.at < META_TTL_MS) return cached.value;
  let value;
  try {
    value = await http({ url: cfg.url }, "GET", "/v1/meta", undefined, { timeoutMs: 1500 });
    if (!value || typeof value !== "object" || !Array.isArray(value.features)) throw new PrtlError(0, "bad meta");
  } catch (e) {
    if (e instanceof PrtlError && e.status === 404) value = LEGACY_META;
    else return cached?.value ?? LEGACY_META; // offline or odd: the last known answer, else the safe one
  }
  patchState({ meta: { ...(readState().meta ?? {}), [cfg.url]: { at: Date.now(), value } } });
  return value;
}

const has = (meta, feature) => !!meta?.features?.includes(feature);
const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
};

// ───────────────────────────── downgrade: a simpler page for an older server ─────────────────────────────

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const letterOf = (i) => LETTERS[i] ?? String(i + 1);
const optionValue = (o, i) => `${letterOf(i)}, ${o.label}`;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const sentences = (...parts) =>
  parts
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => p.trim().replace(/[.\s]+$/, ""))
    .join(". ");

/** An option card without its picture, why and chips: they move into the description. */
function foldOption(o) {
  const { visual: _v, why, pros, cons, ...rest } = o ?? {};
  const description = sentences(
    rest.description,
    rest.recommended && why ? `Recommended: ${why}` : why,
    Array.isArray(pros) && pros.length ? `Pros: ${pros.join(", ")}` : null,
    Array.isArray(cons) && cons.length ? `Cons: ${cons.join(", ")}` : null,
  );
  const out = { ...rest };
  if (description) out.description = clip(description, 300);
  else delete out.description;
  return out;
}

const svgAsHtml = (svg) => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>html,body{margin:0}svg{display:block;max-width:100%;height:auto}</style></head><body>${typeof svg === "string" ? svg : ""}</body></html>`;

/**
 * Makes an ask the server at hand can draw. Pure. `meta` is serverMeta's answer; with every feature the ask comes back
 * unchanged. Returns the ask to send and one short note per change, in Prtl's words ("form instead of decide").
 */
function downgrade(input, meta) {
  const notes = [];
  if (!input || typeof input !== "object") return { ask: input, notes };
  const ask = structuredClone(input);
  const f = (x) => has(meta, x);
  if (Array.isArray(ask.artifacts)) {
    const arts = [];
    for (const a of ask.artifacts) {
      if (a?.kind === "video" && !f("video")) {
        if (a.poster) {
          arts.push(dropEmpty({ kind: "image", name: a.name, ref: a.poster, caption: a.caption, alt: a.alt }));
          notes.push(`${a.name} sent as its poster`);
        } else notes.push(`${a.name} left out (no poster)`);
      } else if (a?.kind === "canvas" && !f("canvas")) {
        if (a.fallback) {
          arts.push(dropEmpty({ kind: "image", name: a.name, ref: a.fallback, caption: a.caption, alt: a.alt }));
          notes.push(`${a.name} sent as its fallback image`);
        } else notes.push(`${a.name} left out (no fallback image)`);
      } else if (a?.kind === "svg" && !f("svg")) {
        arts.push(dropEmpty({ kind: "html", name: a.name, content: svgAsHtml(a.content), caption: a.caption, alt: a.alt, height: a.height }));
        notes.push(`${a.name} sent as html`);
      } else arts.push(a);
    }
    if (!f("decide"))
      for (let i = 0; i < arts.length; i++) {
        // Contract 1 knows only kind, name, content, ref and caption.
        if (!arts[i] || typeof arts[i] !== "object") continue;
        const { alt: _a, poster: _p, loop: _l, height: _h, fallback: _f, ...plain } = arts[i];
        arts[i] = plain;
      }
    const cap = meta?.limits?.artifacts ?? 12;
    if (!f("decide") && arts.length > cap) {
      notes.push(`${arts.length - cap} ${arts.length - cap === 1 ? "block" : "blocks"} left out (this server takes ${cap})`);
      arts.length = cap;
    }
    ask.artifacts = arts;
  }
  if (!f("looks") && (ask.theme || ask.project_theme)) {
    delete ask.theme;
    delete ask.project_theme;
    notes.push("no Look");
  }
  if (!f("also_open_on") && ask.context?.also_open_on !== undefined) delete ask.context.also_open_on;
  if (!f("idempotency")) delete ask.idempotency_key;
  const spec = ask.answer;
  if (spec && typeof spec === "object") {
    if (spec.preset === "decide" && !f("decide")) {
      const qs = Array.isArray(spec.questions) ? spec.questions : [];
      if (qs.length === 1) {
        const q = qs[0];
        const options = (q.options ?? []).map(foldOption);
        ask.answer = dropEmpty({ preset: "choose", options, multiple: !!q.multiple, allow_other: q.allow_other !== false });
        const summary = sentences(ask.summary, q.title !== ask.title ? q.title : null, q.summary);
        if (summary) ask.summary = summary;
        if (ask.if_unanswered === "recommended") {
          const rec = options.find((o) => o.recommended);
          ask.if_unanswered = rec ? `option:${rec.id}` : "skip";
        }
        notes.push("choose instead of decide");
      } else {
        const properties = {};
        for (const q of qs) {
          const options = q.options ?? [];
          const values = options.map(optionValue);
          const ri = options.findIndex((o) => o.recommended);
          const description = sentences(q.summary, ri >= 0 ? `Recommended: ${options[ri].why ? `${letterOf(ri)}, ${options[ri].why}` : values[ri]}` : null);
          properties[q.id] = dropEmpty(
            q.multiple
              ? { type: "array", title: q.title, description: description || undefined, items: { type: "string", enum: values }, minItems: q.optional ? 0 : 1, "x-prtl-raw": true }
              : { type: "string", title: q.title, description: description || undefined, enum: values, "x-prtl-raw": true },
          );
        }
        ask.answer = { preset: "form", schema: { type: "object", properties, required: qs.filter((q) => !q.optional).map((q) => q.id) } };
        if (ask.if_unanswered === "recommended") ask.if_unanswered = "skip";
        notes.push("form instead of decide");
      }
    } else if (!f("decide") && Array.isArray(spec.options)) {
      spec.options = spec.options.map(foldOption);
    }
    if (spec.revise && (meta?.contract ?? 1) < 2) {
      delete spec.revise;
      notes.push('no "Fix and show me again"');
    }
  }
  return { ask, notes };
}

function dropEmpty(o) {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

/**
 * Gives the caller the answer in the shape it asked for, whatever page the server drew: a choose or form answer to a
 * downgraded decide page becomes {answers: {question: {chosen: [option ids], other?}}}. Adds `downgraded: [notes]`.
 */
function restoreAnswer(original, env, notes = []) {
  if (!env || typeof env !== "object") return env;
  const out = { ...env };
  if (notes.length) out.downgraded = notes;
  const spec = original?.answer;
  if (spec?.preset !== "decide") return out;
  if (out.preset) out.preset = "decide";
  const a = env.answer;
  if (!a || typeof a !== "object" || a.answers) return out;
  const qs = spec.questions ?? [];
  const answers = {};
  if (qs.length === 1) {
    const ids = Array.isArray(a.choices) ? a.choices : a.choice !== undefined ? [a.choice] : [];
    answers[qs[0].id] = dropEmpty({ chosen: ids.filter((id) => id !== "other"), other: a.other || undefined });
  } else {
    for (const q of qs) {
      const v = a[q.id];
      if (v === undefined || v === null) continue;
      const options = q.options ?? [];
      const chosen = [];
      let other;
      for (const value of Array.isArray(v) ? v : [v]) {
        const i = options.findIndex((o, j) => optionValue(o, j) === value || o.label === value || o.id === value);
        if (i >= 0) chosen.push(options[i].id);
        else other = String(value);
      }
      answers[q.id] = dropEmpty({ chosen, other });
    }
  }
  out.answer = { answers };
  return out;
}

/** One stderr line when a page went out simpler than asked. */
const downgradeLine = (cfg, notes) => `Prtl at ${hostOf(cfg.url)} is older than this plugin: sent a simpler page (${notes.join(", ")})`;

const randomKey = () => `pl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;

/**
 * Sends an ask. With `idempotency`, it carries one key per invocation and a POST that fails on the network is sent once
 * more with the same key, so a retry never makes a second page. Without it, never retried.
 */
async function createAsk(cfg, ask, meta, { path = "/v1/asks", timeoutMs = 15000 } = {}) {
  const idem = has(meta, "idempotency");
  const body = idem && !ask.idempotency_key ? { ...ask, idempotency_key: randomKey() } : ask;
  try {
    return await http(cfg, "POST", path, body, { timeoutMs });
  } catch (e) {
    if (!idem || e instanceof PrtlError) throw e;
    log("ask retry", String(e.message ?? e));
    return http(cfg, "POST", path, body, { timeoutMs });
  }
}

async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

const home = (p) => (p && p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p);

// ───────────────────────────── Prtl requests ─────────────────────────────
// A session the Prtl agent started for a request from a project page runs in a worktree named prtl-<id>, which
// the agent records in runs.json before it starts the session. (Not an environment variable: background sessions get
// the environment of Claude Code's background daemon, not of the command that started them.) Nobody is at such a
// session's terminal, so its questions always go to the phone, and its steps and final message go to the request.

const RUNS_MAP = join(CONFIG_DIR, "runs.json");
/** Conversations that began with /clear inside a request: session id → the request. Only hooks write it (noteCleared). */
const CLEARED = join(CONFIG_DIR, "cleared.json");
/** When this hook started: when the thing it reports happened. */
const HOOK_AT = Date.now();
let RUN = null;
let RUN_PROJECT = null;
let RUN_PROJECT_NAME = null;
/** The session is a project's coordinator (agent.mjs leadFlags): it looks and talks, and changes nothing itself. */
let LEAD = false;

/**
 * Sets RUN when `cwd` is inside a worktree or folder the Prtl agent made for a request, or when `sessionId` is a session the
 * agent resumed for one (runs.json "_sessions": a terminal session that became a request keeps its own folder).
 */
function detectRun(cwd, sessionId) {
  const map = readJson(RUNS_MAP);
  if (readJson(CLEARED)?.[sessionId]) return; // cleared in a request's folder: a conversation of its own (noteCleared)
  // prtl-<id>: a request's worktree (.claude/worktrees/) or the folder of a chat with no project (~/Prtl/).
  const own = String(cwd ?? "").split("/").findLast((d) => /^prtl-[a-z0-9]+$/.test(d) && map?.[d]?.run_id);
  let r = own ? map[own] : null;
  if (!r?.run_id && sessionId && typeof sessionId === "string") r = map?._sessions?.[sessionId];
  if (!r?.run_id) return;
  RUN = r.run_id;
  RUN_PROJECT = r.project ?? null;
  RUN_PROJECT_NAME = r.project_name ?? null;
  LEAD = r.kind === "lead";
}

/**
 * /clear inside a request's session starts a new conversation in the same folder. It isn't the request any more: from
 * here on it's a terminal chat of its own, and the request keeps its words and its conversation.
 */
function noteCleared(sessionId) {
  const from = RUN;
  try {
    writeJson(CLEARED, { ...Object.fromEntries(Object.entries(readJson(CLEARED) ?? {}).slice(-99)), [sessionId]: from });
    RUN = RUN_PROJECT = RUN_PROJECT_NAME = null;
    LEAD = false;
  } catch (e) {
    log("cleared", e.message);
  }
  return from;
}

/** The session's Claude Code process: what runs this hook, or what runs the shell that does. Null when unsure. */
function claudePid() {
  const known = (pid) => pid > 1 && existsSync(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "sessions", `${pid}.json`));
  if (known(process.ppid)) return process.ppid;
  try {
    const up = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(process.ppid)], { encoding: "utf8", timeout: 500 }));
    return known(up) ? up : null;
  } catch {
    return null;
  }
}

/** The session this process works for (the MCP server: Claude Code starts it and gives no id). */
function claudeSession() {
  const pid = claudePid();
  return pid ? readJson(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "sessions", `${pid}.json`))?.sessionId : null;
}

const NO_ANSWER = "No answer in Prtl in time. Make the most reasonable choice yourself and say which in your final summary.";

/** What this session says to Prtl, saved here until Prtl has it. What a hook has no time to send, the agent does. */
const BOX = outbox(CONFIG_DIR, { log, headers: { "x-prtl-client": CLIENT_HEADER } });
/**
 * How long this hook may spend sending, from its start: well inside its timeout, and short where Claude waits for it.
 * The hooks that wait for you all day have no such end: 8 s each time.
 */
const SEND_MS = { SessionStart: 5000, SessionEnd: 3000, Stop: 6000, UserPromptSubmit: 8000, PostToolUse: 8000, Notification: 8000 };
let SEND_BY = Infinity;
const deliver = (cfg, chat) => BOX.deliver(chat, cfg, { budgetMs: Math.min(8000, Math.max(0, SEND_BY - Date.now())), shared: () => shares(cfg) }).catch((e) => log("outbox", e.message));

function saveRunEvent(cfg, body) {
  if (RUN) BOX.save(runChat(RUN), cfg, `/v1/runs/${RUN}/events`, body, { at: HOOK_AT });
}
async function runEvent(cfg, body) {
  if (!RUN) return;
  try {
    saveRunEvent(cfg, body);
    await deliver(cfg, runChat(RUN));
  } catch (e) {
    log("run event error", body.kind, e.message);
  }
}

/** One line for the request's page: what a tool call did, in plain words. */
function stepText(input) {
  const t = String(input.tool_name ?? "");
  const ti = input.tool_input ?? {};
  const file = ti.file_path ?? ti.notebook_path ?? ti.path;
  const short = (v, n = 80) => {
    const l = String(v ?? "").trim().split("\n")[0];
    return l.length > n ? `${l.slice(0, n - 1)}…` : l;
  };
  switch (t) {
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return `Edited ${basename(String(file ?? "a file"))}`;
    case "Write":
      return `Wrote ${basename(String(file ?? "a file"))}`;
    case "Read":
      return `Read ${basename(String(file ?? "a file"))}`;
    case "Bash":
      return ti.description ? short(ti.description) : `Ran ${short(ti.command, 70)}`;
    case "Grep":
    case "Glob":
      return `Searched for ${short(ti.pattern, 60)}`;
    case "WebSearch":
      return `Searched the web for ${short(ti.query, 60)}`;
    case "WebFetch":
      try {
        return `Read ${new URL(ti.url).hostname}`;
      } catch {
        return "Read a web page";
      }
    case "Task":
    case "Agent":
      return `Asked a helper: ${short(ti.description ?? ti.prompt, 60)}`;
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
    case "TaskList":
    case "TaskGet":
    case "ToolSearch":
      return null; // housekeeping, not a step worth showing
    default: {
      const m = /^mcp__(.+?)__(.+)$/.exec(t);
      if (m && /(^|_)prtl$/.test(m[1]) && ["post_update", "share_result", "set_outcomes", "mark_outcome", "offer_live"].includes(m[2])) return null; // the chat shows what it posted
      return m ? `Used ${m[1].replace(/^plugin_[^_]+_/, "")}: ${m[2].replace(/[_-]/g, " ")}` : `Used ${t || "a tool"}`;
    }
  }
}

// ───────────────────────────── what a chat shows: groups, words, to-dos, sessions ─────────────────────────────
// Everything here is inert unless its trigger is present (a run, or a terminal session with sharing on), and every
// failure is logged and swallowed: a hook never throws into Claude Code.

/** Same rule as shared/src/chats.ts stepGroup (plugin/test checks it against fixtures/chats/rules.json). */
function stepGroup(tool) {
  const t = String(tool ?? "");
  switch (t) {
    case "Read":
    case "NotebookRead":
      return "read";
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return "edit";
    case "Write":
      return "write";
    case "Bash":
    case "BashOutput":
      return "run";
    case "Grep":
    case "Glob":
    case "LS":
      return "search";
    case "WebSearch":
    case "WebFetch":
      return "web";
    case "Task":
    case "Agent":
      return "agent";
    default:
      return t.startsWith("mcp__") ? "mcp" : "other";
  }
}

/** `data` of a step event: {tool, group, target}. */
function stepData(input) {
  const tool = String(input.tool_name ?? "");
  const ti = input.tool_input ?? {};
  const first = (v, n = 80) => {
    const l = String(v ?? "").trim().split("\n")[0];
    return l ? (l.length > n ? `${l.slice(0, n - 1)}…` : l) : null;
  };
  const file = ti.file_path ?? ti.notebook_path ?? ti.path;
  let target = null;
  switch (stepGroup(tool)) {
    case "read":
    case "edit":
    case "write":
      target = file ? basename(String(file)) : null;
      break;
    case "run":
      target = first(ti.command);
      break;
    case "search":
      target = first(ti.pattern ?? ti.path);
      break;
    case "web":
      try {
        target = ti.url ? new URL(ti.url).hostname : first(ti.query);
      } catch {
        target = first(ti.url ?? ti.query);
      }
      break;
    case "agent":
      target = first(ti.description ?? ti.prompt, 60);
      break;
  }
  return { tool, group: stepGroup(tool), target };
}

const TASKS = join(CONFIG_DIR, "tasks.json");
const INBOX = join(CONFIG_DIR, "inbox");
const MAX_MESSAGES_PER_HOOK = 40;

/** Claude's new words in this session's transcript since the last look (said.mjs). */
const newMessages = (input, opts) => newWords(CONFIG_DIR, input.session_id, input.transcript_path, { ...opts, log });

/**
 * The transcript's name for what Claude said last, when a turn ends with `words`. It's written there about when this hook
 * begins, so it's waited for a little. A name says that what's shown is those words, so there's none (null) when there
 * are none, when they're too long to be shown whole, and when it isn't found: then a reply gets the label.
 */
async function nameOfLast(input, words) {
  if (typeof input.transcript_path !== "string" || !words || words.length >= MAX_MESSAGE_CHARS) return null;
  for (let i = 0; i < 20; i++) {
    const last = lastSaid(input.transcript_path);
    if (last && words.endsWith(last.text)) return last.uuid;
    await sleep(100);
  }
  return null;
}

function saveMessages(cfg, input, opts) {
  const list = newMessages(input, opts).slice(-MAX_MESSAGES_PER_HOOK);
  for (const m of list) saveChatEvent(cfg, input, { kind: "message", text: m.text, data: { uuid: m.uuid } });
  return list;
}
/** Posts Claude's new words as `message` events, oldest first. */
async function postMessages(cfg, input, opts) {
  const list = saveMessages(cfg, input, opts);
  const chat = chatOf(input);
  if (list.length && chat) await deliver(cfg, chat);
}

const TODO_STATES = new Set(["pending", "in_progress", "completed"]);
const todoOf = (content, status, active) => ({ content: String(content ?? "").slice(0, 300), status: TODO_STATES.has(status) ? status : "pending", active_form: active ? String(active).slice(0, 300) : null });

/**
 * The to-do list a tool call left behind, or null when the call wasn't about to-dos. TodoWrite carries the whole list;
 * the task tools (TaskCreate, TaskUpdate) change one item, so the list per session is kept in tasks.json.
 */
function todosFor(input) {
  const tool = input.tool_name;
  const ti = input.tool_input ?? {};
  if (tool === "TodoWrite") {
    if (!Array.isArray(ti.todos)) return null;
    return ti.todos.filter((t) => t && typeof t === "object").map((t) => todoOf(t.content ?? t.subject, t.status, t.activeForm ?? t.active_form));
  }
  const sid = safeId(input.session_id);
  if (!sid || (tool !== "TaskCreate" && tool !== "TaskUpdate")) return null;
  let result = null;
  patchTable(TASKS, sid, (cur) => {
    const list = Array.isArray(cur?.list) ? cur.list : [];
    if (tool === "TaskCreate") {
      const r = input.tool_response;
      const fromResponse = r?.task?.id ?? r?.id ?? r?.taskId ?? (typeof r === "string" ? /#(\w+)/.exec(r)?.[1] : null);
      const nums = list.map((t) => Number(t.id)).filter(Number.isFinite);
      const id = String(fromResponse ?? (nums.length ? Math.max(...nums) + 1 : list.length + 1));
      if (!list.some((t) => t.id === id)) list.push({ id, ...todoOf(ti.subject ?? ti.content, "pending", ti.activeForm) });
      result = list;
    } else {
      const t = list.find((x) => x.id === String(ti.taskId ?? ti.id));
      if (t) {
        if (ti.status === "deleted") list.splice(list.indexOf(t), 1);
        else {
          if (TODO_STATES.has(ti.status)) t.status = ti.status;
          if (typeof ti.subject === "string" && ti.subject) t.content = ti.subject.slice(0, 300);
          if (typeof ti.activeForm === "string") t.active_form = ti.activeForm.slice(0, 300) || null;
        }
        result = list;
      }
    }
    return { list };
  });
  return result ? result.map(({ id: _id, ...t }) => t) : null;
}

/**
 * May this terminal session show up in Prtl? (`share_sessions: false` in /v1/me turns it off for the Mac.) A script's
 * own run of Claude (claude -p, the Agent SDK) is never a chat: nobody is talking to it.
 */
async function sharing(cfg) {
  if (/^sdk\b/.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? "")) return false;
  // Prtl can't say now: what happens meanwhile is saved, and sent or dropped once it can (shares).
  return (await shares(cfg)) !== false;
}
/** Is sharing on for this Mac? null when Prtl can't be asked. */
let askSharesAfter = 0;
async function shares(cfg) {
  let on = null;
  if (Date.now() < askSharesAfter) return null; // it just didn't answer: no second wait in the same hook
  try {
    on = (await me(cfg)).share_sessions !== false;
  } catch (e) {
    log("sharing unknown", e.message);
    askSharesAfter = Date.now() + 10_000;
  }
  noteShared(on);
  return on;
}
/** For the line under the prompt: which chat this session is, and whether it's shared. */
let SESSION = null;
const noteShared = (shared) => SESSION && noteSession(CONFIG_DIR, SESSION, { chat: RUN ? runChat(RUN) : sessionChat(SESSION), shared });

/** The chat this session is on Prtl: a request's, or (for any other session) its own. */
const chatOf = (input) => (RUN ? runChat(RUN) : safeId(input.session_id) ? sessionChat(input.session_id) : null);

function saveChatEvent(cfg, input, body) {
  try {
    if (RUN) return saveRunEvent(cfg, body);
    const sid = safeId(input.session_id);
    if (!sid) return;
    // `at` (HOOK_AT): when it happened here. Hooks run side by side, and some updates go out later.
    BOX.save(sessionChat(sid), cfg, `/v1/macs/sessions/${sid}/events`, { ...body, cwd: input.cwd ?? "", ...repoOf(input.cwd), ...(input.branch ? { branch: input.branch } : {}) }, { at: HOOK_AT, askSharing: true });
  } catch (e) {
    log("session event error", body?.kind, e?.message ?? String(e));
  }
}

/** One event for that chat: saved, then sent if there's time. Never throws. */
async function chatEvent(cfg, input, body) {
  saveChatEvent(cfg, input, body);
  const chat = chatOf(input);
  if (chat) await deliver(cfg, chat);
}

// ── steer: messages the owner sent from Prtl, waiting in the inbox for the next step or the Stop ──

/**
 * The waiting messages for a session as one text, and whose they are (inbox.mjs's reader: one file per message).
 * Imported lazily: only hooks ever need it.
 */
async function takeMessages(sessionId, cwd, leave) {
  try {
    const { takeInbox: take } = await import("./inbox.mjs");
    return take(sessionId, cwd, CONFIG_DIR, leave);
  } catch (e) {
    log("inbox", e?.message ?? String(e));
    return null;
  }
}
const takeInbox = async (sessionId, cwd) => (await takeMessages(sessionId, cwd))?.text ?? null;

// ── the owner's own words (hooks/register.mjs is the mod in this session, own.mjs says what the two leave each other) ──

const own = (sid, kind) => ownFile(CONFIG_DIR, sid, kind);
/** What the mod in this very turn wrote. null: there's none, or none that runs. */
const modNow = (input) => {
  const m = safeId(input.session_id) && input.prompt_id ? readJson(own(input.session_id, "mod")) : null;
  return m?.turn === input.prompt_id ? m : null;
};
/** Who began this turn, as the mod saw it: "own" (Prtl submitted what the owner wrote), "person" or "other". */
const whoBegan = (input) => (safeId(input.session_id) && input.prompt_id && readJson(own(input.session_id, "mod"))?.who?.[input.prompt_id]) || "person";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The mod looks every 2 s; once it says it's asking Prtl, or has them, it gets longer. */
const MOD_MS = { null: Number(process.env.PRTL_MOD_MS ?? 8000), asking: 60_000, taken: 150_000 };

/**
 * The turn ended with these of the owner's own words waiting: the mod submits them as theirs. Returns those that went,
 * and those this hook may give with the label. In neither: Claude had them another way.
 */
async function asYours(cfg, input, ids, files = []) {
  if (!modNow(input)?.yours) return { went: [], left: ids };
  const sid = input.session_id;
  const n = randomUUID();
  writeJson(own(sid, "ask"), { n, ids, turn: input.prompt_id, files });
  const since = Date.now();
  for (;;) {
    await sleep(250);
    const said = readJson(own(sid, "said"));
    const state = said?.n === n ? said.state : null;
    if (state === "entered") return { went: said.ids, left: [] };
    if (state === "late" || state === "none" || Date.now() - since > (MOD_MS[state] ?? 0)) break;
  }
  rmSync(own(sid, "ask"), { force: true });
  // Prtl knows whether the mod has them all the same. Until it says, they aren't given: better late than twice.
  for (let wait = 1000; ; wait = Math.min(wait * 2, 30_000)) {
    try {
      const { ids: left } = await http(cfg, "POST", "/v1/agent/own/take", { ids, as: "note" }, { timeoutMs: 8000 });
      return { went: [], left };
    } catch (e) {
      log("own words", e.message);
      if (e.status >= 400 && e.status < 500 && e.status !== 429) return { went: [], left: ids };
    }
    await sleep(wait);
  }
}

/** Answers in hand that Claude hasn't been given yet. */
const IN_HAND = [];
/** `envs`: as the server gave them. One that doesn't say `say_got` (an older server) counts as told already. */
function inHand(envs) {
  for (const { say_got, in_inbox: m, ask_id } of envs.filter(Boolean)) {
    if (!say_got) continue;
    IN_HAND.push(ask_id);
    // The same answer, on its way through the session's inbox: not from there as well.
    if (m && /^[A-Za-z0-9_-]{1,100}$/.test(m.session_id) && Number.isInteger(m.event_seq)) rmSync(join(CONFIG_DIR, "inbox", m.session_id, `${m.event_seq}.json`), { force: true });
  }
}
/**
 * What this process wrote is out (a write's callback): only now are the answers in it Claude's, and Prtl may stop looking
 * for another way to bring them. Claude Code reads a hook when it ends, so this only saves it: a process of its own
 * takes it to Prtl, and the agent does if that fails. Never heard, Prtl tells Claude once more, which beats not at all.
 */
function isOut(err) {
  if (err || !IN_HAND.length) return;
  try {
    BOX.save(ANSWERS, loadConfig(), "/v1/answers/got", { ids: IN_HAND.splice(0) });
    spawn(process.execPath, [fileURLToPath(import.meta.url), "hook", "SayGot"], { detached: true, stdio: "ignore" })
      .on("error", (e) => log("got error", e.message))
      .unref();
  } catch (e) {
    log("got error", e.message);
  }
}

// ───────────────────────────── this Mac ─────────────────────────────

/** This Mac as the server knows it, cached for a few seconds so hooks stay fast. */
async function me(cfg, { fresh = false } = {}) {
  try {
    const st = JSON.parse(readFileSync(STATE, "utf8"));
    if (!fresh && st.at && Date.now() - st.at < 10_000) return st.me;
  } catch {}
  const m = await http(cfg, "GET", "/v1/me", undefined, { timeoutMs: 2500 });
  patchState({ at: Date.now(), me: m });
  return m;
}

// ───────────────────────────── asking & waiting ─────────────────────────────

/**
 * Sends an ask on the hook route and waits (in 40 s long-polls) until it's answered or time runs out. `meta` is what
 * the server can do (serverMeta): the ask goes out downgraded to it, and the answer comes back in the shape asked.
 */
async function askAndWait(cfg, original, waitS, meta = LEGACY_META, { onCreated } = {}) {
  let ask = original;
  if (RUN)
    ask = {
      ...ask,
      tags: [...(ask.tags ?? []), `run:${RUN}`, ...(RUN_PROJECT ? [`project:${RUN_PROJECT}`] : [])],
      context: { ...(ask.context ?? {}), project: RUN_PROJECT_NAME ?? ask.context?.project },
    };
  const held = atMac();
  if (held) ask = { ...ask, tags: [...(ask.tags ?? []), "at-mac"] };
  const down = downgrade(ask, meta);
  if (down.notes.length) log("downgraded", down.notes.join(", "));
  // If Claude Code stops the hook (answered or approved at the desk, or Esc), take the ask back first: "Answered in the
  // terminal" (settled). A server from before the rebuild only knows "terminal". Listening starts before the ask is
  // sent, so a stop that lands while it's being created still takes it back.
  let created = null;
  let stopped = false;
  // "Keep going?" after every turn isn't a question Claude waits on.
  const checkIn = original.context?.source === "Stop";
  const asking = checkIn ? () => {} : (open) => noteAsk(CONFIG_DIR, original.context?.session_id, open);
  const takeBack = () => {
    asking(false);
    const reason = (meta?.contract ?? 1) >= 2 ? "settled" : "terminal";
    http(cfg, "DELETE", `/v1/asks/${created.ask_id}?reason=${reason}`, undefined, { timeoutMs: 2000 })
      .catch(() => {})
      .finally(() => process.exit(0));
  };
  const onSignal = () => {
    if (stopped) return;
    stopped = true;
    if (created) takeBack();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  process.on("SIGHUP", onSignal);
  try {
    created = await createAsk(cfg, down.ask, meta);
  } catch (e) {
    if (stopped) process.exit(0);
    throw e;
  }
  log("asked", created.ask_id, ask.title);
  asking(true);
  if (!checkIn) noteSent(CONFIG_DIR, created.ask_id, ask.context?.project);
  try {
    await onCreated?.(created);
  } catch (e) {
    log("onCreated error", e.message);
  }
  if (stopped) {
    takeBack();
    return new Promise(() => {}); // exits once the page is taken back
  }
  const took = (env) => {
    notePickedUp(CONFIG_DIR, [{ ...env, ask_id: created.ask_id }]);
    inHand([env]);
    return restoreAnswer(original, env, down.notes);
  };
  const deadline = Date.now() + waitS * 1000;
  let holding = held;
  try {
    while (Date.now() < deadline) {
      if (holding && !atMac()) {
        holding = false; // you've left: now the phone should buzz
        await http(cfg, "POST", `/v1/asks/${created.ask_id}/notify`, {}, { timeoutMs: 4000 }).catch((e) => log("notify error", e.message));
      }
      const left = Math.max(1, Math.min(40, Math.floor((deadline - Date.now()) / 1000)));
      let env;
      try {
        const timeoutMs = Math.min(left * 1000 + 15_000, deadline - Date.now() + 8000);
        env = await http(cfg, "GET", `/v1/asks/${created.ask_id}?wait=${left}&via=hook&says=1`, undefined, { timeoutMs });
      } catch (e) {
        log("poll error", String(e.message ?? e));
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      if (env.status !== "open") return took(env);
      asking(true); // Prtl just said so
    }
    // Nobody answered in time, as far as this knows: the Mac may have slept through the answer. Taking the question back
    // asks once more, and hands it to the terminal only when there's none.
    for (const until = Date.now() + 10_000; ; await new Promise((r) => setTimeout(r, 1000))) {
      try {
        const env = await http(cfg, "DELETE", `/v1/asks/${created.ask_id}?reason=terminal&says=1`, undefined, { timeoutMs: 4000 });
        return env?.status === "answered" ? took(env) : null;
      } catch (e) {
        log("give up error", String(e.message ?? e));
        if (e.status < 500 || Date.now() > until) return null;
      }
    }
  } finally {
    asking(false);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    process.off("SIGHUP", onSignal);
  }
}

// ───────────────────────────── presence (macOS) ─────────────────────────────

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}
function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 });
}

/** Is anyone at this Mac? Away when the screen is locked or no key or pointer input for idleMin minutes. */
function presence(idleMin) {
  const fake = process.env.PRTL_PRESENCE; // tests: "locked", "active" or "idle:<seconds>"
  let locked = false;
  let idleS = 0;
  if (fake) {
    locked = fake === "locked";
    idleS = fake.startsWith("idle:") ? Number(fake.slice(5)) : 0;
  } else {
    const root = execFileSync("/usr/sbin/ioreg", ["-n", "Root", "-d1"], { encoding: "utf8", maxBuffer: 8 << 20 });
    locked = /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(root);
    const hid = execFileSync("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4"], { encoding: "utf8", maxBuffer: 8 << 20 });
    const ns = /"HIDIdleTime"\s*=\s*(\d+)/.exec(hid)?.[1];
    idleS = ns ? Math.floor(Number(ns) / 1e9) : 0;
  }
  return { locked, idleS, away: locked || idleS >= idleMin * 60 };
}

const xml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Older plugins installed a launchd job that switched "away mode"; there is no such thing now, so it goes. */
function removeAutoAway() {
  if (!OWNS_LAUNCHD) return;
  for (const label of AUTO_LABELS) {
    const plist = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
    if (!existsSync(plist)) continue;
    try {
      execFileSync("/bin/launchctl", ["bootout", `gui/${process.getuid()}/${label}`], { stdio: "ignore" });
    } catch {}
    for (const f of [plist, join(CONFIG_DIR, "prtl.mjs"), join(CONFIG_DIR, "auto-away.json"), join(CONFIG_DIR, "auto-away.err")]) rmSync(f, { force: true });
  }
}
const AUTO_LABELS = ["live.chance.prtl.auto-away", "live.chance.portal.auto-away"]; // legacy-name

// ───────────────────────────── permission asks in flight ─────────────────────────────

// A tool run only matters to the server when the phone holds a copy of that tool's permission prompt (it withdraws
// the copy). The PermissionRequest hook notes when it asks, so PostToolUse can skip the request every other time.
const ASKED = join(CONFIG_DIR, "permission-asks.json");
const ASKED_WINDOW_MS = (LONG_WAIT_S + 60) * 1000; // longer than any hook waits for the phone

function noteAsked(sessionId) {
  if (!sessionId) return;
  const now = Date.now();
  const all = readJson(ASKED) ?? {};
  for (const [k, t] of Object.entries(all)) if (now - t > ASKED_WINDOW_MS) delete all[k];
  all[sessionId] = now;
  try {
    writeJson(ASKED, all);
  } catch {}
}

function askedRecently(sessionId) {
  const t = sessionId ? readJson(ASKED)?.[sessionId] : undefined;
  return typeof t === "number" && Date.now() - t < ASKED_WINDOW_MS;
}

function hookWaitSeconds(m) {
  return Math.min(MAX_HOOK_WAIT_S, Math.max(30, (m?.hook_wait_minutes ?? 9) * 60 - 20));
}

/** Prtl requests run unattended and give up sooner. */
const waitSeconds = (m) => (RUN ? hookWaitSeconds(m) : LONG_WAIT_S);

/** Is someone using this Mac right now? Only macOS can tell; anywhere else the phone is told straight away. */
function atMac() {
  if (RUN || (process.platform !== "darwin" && !process.env.PRTL_PRESENCE)) return false;
  try {
    return !presence(AT_MAC_IDLE_S / 60).away;
  } catch {
    return false;
  }
}

function contextFor(input, source, machine) {
  return { machine, project: projectOf(input.cwd), cwd: input.cwd, session_id: input.session_id, source };
}

function status(cfg, input, event, detail, extra = {}) {
  if (!input.session_id) return Promise.resolve();
  return http(cfg, "POST", "/v1/macs/status", { session_id: input.session_id, event, project: projectOf(input.cwd), cwd: input.cwd, detail, ...extra }, { timeoutMs: 2500 }).catch((e) =>
    log("status error", e.message),
  );
}

const out = (obj) => process.stdout.write(JSON.stringify(obj), isOut);

/** Prtl's one-line mark and name (design/brand), before what it says in Claude Code's transcript. */
const SIGN = "⡏⢙ prtl  ";

// ───────────────────────────── hooks ─────────────────────────────

/** AskUserQuestion, on the phone while the terminal shows it too. */
async function askQuestions(cfg, input, m) {
  const questions = Array.isArray(input.tool_input?.questions) ? input.tool_input.questions : [];
  if (!questions.length) return;
  noteAsked(input.session_id);
  const meta = await serverMeta(cfg);
  const context = contextFor(input, "AskUserQuestion", m.machine);
  const ask = { ...questionsToAsk(questions, meta, context.project), route: { kind: "hook" }, expires_in: `${waitSeconds(m)}s`, if_unanswered: "terminal", context };
  const env = await askAndWait(cfg, ask, waitSeconds(m), meta);
  const decide = (decision, extra) => out({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision }, ...extra });
  if (env?.status !== "answered") return RUN ? decide({ behavior: "deny", message: NO_ANSWER }) : undefined;
  decide({ behavior: "allow", updatedInput: { ...input.tool_input, answers: answersFor(questions, env) } }, { systemMessage: questionLine(questions, env) });
}

/** An asyncRewake hook that exits 2 wakes Claude with what it wrote to stderr. */
function rewake(text) {
  process.stderr.write(text, isOut);
  process.exitCode = 2;
}

async function turnEnded(cfg, input) {
  const last = String(input.last_assistant_message ?? "").trim();
  // Any other session shows in Prtl as a terminal chat; that post runs beside the question to the phone.
  let posted = null;
  let named = null;
  const name = () => (named ??= nameOfLast(input, last));
  const post = () =>
    (posted ??= (async () => {
      if (!(await sharing(cfg))) return;
      await postMessages(cfg, input, { skip: last });
      if (last) await chatEvent(cfg, input, { kind: "result", text: last.slice(0, 60_000), data: { uuid: await name() } });
    })());
  const { waiting } = await import("./inbox.mjs");
  const there = waiting(input.session_id, CONFIG_DIR).filter(({ words }) => typeof words.own === "string");
  if (!RUN && there.length && modNow(input)?.yours) {
    // Prtl hears first what Claude said last: only then it can tell whether these still answer it.
    await Promise.all([post(), status(cfg, input, "Stop")]);
    const { went, left } = await asYours(cfg, input, there.map(({ words }) => words.own), there.map(({ words }) => ({ own: words.own, paths: words.attachments ?? [] })));
    for (const { file, words } of there) if (went.includes(words.own) || (!went.length && !left.includes(words.own))) rmSync(file, { force: true });
    // Given as the owner's: what's left waits for a step in the turn they began.
    if (went.length || (!left.length && !modNow(input))) return;
  }
  // The owner's message from Prtl that hasn't reached it yet: it goes on instead of stopping (and there's no result).
  // In a chat Prtl started, the owner's own stay where they are: Prtl sends them as the next turn, in their words.
  // A server from before that (it went back a version) doesn't: then they go here, with the label, or they'd stay for good.
  const sends = RUN && waiting(input.session_id, CONFIG_DIR).some(({ words }) => words.at_end === true) && has(await serverMeta(cfg, { fresh: true }), "own_words");
  const queued = await takeMessages(input.session_id, input.cwd, sends ? (v) => v.at_end === true : undefined);
  if (queued) {
    if (RUN || (!posted && (await sharing(cfg)))) await postMessages(cfg, input);
    const coordinator = queued.from === "lead";
    const reason = (await import("./inbox.mjs")).wordsOf(queued, "finishing");
    if (!RUN) return rewake(reason);
    return out({ decision: "block", reason, systemMessage: `${SIGN}Delivered ${!queued.text ? "the owner's answer" : `a message from ${coordinator ? "the project's coordinator" : "the owner"}`}` });
  }
  if (RUN) {
    const left = waiting(input.session_id, CONFIG_DIR).flatMap(({ words }) => (words.at_end === true ? [words.event_seq] : []));
    // A Prtl request: its last message is the result, and the owner replies from the request's page.
    await Promise.all([
      status(cfg, input, "Stop"),
      (async () => {
        await postMessages(cfg, input, { skip: last });
        await runEvent(cfg, { kind: "result", text: last, data: { left, uuid: await name() } });
      })(),
    ]);
    return;
  }
  const posting = post();
  // This hook waits for a reply anyway, so a final answer that couldn't go out goes from here, agent or no agent.
  const again = setInterval(() => chatOf(input) && deliver(cfg, chatOf(input)), 20_000);
  try {
    const [, m] = await Promise.all([status(cfg, input, "Stop"), me(cfg)]);
    const env = await askAndWait(cfg, stopAsk(input, m, await name()), LONG_WAIT_S, await serverMeta(cfg));
    // What the owner wrote goes in as they wrote it; "No" too, when Claude asked something.
    let reply = stopReply(env);
    if (env?.own && env.status === "answered" && (reply || (/^(no|nope)[.!]?$/i.test(String(env.answer?.text ?? "").trim()) && asksSomething(last)))) {
      await posting;
      const { went, left } = await asYours(cfg, input, [env.own]);
      if (went.length || !left.length) return;
      reply = repliedFrom(env);
    }
    if (reply) rewake(reply.reason);
  } finally {
    clearInterval(again);
    await posting;
  }
}

const HOOKS = {
  /** Not one of Claude Code's: what isOut starts. */
  async SayGot(cfg) {
    await deliver(cfg, ANSWERS);
  },
  /**
   * A Prtl request or coordinator never acts for the owner. Its own Prtl tools are refused by the server (./act.ts
   * there), but a connector the owner allowed to work for them (in the Claude app, say) is loaded in a request too.
   */
  async PreToolUse(_cfg, input) {
    const server = /^mcp__(.+)__[a-z_]+$/.exec(String(input.tool_name ?? ""))?.[1];
    if (!RUN || !server || server === "plugin_prtl_prtl" || (LEAD && server === "prtl")) return;
    out({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "A session Prtl started can't start, read or steer other sessions. Do the work here, and say what's left in your final message." } });
  },
  /** Permission prompts and Claude's own questions: the terminal keeps its prompt, and the first answer wins. */
  async PermissionRequest(cfg, input) {
    // Reading outside the project, say: nobody needs to be asked, it isn't the coordinator's job.
    if (LEAD && input.tool_name !== "AskUserQuestion")
      return out({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "The coordinator only reads the project's own files and uses Prtl's tools. Give this to a session with start_session." } } });
    const m = await me(cfg);
    if (input.tool_name === "AskUserQuestion") return askQuestions(cfg, input, m);
    if (input.tool_name === "ExitPlanMode") return planFirst(cfg, input, m);
    const suggestion = ruleSuggestion(input);
    noteAsked(input.session_id); // before the ask exists, so a tool run right after it still settles the copy
    const meta = await serverMeta(cfg);
    const env = await askAndWait(cfg, permissionAsk(input, m, meta), waitSeconds(m), meta);
    if ((!env || env.status !== "answered") && RUN)
      return out({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: "No answer in Prtl in time, so this wasn't allowed. Find a way that doesn't need it, or leave it and say so in your final summary." },
        },
      });
    if (!env || env.status !== "answered") return; // the prompt is still in the terminal
    const reply = permissionReply(env, suggestion);
    if (reply) out(reply);
    if (reply && env.answer?.decision === "always" && suggestion) await postRules(cfg, input, suggestion);
  },

  /** A Prtl request's turn: its result goes to the request's page before Claude stops. */
  async Stop(cfg, input) {
    if (RUN) return turnEnded(cfg, input);
  },

  /** Every other session, in the background (asyncRewake): a reply from the phone wakes it, however long it's idle. */
  async StopWait(cfg, input) {
    if (!RUN) return turnEnded(cfg, input);
  },

  /** MCP forms (elicitation) from any server go to the phone while you're away. */
  async Elicitation(cfg, input) {
    if (input.mode === "url" || input.mcp_server_name === "prtl") return;
    const m = await me(cfg);
    const ask = elicitationAsk(input, m);
    if (!ask) return;
    const env = await askAndWait(cfg, ask, hookWaitSeconds(m), await serverMeta(cfg));
    if ((!env || env.status !== "answered") && RUN) return out({ hookSpecificOutput: { hookEventName: "Elicitation", action: "decline" } });
    if (!env || env.status !== "answered") return;
    out({ hookSpecificOutput: { hookEventName: "Elicitation", action: "accept", content: env.answer }, systemMessage: `${SIGN}Filled in${answeredWhere(env)}` });
  },

  /** Status for the Macs board. */
  async Notification(cfg, input) {
    await status(cfg, input, "Notification", input.message);
  },
  async UserPromptSubmit(cfg, input) {
    // What you type at a terminal is a line in that session's chat (a Prtl request's own prompt is already there).
    // One Prtl submitted is in the chat already, and what Claude Code or a hook wrote, nobody typed.
    const typed = whoBegan(input) === "person" && !/^\s*<(task-notification|system-reminder)>/.test(input.prompt ?? "");
    const prompt = typeof input.prompt === "string" ? input.prompt.trim().slice(0, 4000) : "";
    await Promise.all([
      status(cfg, input, "UserPromptSubmit", undefined, input.prompt_id ? { turn: input.prompt_id } : {}),
      !RUN && prompt && typed && (async () => ((await sharing(cfg)) ? chatEvent(cfg, input, { kind: "prompt", text: prompt }) : undefined))(),
    ]);
  },
  /** A tool ran: its words and step go to the chat, and if its permission was approved in the terminal, the phone's copy is withdrawn. */
  async PostToolUse(cfg, input) {
    const settle = async () => {
      if (!askedRecently(input.session_id)) return; // no phone copy to settle: no request
      const command = typeof input.tool_input?.command === "string" ? input.tool_input.command : undefined;
      await status(cfg, input, "PostToolUse", undefined, { tool_name: input.tool_name, command });
    };
    const share = async () => {
      if (!RUN && !(await sharing(cfg))) return;
      await postMessages(cfg, input); // what Claude said before this tool call comes before the step
      const step = stepText(input);
      if (step) await chatEvent(cfg, input, { kind: "step", tool: input.tool_name, text: step, data: stepData(input) });
      const todos = todosFor(input);
      if (todos) await chatEvent(cfg, input, { kind: "todos", todos, data: { todos } });
    };
    await Promise.all([settle(), share()]);
  },
  async SessionEnd(cfg, input) {
    const ended = { kind: "ended", data: { reason: input.reason ?? null } };
    if (safeId(input.session_id)) for (const kind of ["mod", "ask", "said"]) rmSync(own(input.session_id, kind), { force: true });
    // Stopped in the middle of a step: what Claude said before it goes first. No other hook sends that.
    const goodbye = async () => {
      if (!RUN && !(await sharing(cfg))) return;
      saveMessages(cfg, input);
      return RUN ? runEvent(cfg, ended) : chatEvent(cfg, input, { ...ended, data: { ...ended.data, pid: claudePid() } });
    };
    await Promise.all([status(cfg, input, "SessionEnd"), goodbye()]);
  },

  /** Catch-up: tell a new session about answers that arrived after the last one ended. */
  async SessionStart(cfg, input) {
    const from_run = RUN && input.source === "clear" && safeId(input.session_id) ? noteCleared(input.session_id) : null;
    try {
      mkdirSync(join(CONFIG_DIR, "own"), { recursive: true, mode: 0o700 }); // the mod writes there
    } catch {}
    let branch = null;
    try {
      branch = execFileSync("git", ["-C", input.cwd ?? ".", "branch", "--show-current"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
    } catch {}
    const announce = async () => {
      if (RUN) return runEvent(cfg, { kind: "session", session_id: input.session_id, cwd: input.cwd, branch });
      if (await sharing(cfg)) {
        newMessages(input, { prime: true });
        return chatEvent(cfg, { ...input, branch }, { kind: "start", data: { source: input.source ?? null, model: input.model ?? null, pid: claudePid(), ...(from_run ? { from_run } : {}) } });
      }
    };
    if (RUN) newMessages(input, { prime: true });
    if (LEAD) return announce(); // its brief says everything it needs (the server's lead.ts)
    let answers = [];
    const catchup = async () => {
      try {
        const who = new URLSearchParams({ cwd: input.cwd ?? "", session: input.session_id ?? "", ...(RUN ? { run: RUN } : {}), says: "1" });
        answers = (await http(cfg, "GET", `/v1/catchup?${who}`, undefined, { timeoutMs: 3000 })).answers ?? [];
      } catch (e) {
        log("catchup error", e.message);
      }
    };
    await Promise.all([announce(), catchup()]);
    // As many as Claude is shown; the others come another way.
    while (answers.length > 1 && [HABIT_LINE, ...catchupLines(answers)].join("\n").length > 9500) answers.pop();
    notePickedUp(CONFIG_DIR, answers);
    inHand(answers);
    const told = answers.length ? { systemMessage: await deliveredLine(answers) } : {};
    out({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: [HABIT_LINE, ...catchupLines(answers)].join("\n").slice(0, 9500) },
      ...told,
    });
  },
};

/** What every Claude Code session on this Mac is told at start (at most 450 characters; plugin/test checks). */
const HABIT_LINE =
  "Prtl is set up on this Mac. When you need the user's decision on something you made, send a Prtl page instead of asking them to read, copy or paste: the prtl MCP tool ask (or prtl ask <file>) with the thing itself (screenshots, a recording, a diagram, a live mock) and the answer shape you need. The prtl-pages skill has the presets and examples.";

/** Catch-up: answers that arrived while no session ran here, one line each (the server's summary when it has one). */
function catchupLines(answers) {
  if (!answers?.length) return [];
  const lines = ["", `While no session was running here, the user answered ${answers.length} earlier ${answers.length === 1 ? "question" : "questions"} through Prtl:`];
  for (const a of answers) {
    if (a.told) {
      lines.push(a.told);
      continue;
    }
    // The summary says it in words; values (edits, fields, picks) still come as JSON so nothing is lost.
    const simple = a.answer && typeof a.answer === "object" && Object.keys(a.answer).every((k) => k === "decision");
    const what = a.summary ? `${a.summary}${simple || a.answer == null ? "" : ` · ${JSON.stringify(a.answer)}`}` : JSON.stringify(a.answer);
    lines.push(`- "${a.title}" (${a.ask_id}): ${what}${a.note ? ` · note (the user's own words, free text): ${a.note}` : ""}`);
  }
  lines.push("Act on these if they're still relevant; mention them to the user if you do.");
  return lines;
}

/** The same for the person, in the transcript: their answers got there, though nothing ran when they gave them. */
async function deliveredLine(answers, now = new Date()) {
  const { cut, oneLine } = await import("./terminal.mjs"); // only when there's something to say: hooks start without it
  const what = answers.length === 1 ? `your answer to "${cut(oneLine(answers[0].title), 80)}"` : `${answers.length} of your answers`;
  return `${SIGN}Delivered. Claude Code picked up ${what} at ${clockOf(now, now)}.`;
}

/**
 * Claude's questions as a page. One question → choose. Several → one decide page (a server without decide gets
 * today's form, one field per question). `project` names the folder in the title.
 */
function questionsToAsk(questions, meta = LEGACY_META, project) {
  if (questions.length > 1 && has(meta, "decide"))
    return {
      title: `${questions.length} questions from Claude${project ? ` in ${project}` : ""}`,
      answer: {
        preset: "decide",
        questions: questions.map((q, i) =>
          dropEmpty({
            id: `q${i}`,
            title: String(q.question ?? `Question ${i + 1}`).slice(0, 200),
            summary: q.header ? String(q.header) : undefined,
            options: (q.options ?? []).map((o, j) => dropEmpty({ id: `o${j}`, label: String(o.label ?? `Option ${j + 1}`).slice(0, 120), description: o.description ? String(o.description).slice(0, 300) : undefined })),
            multiple: !!q.multiSelect,
            allow_other: true,
          }),
        ),
      },
      priority: "normal",
    };
  if (questions.length === 1) {
    const q = questions[0];
    return {
      title: String(q.question ?? "Claude has a question").slice(0, 200),
      summary: q.header ? `${q.header}` : undefined,
      answer: {
        preset: "choose",
        options: (q.options ?? []).map((o, i) => ({ id: `o${i}`, label: String(o.label ?? `Option ${i + 1}`).slice(0, 120), description: o.description ? String(o.description).slice(0, 300) : undefined })),
        multiple: !!q.multiSelect,
        allow_other: true,
      },
      priority: "normal",
    };
  }
  const properties = {};
  questions.forEach((q, i) => {
    const labels = (q.options ?? []).map((o) => String(o.label));
    properties[`q${i}`] = q.multiSelect
      ? { type: "array", title: q.question, items: { type: "string", enum: labels }, minItems: 1, "x-prtl-raw": true }
      : { type: "string", title: q.question, enum: labels, "x-prtl-raw": true };
  });
  return {
    title: `Claude has ${questions.length} questions`,
    summary: questions.map((q) => `• ${q.question}`).join("\n"),
    answer: { preset: "form", schema: { type: "object", properties, required: Object.keys(properties) } },
    priority: "normal",
  };
}

/**
 * Maps Prtl's answer back to AskUserQuestion's `answers` map: question text → the chosen label(s), as if picked at
 * the desk. Notes are the person's words, marked as theirs, including notes on options they didn't pick.
 */
function answersFor(questions, env) {
  const answers = {};
  const theirs = (parts) => (parts.length ? ` (note from the user, their words: ${parts.join("; ")})` : "");
  const general = env.note ? [String(env.note)] : [];
  const a = env.answer ?? {};
  const labelsOf = (q) => (q.options ?? []).map((o) => String(o.label));
  const picker = (q) => (id) => labelsOf(q)[Number(String(id).slice(1))] ?? id;
  const optionNotes = (q, notes) => Object.entries(notes ?? {}).map(([id, t]) => `on ${picker(q)(id)}: ${t}`);
  if (a.answers && typeof a.answers === "object") {
    questions.forEach((q, i) => {
      const e = a.answers[`q${i}`] ?? {};
      const chosen = [...(e.chosen ?? []).map(picker(q)), ...(e.other ? [e.other] : [])];
      answers[q.question] = `${chosen.join(", ")}${theirs([...optionNotes(q, e.notes), ...(i === 0 ? general : [])])}`;
    });
    return answers;
  }
  if (questions.length === 1) {
    const q = questions[0];
    const pick = picker(q);
    let value;
    if (Array.isArray(a.choices)) value = [...a.choices.map(pick), ...(a.other ? [a.other] : [])].join(", ");
    else value = a.choice === "other" ? a.other : pick(a.choice);
    answers[q.question] = `${value}${theirs([...optionNotes(q, a.notes), ...general])}`;
    return answers;
  }
  questions.forEach((q, i) => {
    const v = a[`q${i}`];
    answers[q.question] = `${Array.isArray(v) ? v.join(", ") : v}${i === 0 ? theirs(general) : ""}`;
  });
  return answers;
}

/** "⡏⢙ prtl  Answered on iPhone at 11:44 · A, Centered message": the line Claude Code shows under the tool call. */
function answeredWhere(env) {
  const at = clockOf(env?.answered?.at);
  return `${env?.answered?.on ? ` on ${env.answered.on}` : ""}${at ? ` at ${at}` : ""}`;
}

function questionLine(questions, env) {
  const a = env.answer ?? {};
  if (a.answers) {
    const n = Object.keys(a.answers).length;
    return `${SIGN}Answered${answeredWhere(env)} · ${n} ${n === 1 ? "answer" : "answers"}`;
  }
  const q = questions[0];
  const ids = Array.isArray(a.choices) ? a.choices : a.choice !== undefined ? [a.choice] : [];
  const picked = ids.filter((id) => id !== "other").map((id) => {
    const j = Number(String(id).slice(1));
    return q?.options?.[j] ? `${letterOf(j)}, ${q.options[j].label}` : id;
  });
  if (a.other) picked.push(a.other);
  return `${SIGN}Answered${answeredWhere(env)}${questions.length === 1 && picked.length ? ` · ${picked.join("; ")}` : ""}`;
}

const ALWAYS_ALLOW = "Always allow {rule} in {project}"; // copy key always_allow

/** One rule the way settings files write it: Bash(npm test), or just Edit. */
const ruleText = (r) => (r?.ruleContent ? `${r.toolName}(${r.ruleContent})` : String(r?.toolName ?? ""));

/** Tells Prtl about a rule added with "always allow", so Agents can list it with Remove. Never throws. */
async function postRules(cfg, input, suggestion) {
  for (const r of suggestion.rules ?? []) {
    const rule = ruleText(r);
    if (!rule) continue;
    await http(cfg, "POST", "/v1/macs/rules", { cwd: input.cwd ?? "", project: projectOf(input.cwd) ?? null, rule, destination: "localSettings" }, { timeoutMs: 4000 }).catch((e) => log("rule post error", e.message));
  }
}

/** The "always allow" rule Claude Code offers for this prompt, if any. */
function ruleSuggestion(input) {
  return (input.permission_suggestions ?? []).find((s) => s?.type === "addRules" && Array.isArray(s.rules) && s.rules.length);
}

/** A permission prompt as a page: Prtl's own facts (tool, command, folder, Mac), then Claude's reason. */
function permissionAsk(input, m, meta = LEGACY_META) {
  const tool = input.tool_name ?? "a tool";
  const ti = input.tool_input ?? {};
  const suggestion = ruleSuggestion(input);
  const rule = suggestion ? suggestion.rules.map((r) => r.ruleContent ?? r.toolName).join(", ") : undefined;
  const folderName = projectOf(input.cwd);
  const command = typeof ti.command === "string" ? ti.command : undefined;
  const target = ti.file_path ?? ti.path ?? ti.url ?? ti.notebook_path;
  const summaryInput = command ? undefined : target ? String(target) : JSON.stringify(ti).slice(0, 300);
  const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const title = command ? `Run ${short(command.split("\n")[0], 60)}?` : `Use ${tool}${target ? ` on ${basename(String(target))}` : ""}?`;
  // D3: a file edit can't be judged blind, so the page carries it as a diff (summary and flags first, code folded).
  const diff = has(meta, "decide") ? editDiff(tool, ti, input.cwd) : null;
  return {
    title,
    summary: typeof ti.description === "string" ? ti.description : undefined,
    ...(diff ? { artifacts: [{ kind: "diff", name: `${basename(String(target))}.diff`, content: diff }] } : {}),
    answer: {
      preset: "permission",
      permission: {
        tool,
        command,
        input_summary: summaryInput,
        folder: home(input.cwd),
        machine: m.machine,
        rule,
        // The button's words (copy `always_allow`), worded here because the plugin has no copy table.
        ...(rule ? { rule_label: ALWAYS_ALLOW.replace("{rule}", rule).replace("{project}", folderName ?? "this folder") } : {}),
        rules_note: "No allow rule matches, so Claude Code asks",
      },
    },
    route: { kind: "hook" },
    priority: "normal",
    expires_in: `${waitSeconds(m)}s`,
    if_unanswered: "terminal",
    context: contextFor(input, "PermissionRequest", m.machine),
  };
}

// ───────────────────────────── file edits as diffs (D3) ─────────────────────────────

const DIFF_MAX_BYTES = 200_000;

/** Line-level edit script between two texts: [" "|"-"|"+", line][]. Common ends are trimmed; the middle is an LCS. */
function diffLines(a, b) {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const mid = [];
  if (A.length * B.length > 4_000_000) {
    for (const l of A) mid.push(["-", l]);
    for (const l of B) mid.push(["+", l]);
  } else {
    const n = A.length;
    const m = B.length;
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && A[i] === B[j]) (mid.push([" ", A[i]]), i++, j++);
      else if (i < n && (j === m || L[i + 1][j] >= L[i][j + 1])) (mid.push(["-", A[i]]), i++);
      else (mid.push(["+", B[j]]), j++);
    }
  }
  return [...a.slice(0, pre).map((l) => [" ", l]), ...mid, ...a.slice(a.length - suf).map((l) => [" ", l])];
}

/** A git-style unified diff of one file (null before = a new file), three lines of context. Pure. */
function unifiedDiff(path, before, after, context = 3) {
  const split = (t) => (t === "" ? [] : t.replace(/\n$/, "").split("\n"));
  const ops = diffLines(before === null ? [] : split(before), split(after));
  const head = [`diff --git a/${path} b/${path}`, ...(before === null ? ["new file mode 100644", "--- /dev/null"] : [`--- a/${path}`]), `+++ b/${path}`];
  const hunks = [];
  let k = 0;
  let oldLine = 1;
  let newLine = 1;
  const pos = ops.map((op) => {
    const p = [oldLine, newLine];
    if (op[0] !== "+") oldLine++;
    if (op[0] !== "-") newLine++;
    return p;
  });
  while (k < ops.length) {
    if (ops[k][0] === " ") {
      k++;
      continue;
    }
    let start = Math.max(0, k - context);
    let end = k;
    // Extend while the next change is within 2×context lines.
    for (;;) {
      while (end < ops.length && ops[end][0] !== " ") end++;
      let next = end;
      while (next < ops.length && ops[next][0] === " ") next++;
      if (next < ops.length && next - end <= context * 2) end = next;
      else break;
    }
    const stop = Math.min(ops.length, end + context);
    const slice = ops.slice(start, stop);
    const [o0, n0] = pos[start];
    const oldCount = slice.filter((x) => x[0] !== "+").length;
    const newCount = slice.filter((x) => x[0] !== "-").length;
    hunks.push(`@@ -${oldCount ? o0 : o0 - 1},${oldCount} +${newCount ? n0 : n0 - 1},${newCount} @@`, ...slice.map(([t, l]) => `${t}${l}`));
    k = stop;
  }
  if (!hunks.length) return null;
  const text = [...head, ...hunks].join("\n") + "\n";
  return text.length > DIFF_MAX_BYTES ? `${text.slice(0, DIFF_MAX_BYTES)}\n` : text;
}

/** The edit a permission prompt is about, as a diff: Edit, MultiEdit and Write; null for anything else. */
function editDiff(tool, ti, cwd, read = (p) => readFileSync(p, "utf8")) {
  const file = typeof ti?.file_path === "string" ? ti.file_path : null;
  if (!file || !["Edit", "MultiEdit", "Write"].includes(tool)) return null;
  const rel = cwd && file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file.replace(/^\//, "");
  let current = null;
  try {
    current = read(file);
  } catch {}
  const apply = (text, e) => {
    const from = String(e?.old_string ?? "");
    const to = String(e?.new_string ?? "");
    if (text === null || !from || !text.includes(from)) return null;
    return e.replace_all ? text.split(from).join(to) : text.slice(0, text.indexOf(from)) + to + text.slice(text.indexOf(from) + from.length);
  };
  try {
    if (tool === "Write") return typeof ti.content === "string" ? unifiedDiff(rel, current, ti.content) : null;
    const edits = tool === "Edit" ? [ti] : Array.isArray(ti.edits) ? ti.edits : [];
    let next = current;
    for (const e of edits) next = next === null ? null : apply(next, e);
    if (next !== null) return unifiedDiff(rel, current, next);
    // The file isn't readable or the text moved: show the edits on their own.
    const parts = edits.map((e) => unifiedDiff(rel, String(e?.old_string ?? ""), String(e?.new_string ?? "")));
    const body = parts.filter(Boolean).map((d, i) => (i === 0 ? d : d.split("\n").slice(3).join("\n")));
    return body.length ? body.join("") : null;
  } catch {
    return null;
  }
}

/** The plan page for ExitPlanMode (title "Plan: <first line>", the plan as markdown). */
function planAsk(input, m) {
  const plan = String(input.tool_input?.plan ?? "").trim();
  const first = (plan.split("\n").find((l) => l.trim()) ?? "").replace(/^[#>*\-\s]+/, "").trim() || "ready to build";
  return {
    title: `Plan: ${first.length > 80 ? `${first.slice(0, 79)}…` : first}`,
    summary: PLAN_NOTE,
    artifacts: [{ kind: "markdown", name: "plan.md", content: (plan || "(Claude sent no plan text)").slice(0, 200_000) }],
    answer: { preset: "approve", approve_label: "Approve plan", deny_label: "Change it" },
    route: { kind: "hook" },
    priority: "normal",
    expires_in: `${waitSeconds(m)}s`,
    if_unanswered: "skip",
    context: contextFor(input, "ExitPlanMode", m.machine),
  };
}
const PLAN_NOTE = "Nothing is edited until you approve"; // copy plan_note

/** What the PermissionRequest hook prints for an answered plan page (null: nothing, the terminal prompt stays). */
function planReply(env) {
  const d = env?.answer?.decision;
  const where = answeredWhere(env);
  if (d === "approve")
    return {
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] } },
      systemMessage: `${SIGN}Plan approved${where}`,
    };
  if (d === "deny" || d === "revise")
    return {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: env.note ? `The owner wants changes to the plan (their words): ${env.note}` : "The owner wants changes to the plan. They gave no details: ask what to change." },
      },
      systemMessage: `${SIGN}Asked for changes to the plan${where}`,
    };
  return null;
}

/** ExitPlanMode: the plan goes to the chat as a `plan` event and to the phone as an approve page. */
async function planFirst(cfg, input, m) {
  const meta = await serverMeta(cfg);
  noteAsked(input.session_id);
  const ask = planAsk(input, m);
  let posted = false;
  const post = (ask_id) => {
    posted = true;
    return RUN ? runEvent(cfg, { kind: "plan", text: String(input.tool_input?.plan ?? "").slice(0, 60_000), data: { ask_id } }) : undefined;
  };
  let env;
  try {
    env = await askAndWait(cfg, ask, waitSeconds(m), meta, { onCreated: (c) => post(c.ask_id ?? null) });
  } finally {
    if (!posted) await post(null);
  }
  if (!env || env.status !== "answered") {
    if (RUN)
      out({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: "The owner hasn't approved the plan in Prtl yet, so nothing may be edited. Stop here and say in your final summary that the plan is waiting for their approval." },
        },
      });
    return;
  }
  const reply = planReply(env);
  if (reply) out(reply);
}

/** What the PermissionRequest hook prints for an answered page (null: nothing, the terminal prompt stays). */
function permissionReply(env, suggestion) {
  const d = env?.answer?.decision;
  const where = answeredWhere(env);
  if (d === "approve") return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } }, systemMessage: `${SIGN}Allowed once${where}` };
  if (d === "always" && suggestion)
    return {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow", updatedPermissions: [{ ...suggestion, behavior: "allow", destination: "localSettings" }] },
      },
      systemMessage: `${SIGN}Always allowed: ${suggestion.rules.map((r) => r.ruleContent ?? r.toolName).join(", ")} ·${where}`.replace(/ ·$/, ""),
    };
  if (d === "deny")
    return {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: env.note ? `Denied from Prtl. The user's note (their words): ${env.note}` : "Denied from Prtl by the user." },
      },
      systemMessage: `${SIGN}Denied${where}`,
    };
  return null;
}

/** Nobody answered in time (or it was taken back): one transcript line, and the terminal carries on. */
function wentBack(env) {
  if (env?.status === "answered") return;
  out({ systemMessage: `${SIGN}Went back to the terminal at ${clockOf(new Date().toISOString())}. Nothing was sent.` });
}

/** A "Keep going?" page by its title: you can reply to it, but nothing waits for that, so it isn't waiting on you. */
const CHECK_IN = /^Claude finished( in .+)?\. Keep going\?$/;

/** "Keep going?" when Claude finishes; a long last message becomes a markdown block. */
/** `said`: the transcript's name for the words it shows. */
function stopAsk(input, m, said = null) {
  const last = String(input.last_assistant_message ?? "").trim();
  const project = projectOf(input.cwd);
  const long = last.length > 600;
  return {
    title: `Claude finished${project ? ` in ${project}` : ""}. Keep going?`,
    summary: long ? `${last.slice(0, 400)}…` : last || undefined,
    artifacts: long ? [{ kind: "markdown", name: "claude-said.md", content: last.slice(0, 200_000) }] : [],
    answer: { preset: "text" },
    route: { kind: "hook" },
    expires_in: `${LONG_WAIT_S}s`,
    if_unanswered: "skip",
    context: { ...contextFor(input, "Stop", m.machine), ...(input.prompt_id ? { turn: input.prompt_id } : {}), ...(said ? { said } : {}) },
  };
}

const STOP_WORDS = /^(stop|stop here|done|that'?s all|no|nope|that'?s it)[.!]?$/i;

/** A reply keeps Claude going; an empty reply or "Stop here" lets it stop (null). */
function stopReply(env) {
  if (!env || env.status !== "answered") return null;
  const text = String(env.answer?.text ?? "").trim();
  return !text || STOP_WORDS.test(text) ? null : repliedFrom(env);
}
/** Is there a question in it? (shared/src/questions.ts has the rule for more than that.) */
const asksSomething = (text) => /\?(?=[\s"'”’)*_]|$)/.test(text.replace(/```[\s\S]*?(```|$)/g, "").replace(/`[^`\n]*`/g, ""));
function repliedFrom(env) {
  const text = String(env.answer?.text ?? "").trim();
  return { decision: "block", reason: `The user replied from their phone (Prtl) and wants you to keep going. Their reply, in their own words: ${text}`, systemMessage: `${SIGN}Replied${answeredWhere(env)}` };
}

/** An MCP server's form (elicitation) as a Prtl form; null when there's nothing to ask. */
function elicitationAsk(input, m) {
  const schema = input.requested_schema;
  if (!schema || typeof schema !== "object") return null;
  return {
    title: String(input.message ?? "A tool needs some details").slice(0, 200),
    summary: `${input.mcp_server_name ?? "An MCP server"} asked Claude Code for this form.`,
    answer: { preset: "form", schema: { type: "object", ...schema } },
    route: { kind: "hook" },
    expires_in: `${hookWaitSeconds(m)}s`,
    if_unanswered: "terminal",
    context: contextFor(input, "Elicitation", m.machine),
  };
}

// ───────────────────────────── files: local paths become content and uploads ─────────────────────────────
// Screenshots, recordings, mocks and fonts never pass through Claude's context: an ask names them by `path` and the
// plugin reads or uploads each file once. Inside html, svg and canvas content, local images, videos and fonts become
// prtl:<ref> (frames have no network); http(s) resources get a warning because they won't load.

const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const VIDEO_TYPES = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm" };
const FONT_TYPES = { ".ttf": "font/ttf", ".otf": "font/otf" };
const UPLOAD_TYPES = { ...IMAGE_TYPES, ...VIDEO_TYPES, ...FONT_TYPES };
const KIND_BY_EXT = { ".svg": "svg", ".html": "html", ".htm": "html", ".md": "markdown", ".markdown": "markdown", ".diff": "diff", ".patch": "diff", ".json": "json", ".csv": "table" };
const ASSET_KINDS = new Set(["html", "svg", "canvas"]);
const isRef = (v) => typeof v === "string" && /^(blob_[A-Za-z0-9]+|(prtl|portal):.+)$/.test(v); // legacy-name: files saved before the rename
const uploadKind = (mime) => (mime.startsWith("image/") ? "image" : mime.startsWith("video/") ? "video" : "font");
const sizeText = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1000))} KB`);

/** A file problem, worded for the person: what's wrong and what to do. */
class FileProblem extends Error {}

function tooBig(display, bytes, limit, mime) {
  const kind = uploadKind(mime);
  if (kind === "font") return new FileProblem(`${display} is ${sizeText(bytes)}; Prtl takes fonts up to ${sizeText(limit)}.`);
  const fix = kind === "video" ? "Trim the recording, or send its poster as an image." : "Send a smaller image (a PNG at 1x, or a JPEG).";
  return new FileProblem(`${display} is ${sizeText(bytes)}; Prtl takes files up to ${sizeText(limit)}. ${fix}`);
}

/**
 * Resolves every local file an ask names, uploading each once per ask (same absolute path, same ref):
 * artifacts[].path (images and videos upload; html, svg, canvas, markdown, diff, json, table and csv are read as text),
 * poster and fallback given as paths, Look fonts {name, path}, and local src/poster/href/url() targets inside html, svg
 * and canvas content. Paths resolve against `bases` in order (the ask file's folder, then the working folder).
 *
 * opts: { bases, upload: async ({abs, mime, bytes, display}) => ref, meta, fs: {read, size, exists} }
 * Returns { ask, files: [{file, kind, bytes, ref?, extras: []}], warnings: [] }. Throws FileProblem.
 */
async function collectUploads(input, opts) {
  const ask = structuredClone(input);
  const meta = opts.meta ?? LEGACY_META;
  const limits = meta.limits ?? LEGACY_META.limits;
  const fs = opts.fs ?? { read: (p) => readFileSync(p), size: (p) => statSync(p).size, exists: (p) => existsSync(p) && statSync(p).isFile() };
  const bases = (opts.bases?.length ? opts.bases : [process.cwd()]).filter(Boolean);
  const files = [];
  const warnings = [];
  const refs = new Map(); // absolute path → ref

  const find = (rel, first) => {
    const p = String(rel).replace(/^~(?=\/)/, homedir());
    const dirs = [first, ...bases].filter(Boolean);
    if (p.startsWith("/")) {
      if (fs.exists(p)) return p;
    } else for (const d of dirs) if (fs.exists(resolve(d, p))) return resolve(d, p);
    return null;
  };
  const mustFind = (rel, first) => {
    const abs = find(rel, first);
    if (!abs) throw new FileProblem(`Prtl couldn't find ${rel} (looked next to the ask file and in the working folder).`);
    return abs;
  };
  const upload = async (abs, display) => {
    if (refs.has(abs)) return refs.get(abs);
    const mime = UPLOAD_TYPES[extname(abs).toLowerCase()];
    if (!mime) throw new FileProblem(`${display}: Prtl uploads png, jpeg, gif, webp, mp4, mov, webm, ttf and otf files.`);
    const bytes = fs.size(abs);
    const limit = uploadKind(mime) === "font" ? limits.font_bytes : limits.blob_bytes;
    if (bytes > limit) throw tooBig(display, bytes, limit, mime);
    const ref = await opts.upload({ abs, mime, bytes, display });
    refs.set(abs, ref);
    return ref;
  };
  const uploadIfPath = async (value, display, first) => (typeof value === "string" && value && !isRef(value) ? upload(mustFind(value, first), value) : value);

  /** Uploads local resources inside html/svg/canvas and points them at prtl:<ref>. */
  const rewrite = async (html, display, first) => {
    const jobs = [];
    const local = (v) => !/^(https?:|\/\/|data:|prtl:|portal:|blob:|#|mailto:|tel:|javascript:|about:)/i.test(v.trim()) && v.trim() !== ""; // legacy-name
    const consider = (raw, where) => {
      const v = raw.trim();
      if (/^(https?:)?\/\//i.test(v)) {
        // A kept artifact's web files are copied in by the server, which says which it couldn't get.
        if (!opts.keep) warnings.push(`${display} loads ${v}: frames have no network, so it won't load`);
        return null;
      }
      if (!local(v)) return null;
      const clean = decodeURI(v.split(/[?#]/)[0]);
      const ext = extname(clean).toLowerCase();
      if (!UPLOAD_TYPES[ext]) {
        if (where !== "link-a") warnings.push(`${display} loads ${v}: frames can't load other files, so inline it`);
        return null;
      }
      const abs = find(clean, first);
      if (!abs) {
        warnings.push(`${display} loads ${v}, which isn't on this Mac: it won't load`);
        return null;
      }
      return abs;
    };
    // Attributes, tag by tag: src and poster anywhere, href on <link> and on <image>/<use> in svg (images only on <a>).
    const tagRe = /<([a-zA-Z][\w:-]*)(\s[^<>]*?)?(\/?)>/g;
    const attrRe = /(\s)((?:xlink:)?href|src|poster)(\s*=\s*)("([^"]*)"|'([^']*)')/gi;
    for (const t of html.matchAll(tagRe)) {
      const tag = t[1].toLowerCase();
      for (const a of (t[2] ?? "").matchAll(attrRe)) {
        const name = a[2].toLowerCase();
        const value = a[5] ?? a[6] ?? "";
        const where = name.endsWith("href") && tag === "a" ? "link-a" : name;
        if (where === "link-a" && !IMAGE_TYPES[extname(value.split(/[?#]/)[0]).toLowerCase()]) continue;
        const abs = consider(value, where);
        if (abs) jobs.push({ value, abs });
      }
    }
    for (const m of html.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
      const abs = consider(m[2], "url");
      if (abs) jobs.push({ value: m[2], abs });
    }
    let out = html;
    for (const j of jobs) {
      const ref = await upload(j.abs, j.value);
      const esc = j.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`((?:src|poster|href)\\s*=\\s*["']|url\\(\\s*["']?)${esc}(?=["')\\s])`, "gi"), `$1prtl:${ref}`);
    }
    return { html: out, count: new Set(jobs.map((j) => j.abs)).size };
  };

  /**
   * For an artifact: the page's own stylesheets and scripts put inside it, so a page made of several files is kept
   * whole. A deferred script goes to the end, where it would have run.
   */
  const inlineLocal = async (html, first) => {
    const local = (tag, attr) => {
      const v = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
      const rel = (v?.[1] ?? v?.[2] ?? v?.[3] ?? "").trim();
      if (!rel || /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(rel)) return null;
      const abs = find(decodeURI(rel.split(/[?#]/)[0]), first);
      return abs && /^\.(css|m?js)$/i.test(extname(abs)) ? abs : null;
    };
    let count = 0;
    let out = "";
    let at = 0;
    let deferred = "";
    for (const m of html.matchAll(/<link\b[^>]*>|(<script\b[^>]*>)\s*<\/script>/gi)) {
      const script = m[1];
      if (!script && !/\brel\s*=\s*["']?[^"'>]*\bstylesheet\b/i.test(m[0])) continue;
      const abs = local(script ?? m[0], script ? "src" : "href");
      if (!abs) continue;
      count++;
      let put;
      const text = fs.read(abs).toString("utf8");
      if (script) {
        const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(script)?.[1];
        put = `<script${type ? ` type="${type}"` : ""}>\n${text.replace(/<\/script/gi, "<\\/script")}\n</script>`;
        if (/\sdefer\b/i.test(script) && type !== "module") {
          deferred += `${put}\n`;
          put = "";
        }
      } else {
        const css = await rewrite(text, basename(abs), dirname(abs)); // its pictures are next to it, not to the page
        put = `<style>\n${css.html.replace(/<\/style/gi, "<\\/style")}\n</style>`;
      }
      out += html.slice(at, m.index) + put;
      at = m.index + m[0].length;
    }
    out += html.slice(at);
    if (deferred) {
      const end = out.toLowerCase().lastIndexOf("</body>");
      out = end < 0 ? `${out}\n${deferred}` : out.slice(0, end) + deferred + out.slice(end);
    }
    return { html: out, count };
  };

  if (Array.isArray(ask.artifacts)) {
    for (let i = 0; i < ask.artifacts.length; i++) {
      const a = ask.artifacts[i];
      if (!a || typeof a !== "object") continue;
      const entry = { file: a.path ?? null, kind: a.kind, bytes: 0, extras: [] };
      let first = null;
      if (typeof a.path === "string") {
        const abs = mustFind(a.path);
        first = dirname(abs);
        const ext = extname(abs).toLowerCase();
        const kind = a.kind ?? (IMAGE_TYPES[ext] ? "image" : VIDEO_TYPES[ext] ? "video" : KIND_BY_EXT[ext]);
        if (!kind) throw new FileProblem(`${a.path}: say which kind of block it is (kind: "html", "markdown", …).`);
        const { path: _p, ...rest } = a;
        const next = { ...rest, kind, name: a.name ?? basename(abs) };
        entry.kind = kind;
        entry.bytes = fs.size(abs);
        if (kind === "image" || kind === "video") {
          if (kind === "image" && !IMAGE_TYPES[ext]) throw new FileProblem(`${a.path}: images must be png, jpeg, gif or webp.`);
          if (kind === "video" && !VIDEO_TYPES[ext]) throw new FileProblem(`${a.path}: recordings must be mp4, mov or webm.`);
          // An older server shows a video as its poster: don't send the recording itself.
          if (kind === "video" && !has(meta, "video")) entry.skipped = "not sent: this server shows its poster";
          else next.ref = await upload(abs, a.path);
          entry.ref = next.ref;
        } else {
          const text = fs.read(abs).toString("utf8");
          try {
            if (kind === "json") next.content = JSON.parse(text);
            else if (kind === "table") next.content = ext === ".csv" ? parseCsv(text) : JSON.parse(text);
            else next.content = text;
          } catch (e) {
            throw new FileProblem(`${a.path} isn't valid JSON: ${e.message}`);
          }
        }
        ask.artifacts[i] = next;
      }
      const b = ask.artifacts[i];
      if (b.kind === "video" && b.poster) {
        b.poster = await uploadIfPath(b.poster, b.name, first);
        entry.extras.push("its poster");
      }
      if (b.kind === "canvas" && b.fallback) {
        b.fallback = await uploadIfPath(b.fallback, b.name, first);
        entry.extras.push("its fallback image");
      }
      if (ASSET_KINDS.has(b.kind) && typeof b.content === "string" && !(b.kind === "canvas" && !has(meta, "canvas"))) {
        const own = opts.keep && b.kind !== "svg" ? await inlineLocal(b.content, first) : { html: b.content, count: 0 };
        const r = await rewrite(own.html, b.name ?? a.path, first);
        b.content = r.html;
        const uses = own.count + r.count;
        if (uses) entry.extras.push(`${uses} ${uses === 1 ? "file" : "files"} it uses`);
      }
      if (entry.file || entry.extras.length) files.push(entry);
    }
  }
  // Look fonts given by path: {name, path} → {name, ref}. An older server has no Looks, so nothing to send.
  for (const key of ["theme", "project_theme"]) {
    const font = ask[key]?.font;
    if (!font || typeof font !== "object") continue;
    for (const role of ["text", "display", "mono"]) {
      const spec = font[role];
      if (!spec || typeof spec.path !== "string") continue;
      const { path: fp, ...rest } = spec;
      if (!has(meta, "looks") && !has(meta, "fonts")) {
        font[role] = rest;
        continue;
      }
      const abs = mustFind(fp);
      font[role] = { ...rest, name: rest.name ?? basename(abs, extname(abs)), ref: await upload(abs, fp) };
      files.push({ file: fp, kind: "font", bytes: fs.size(abs), ref: font[role].ref, extras: [] });
    }
  }
  return { ask, files, warnings: [...new Set(warnings)] };
}

/** "Sending 4 files: quiet.png 412 KB, glow.mp4 3.1 MB with its poster, …" (null when nothing came from a file). */
function sendingLine(files) {
  const named = files.filter((f) => f.file);
  if (!named.length) return null;
  const and = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
  const items = named.map((f) => [basename(f.file), f.bytes ? sizeText(f.bytes) : null, f.extras.length ? `with ${and(f.extras)}` : null, f.skipped ? `(${f.skipped})` : null].filter(Boolean).join(" "));
  return `Sending ${named.length} ${named.length === 1 ? "file" : "files"}: ${items.join(", ")}`;
}

const blobUploader = (cfg) => async ({ abs, mime }) => (await http(cfg, "POST", "/v1/blobs", readFileSync(abs), { headers: { "content-type": mime }, timeoutMs: 120000 })).ref;

/** collectUploads with this Mac's files and the server's blob store. */
function resolveFiles(cfg, ask, meta, bases) {
  return collectUploads(ask, { bases, meta, upload: blobUploader(cfg) });
}

/**
 * save_artifact's arguments with this Mac's files in them: `path` becomes its kind and content (or its upload), and
 * what a page uses next to it goes along. Returns {args, files, warnings}.
 */
async function artifactArgs(cfg, args, meta, bases, upload = blobUploader(cfg)) {
  const { path, kind, content, ref, poster, fallback, ...rest } = args;
  const block = Object.fromEntries(Object.entries({ path, kind, content, ref, poster, fallback }).filter(([, v]) => v !== undefined));
  const { ask, files, warnings } = await collectUploads({ artifacts: [{ ...block, name: path ? basename(path) : (rest.title ?? "artifact") }] }, { bases, meta, keep: true, upload });
  const { name: _, ...out } = ask.artifacts[0];
  return { args: { ...rest, ...out }, files, warnings };
}

/** What a page or a doc calls itself, else its file's name: the title when none is given. */
function titleOf(args, path) {
  const text = typeof args.content === "string" ? args.content : "";
  const own = args.kind === "markdown" ? /^#{1,3}\s+(.+)$/m.exec(text)?.[1] : /<title[^>]*>([^<]+)<\/title>/i.exec(text)?.[1];
  const name = basename(path, extname(path)).replace(/[-_]+/g, " ").trim();
  return ((own ?? "").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim() || name.charAt(0).toUpperCase() + name.slice(1)).slice(0, 120);
}

/** prtl save <file>: keeps a file as an artifact (or, with --update, as the next version of one). */
async function prtlSave(cfg, argv) {
  const opt = {};
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(title|project|note|kind|description|update)$/.exec(argv[i]);
    if (m && argv[i + 1] !== undefined) opt[m[1]] = argv[++i];
    else if (argv[i] !== "--json") files.push(argv[i]);
  }
  if (files.length !== 1 || files[0].startsWith("-")) throw new Told("Usage: prtl save <file> [--title T] [--project P] [--note N] [--update <artifact or its link>]");
  const meta = await serverMeta(cfg);
  if (!has(meta, "artifacts")) throw new Told("This Prtl server doesn't keep artifacts yet. Update it, then try again.");
  const tool = async (name, args) => {
    const r = await http(cfg, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...(RUN ? { _meta: { "live.chance.prtl/run": RUN } } : {}) } }, { timeoutMs: 120000 });
    if (r.error || r.result?.isError) throw new Told(r.error?.message ?? r.result.content?.[0]?.text ?? "Prtl didn't accept that.");
    return r.result.structuredContent;
  };
  const { args, files: sent, warnings } = await artifactArgs(cfg, { path: files[0], kind: opt.kind, description: opt.description, project: opt.project, note: opt.note }, meta, [process.cwd()]);
  args.title = opt.title ?? titleOf(args, files[0]);
  args.cwd = process.cwd();
  if (opt.update) {
    const now = await tool("get_artifact", { artifact_id: opt.update });
    Object.assign(args, { artifact_id: now.artifact_id, base_version: now.latest_version, title: opt.title ?? now.title });
    delete args.project;
  }
  const line = sendingLine(sent);
  if (line && !PLAIN) note("dim", line);
  const saved = await tool("save_artifact", args);
  if (PLAIN) return console.log(JSON.stringify(saved, null, 2));
  for (const w of [...warnings, ...(saved.warnings ?? [])]) note("warn", w);
  say("prtl", `${saved.status === "unchanged" ? "Already kept" : saved.status === "updated" ? `Saved version ${saved.version}` : "Kept"}: ${args.title}`);
  console.log(saved.page_url);
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") row.push(cell), (cell = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  const [head, ...body] = rows.filter((r) => r.some((x) => x !== ""));
  return { columns: head, rows: body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""]))) };
}

// ───────────────────────────── MCP proxy ─────────────────────────────

// The proxy downgrades asks for an older server and remembers which, so await_answer and get_answer hand back the
// shape that was asked for. Entries go when their ask expires.
const DOWNGRADED = join(CONFIG_DIR, "downgraded.json");

function rememberDowngrade(askId, original, notes, expiresAt) {
  const now = Date.now();
  const all = readJson(DOWNGRADED) ?? {};
  for (const [k, v] of Object.entries(all)) if (!(v?.until > now)) delete all[k];
  const until = Date.parse(expiresAt ?? "") || now + 7 * 86_400_000;
  all[askId] = { answer: original.answer, notes, until: until + 86_400_000 };
  try {
    writeJson(DOWNGRADED, all);
  } catch {}
}
const downgradeOf = (askId) => {
  const e = askId ? readJson(DOWNGRADED)?.[askId] : null;
  return e && e.until > Date.now() ? e : null;
};

const NOT_PAIRED = "This Mac isn't paired. Run prtl pair and approve it on your phone.";

/** Replaces the JSON at the end of a tool result's text with `value`, keeping the human lines above it. */
function withJson(text, value) {
  const t = String(text ?? "");
  const i = t.search(/(^|\n)[{[]/);
  const head = i > 0 ? t.slice(0, i).trimEnd() : i === 0 ? "" : t.trimEnd();
  return `${head ? `${head}\n\n` : ""}${JSON.stringify(value, null, 2)}`;
}

/**
 * share_result's pictures and recordings: local paths upload here (their bytes never pass through the model).
 * `images` keeps the old shape ([{ref}]); a recording (mp4, mov) in `images`, and everything in `media`, goes to
 * `media: [{ref, caption?}]`. `cards`, `next_steps` and `changes` pass through untouched.
 */
async function uploadShareMedia(cfg, args) {
  const isVideo = (v) => {
    const f = typeof v === "string" ? v : (v?.path ?? "");
    return !!VIDEO_TYPES[extname(String(f).replace(/[?#].*$/, "")).toLowerCase()];
  };
  const images = Array.isArray(args.images) ? args.images : [];
  const media = Array.isArray(args.media) ? args.media : [];
  if (!images.length && !media.length) return;
  const rows = [...images.map((v) => ({ v, media: isVideo(v) })), ...media.map((v) => ({ v, media: true }))];
  const arts = rows.map(({ v }, n) => {
    const o = typeof v === "string" ? (isRef(v) ? { ref: v } : { path: v }) : { ...v };
    const video = isVideo(v);
    const { caption: _c, mime: _m, ...rest } = o;
    return { kind: video ? "video" : "image", name: `${video ? "video" : "image"}-${n + 1}`, ...rest };
  });
  const meta = await serverMeta(cfg);
  const { ask } = await resolveFiles(cfg, { artifacts: arts }, { ...meta, features: [...new Set([...(meta.features ?? []), "video"])] }, [process.cwd()]);
  const refs = ask.artifacts.map((a) => a.ref);
  const plainImages = [];
  const outMedia = [];
  rows.forEach((r, i) => {
    const caption = typeof r.v === "object" && typeof r.v?.caption === "string" ? r.v.caption : null;
    if (r.media) outMedia.push({ ref: refs[i], ...(caption ? { caption } : {}) });
    else plainImages.push({ ref: refs[i] });
  });
  if (images.length) args.images = plainImages;
  if (outMedia.length) args.media = outMedia;
  else delete args.media;
}

/** What a test or a command printed: text, whatever the file calls itself. */
const OUTPUT_FILE = /\.(txt|log|out)$/i;
const MAX_OUTPUT_BYTES = 1_000_000;

/** mark_outcome's proof: a local screenshot, recording or text file uploads here, like share_result's. */
async function uploadProof(cfg, args) {
  const proof = typeof args.proof === "string" && !isRef(args.proof) ? { path: args.proof } : args.proof;
  if (!proof?.path || proof.ref) return;
  if (OUTPUT_FILE.test(proof.path)) {
    const abs = resolve(process.cwd(), String(proof.path).replace(/^~(?=\/)/, homedir()));
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new FileProblem(`Prtl couldn't find ${proof.path} (looked in the working folder).`);
    const bytes = statSync(abs).size;
    if (bytes > MAX_OUTPUT_BYTES) throw new FileProblem(`${proof.path} is ${sizeText(bytes)}; Prtl takes text up to ${sizeText(MAX_OUTPUT_BYTES)}. Send only the part that shows it.`);
    args.proof = { ref: await blobUploader(cfg)({ abs, mime: "text/plain" }) };
    return;
  }
  const holder = { media: [{ path: proof.path }] };
  await uploadShareMedia(cfg, holder);
  args.proof = { ref: holder.media[0].ref };
}

/** offer_live: how to open it stays on this Mac (live.mjs); the server learns only what it is. */
async function keepLiveOffer(args) {
  const { checkOffer, dropOffer, saveOffer } = await import("./live.mjs");
  if (args.off === true) {
    dropOffer(RUN);
    for (const k of Object.keys(args)) if (k !== "off") delete args[k];
    return;
  }
  let offer;
  try {
    offer = checkOffer(args, process.cwd());
  } catch (e) {
    throw new FileProblem(e.message);
  }
  saveOffer(RUN, offer);
  for (const k of Object.keys(args)) if (k !== "kind" && k !== "title") delete args[k];
}

async function mcpProxy() {
  const cfg = loadConfig();
  detectRun(process.cwd());
  const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let protocolVersion;
  const fail = (id, text) => write({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } });
  /** POSTs one JSON-RPC message to the server's /mcp. Returns {status, json} or throws on the network. */
  const forward = async (msg) => {
    const pv = msg.params?._meta?.["io.modelcontextprotocol/protocolVersion"] ?? protocolVersion;
    const res = await fetch(`${cfg.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cfg.token}`,
        "x-prtl-client": CLIENT_HEADER,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(pv ? { "mcp-protocol-version": pv } : {}),
        ...(msg.method ? { "mcp-method": msg.method } : {}),
      },
      body: JSON.stringify(msg),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json };
  };
  const handle = async (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (!cfg) {
      if (!hasId) return;
      if (msg.method === "initialize")
        return write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "prtl", version: PLUGIN_VERSION }, instructions: NOT_PAIRED } });
      if (msg.method === "tools/list") return write({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
      return write({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: NOT_PAIRED } });
    }
    const call = msg.method === "tools/call" ? msg.params?.name : null;
    let original = null;
    let notes = [];
    let warnings = [];
    let idem = false;
    try {
      if (call === "upload" && typeof msg.params.arguments?.path === "string") {
        // A file on this Mac: upload it here, so its bytes never pass through the model.
        const meta = await serverMeta(cfg);
        const { ask, files } = await resolveFiles(cfg, { artifacts: [{ kind: undefined, name: msg.params.arguments.name, path: msg.params.arguments.path }] }, meta, [process.cwd()]);
        const a = ask.artifacts[0];
        const kind = a.kind === "video" ? "video" : "image";
        const ticket = { ref: a.ref, kind, bytes: files[0]?.bytes ?? 0, status: "ready", use: kind === "video" ? "A video block's ref (or its poster)" : "An image block's ref, an option's picture, a poster or fallback, or prtl:<ref> inside html" };
        if (!a.ref) throw new FileProblem(`${msg.params.arguments.path}: upload takes images and recordings; put text files straight into a block with path.`);
        if (hasId) write({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(ticket, null, 2) }], structuredContent: ticket } });
        return;
      }
      if (call === "set_project_icon") {
        // The folder it's working in says which project, unless it names one; a picture here goes up as a small PNG.
        const args = (msg.params.arguments ??= {});
        if (!args.project && !args.cwd) args.cwd = process.cwd();
        if (typeof args.path === "string") {
          const { iconPng } = await import("./project-icons.mjs");
          const file = resolve(process.cwd(), args.path.replace(/^~(?=\/)/, homedir()));
          if (!existsSync(file)) throw new FileProblem(`${args.path} isn't there.`);
          const png = await iconPng(file);
          if (!png) throw new FileProblem(`${args.path} can't be an icon: use a square picture (png, jpeg, svg, ico, icns, webp or .icon).`);
          args.ref = (await http(cfg, "POST", "/v1/blobs", png, { headers: { "content-type": "image/png" }, timeoutMs: 60000 })).ref;
          delete args.path;
        }
      }
      if (call === "save_artifact") {
        // The folder it's working in says which project; files here go along with the page.
        const args = (msg.params.arguments ??= {});
        const made = await artifactArgs(cfg, args, await serverMeta(cfg), [process.cwd()]);
        msg.params.arguments = { ...made.args, ...(made.args.project || made.args.cwd ? {} : { cwd: process.cwd() }) };
        warnings = made.warnings;
      }
      if (call === "ask" || call === "notify") {
        const args = (msg.params.arguments ??= {});
        const meta = await serverMeta(cfg);
        const single = args.artifact && !args.artifacts;
        const resolved = await resolveFiles(cfg, single ? { ...args, artifacts: [args.artifact] } : args, meta, [process.cwd()]);
        Object.assign(args, resolved.ask);
        if (single) {
          args.artifact = args.artifacts[0];
          delete args.artifacts;
        }
        warnings = resolved.warnings;
        if (call === "ask") args.context = { cwd: process.cwd(), project: projectOf(process.cwd()), ...(args.context ?? {}) };
        idem = has(meta, "idempotency");
        if (call === "ask") {
          original = structuredClone(args);
          const down = downgrade(args, meta);
          notes = down.notes;
          msg.params.arguments = down.ask;
        } else if (Array.isArray(args.artifacts) && !has(meta, "notify_artifacts")) {
          const down = downgrade({ artifacts: args.artifacts }, meta);
          notes = down.notes;
          const [first, ...rest] = down.ask.artifacts;
          delete args.artifacts;
          if (first && !args.artifact) args.artifact = first;
          if (rest.length) notes.push(`${rest.length} more ${rest.length === 1 ? "block" : "blocks"} left out (this server takes one on an FYI page)`);
        }
        if (idem && !msg.params.arguments.idempotency_key) msg.params.arguments.idempotency_key = randomKey();
        if (!idem) delete msg.params.arguments.idempotency_key;
      }
    } catch (e) {
      if (hasId) fail(msg.id, e instanceof FileProblem ? e.message : `Prtl couldn't read a file: ${e.message}`);
      return;
    }
    // Which tools there are depends on it too: a project's coordinator has its own.
    if (RUN && msg.method === "tools/list") msg.params = { ...(msg.params ?? {}), _meta: { ...(msg.params?._meta ?? {}), "live.chance.prtl/run": RUN } };
    if (RUN && msg.method === "tools/call" && msg.params) {
      // Tools like share_result need to know which Prtl request this session is.
      msg.params._meta = { ...(msg.params._meta ?? {}), "live.chance.prtl/run": RUN };
      const tool = msg.params.name;
      if (["share_result", "mark_outcome", "offer_live"].includes(tool)) {
        const args = (msg.params.arguments ??= {});
        try {
          if (tool === "share_result") await uploadShareMedia(cfg, args);
          else if (tool === "mark_outcome") await uploadProof(cfg, args);
          else await keepLiveOffer(args);
        } catch (e) {
          if (hasId) fail(msg.id, e instanceof FileProblem ? e.message : `Prtl couldn't read a file: ${e.message}`);
          return;
        }
      }
    }
    if (msg.method === "initialize") protocolVersion = msg.params?.protocolVersion;
    let res;
    const waits = call === "await_answer";
    const waiting = (open) => noteAsk(CONFIG_DIR, claudeSession(), open, msg.params.arguments?.ask_id);
    try {
      try {
        if (waits) waiting(true);
        res = await forward(msg);
      } catch (e) {
        if (!(idem && (call === "ask" || call === "notify"))) throw e;
        log("mcp retry", call, String(e.message ?? e)); // the same idempotency_key: never a second page
        res = await forward(msg);
      }
    } catch (e) {
      if (waits) waiting(false);
      if (hasId) write({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: `Can't reach your Prtl server at ${hostOf(cfg.url)}. Check the address, then try again. (${e.message})` } });
      return;
    }
    if (waits) waiting(res.json?.result?.structuredContent?.status === "open");
    if (res.status === 202 || !hasId) return;
    const reply = res.json;
    if (!reply || typeof reply !== "object") return write({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: `Prtl server replied ${res.status}` } });
    const result = reply.result;
    const said = result?.isError ? null : result?.structuredContent;
    if (call === "ask" && said?.ask_id) noteSent(CONFIG_DIR, said.ask_id, original?.context?.project);
    if (said && ["ask", "await_answer", "get_answer", "list_answers"].includes(call)) notePickedUp(CONFIG_DIR, said.answers ?? [said]);
    if (result && !result.isError && (call === "ask" || call === "notify") && notes.length) {
      const sc = result.structuredContent;
      if (call === "ask" && sc?.ask_id) rememberDowngrade(sc.ask_id, original, notes, sc.expires_at);
      if (sc && typeof sc === "object") sc.downgraded = notes;
      result.content = [...(result.content ?? []), { type: "text", text: downgradeLine(cfg, notes) }];
    }
    if (result && !result.isError && warnings.length) result.content = [...(result.content ?? []), { type: "text", text: `Heads up: ${warnings.join("; ")}.` }];
    if (result && !result.isError && (call === "await_answer" || call === "get_answer")) {
      const entry = downgradeOf(msg.params?.arguments?.ask_id);
      const sc = result.structuredContent;
      if (entry && sc && typeof sc === "object") {
        result.structuredContent = restoreAnswer({ answer: entry.answer }, sc, entry.notes);
        if (Array.isArray(result.content) && result.content[0]?.type === "text") result.content[0] = { type: "text", text: withJson(result.content[0].text, result.structuredContent) };
      }
    }
    write(reply);
  };
  const inflight = new Set();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const p = handle(line).finally(() => inflight.delete(p));
    inflight.add(p);
  });
  await new Promise((r) => rl.on("close", r));
  await Promise.allSettled([...inflight]);
}

// ───────────────────────────── terminal ─────────────────────────────
// Prtl's own lines keep the terminal's foreground. Bright blue (SGR 94) is the answer and nothing else, secondary words
// are dim (2), a name that leads a row is bold (1), warnings are yellow (33) and errors red (31). NO_COLOR, TERM=dumb, a
// pipe or --json prints plain text.

const SGR = { answer: 94, strong: 1, dim: 2, warn: 33, bad: 31 };
let PLAIN = false;
const colored = (stream) => !PLAIN && !!stream.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb";
const paint = (stream, role, text) => (SGR[role] && colored(stream) ? `\x1b[${SGR[role]}m${text}\x1b[0m` : text);
const styled = (role, text) => paint(process.stdout, role, text);
/** How to draw on this terminal: a pipe has no width, so nothing is cut short for it. */
const screen = () => ({ width: process.stdout.columns || Infinity, paint: styled });
const say = (role, text) => console.log(styled(role, text));
const note = (role, text) => console.error(paint(process.stderr, role, text));

/** An error whose message is already worded for the person: printed as is, in red, exit 1. */
class Told extends Error {}

/** What the server says (401 token_expired) when this Mac's token went unused for 90 days. */
const TOKEN_EXPIRED = "This Mac's sign-in ended after 90 days unused. Run prtl pair.";
const UNREACHABLE = "Can't reach your Prtl server. Check the address, then try again.";

/** Turns a failed request into the design system's words. */
function told(e, what = "") {
  if (e instanceof Told || e instanceof FileProblem) return e;
  if (!(e instanceof PrtlError)) return new Told(UNREACHABLE);
  if (e.status === 401 && e.body?.error?.code === "token_expired") return new Told(TOKEN_EXPIRED);
  if (e.status === 401) return new Told("Prtl doesn't know this Mac any more. Run prtl pair to pair it again.");
  const errors = e.body?.error?.errors;
  if (Array.isArray(errors) && errors.length) {
    const list = errors.map((x) => `${x.path || "/"} ${String(x.message ?? "").replace(/^\S+ /, (w) => (x.path && x.path.endsWith(`/${w.trim()}`) ? "" : w))}`.trim());
    return new Told(`Prtl refused the ${what || "page"}: ${list.join("; ")}. Fix ${errors.length === 1 ? "that field" : "those fields"} and send it again.`);
  }
  const hint = e.body?.error?.hint;
  if (e.status >= 500 && !hint) return new Told(`Your Prtl server had a problem (${e.status}). Try again in a minute.`);
  // A message can end in the hint already ("Prtl paused this agent. Take your default and carry on.").
  return new Told(!hint || e.message.includes(hint) ? e.message : `${e.message.replace(/\.$/, "")}. ${hint}`);
}

// ───────────────────────────── projects ─────────────────────────────

/**
 * The project a folder belongs to: the main checkout's folder name, so a worktree (prtl-wt/03-agent,
 * .claude/worktrees/x) shares its repo's Look and catch-up. Cached per folder; outside git, the folder's own name.
 */
function projectOf(cwd) {
  if (!cwd) return undefined;
  const cached = readState().projects?.[cwd];
  if (cached) return cached;
  let name = basename(cwd);
  try {
    const out = execFileSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] })
      .trim()
      .split("\n");
    const common = out[0];
    if (common && basename(common) === ".git") name = basename(dirname(common));
    else if (common && /\.git$/.test(common)) name = basename(common, ".git");
    else if (out[1]) name = basename(out[1]);
  } catch {}
  const projects = readState().projects ?? {};
  const keys = Object.keys(projects);
  if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete projects[k];
  patchState({ projects: { ...projects, [cwd]: name } });
  return name;
}

// ───────────────────────────── pairing ─────────────────────────────

/** Reads `[url] <code> [name…]`; the code may be 123456, 123 456 or 123-456. Pure. */
function parsePairArgs(args) {
  const rest = [...args];
  let url = null;
  const isCode = (t) => /^\d{3}[-\s]?\d{3}$/.test(t ?? "");
  const isHalf = (t) => /^\d{3}$/.test(t ?? "");
  if (rest.length && !isCode(rest[0]) && !isHalf(rest[0]) && /[.:/]|^localhost$/i.test(rest[0])) url = rest.shift();
  let code = null;
  if (isCode(rest[0])) code = rest.shift().replace(/\D/g, "");
  else if (isHalf(rest[0]) && isHalf(rest[1])) code = rest.shift() + rest.shift();
  const name = rest.join(" ").trim() || null;
  if (url) {
    url = url.replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(url)) url = `${/^(localhost|127\.|\[?::1\]?)/i.test(url) ? "http" : "https"}://${url}`;
  }
  return { url, code, name };
}

async function pair(args) {
  const flags = args.filter((a) => a === "--start" || a === "--wait");
  const parsed = parsePairArgs(args.filter((a) => !a.startsWith("--")));
  const existing = loadConfig();
  const url = atNewAddress(parsed.url ?? process.env.PRTL_URL ?? existing?.url ?? DEFAULT_SERVER);
  // A saved sign-in that still works is never replaced by accident. One the server refuses (it ended after 90 days
  // unused, or the Mac was removed in Prtl) is: pairing again is exactly what the message told them to do.
  const alreadyPaired = async () => {
    if (!existing?.token || process.env.PRTL_TOKEN) return;
    const ended = await http(existing, "GET", "/v1/me", undefined, { timeoutMs: 5000 }).then(
      () => false,
      (e) => e instanceof PrtlError && e.status === 401,
    );
    if (!ended)
      throw new Told(`This Mac is already paired as ${existing.machine ?? "this Mac"} with ${hostOf(existing.url)}. To pair it again, run prtl unpair first.`);
  };
  if (!parsed.code) {
    if (flags.includes("--wait")) return pairWait();
    await alreadyPaired();
    return pairByApproval(url, parsed.name ?? hostname().replace(/\.local$/, ""), { startOnly: flags.includes("--start") });
  }
  await alreadyPaired();
  const machine = parsed.name ?? hostname().replace(/\.local$/, "");
  let res;
  try {
    res = await fetch(`${url}/v1/pair`, { method: "POST", headers: { "content-type": "application/json", "x-prtl-client": CLIENT_HEADER }, body: JSON.stringify({ code: parsed.code, name: machine }) });
  } catch {
    throw new Told(UNREACHABLE);
  }
  const json = await res.json().catch(() => null);
  // Too many wrong codes says how long to wait; anything else in 4xx is a wrong or used-up code.
  if (res.status === 429 && json?.error?.message) throw new Told(json.error.message);
  if (res.status >= 400 && res.status < 500) throw new Told("That code is wrong or has expired. Make a new one in Prtl: Pair a Mac.");
  if (!res.ok || !json?.token) throw new Told(UNREACHABLE);
  saveConfig({ url, token: json.token, machine: json.agent?.machine ?? machine });
  sayPaired(json.agent?.machine ?? machine, hostOf(url), OWNS_LAUNCHD && agentRunning());
}

// Pairing by approval (the device flow): the Mac asks for a request, shows its QR code and word code, and polls until
// the person approves it on the phone. A request lives 10 minutes.
const PAIR_PENDING = join(CONFIG_DIR, "pair-pending.json");
const PAIR_MAX_WAIT_S = 600;

async function pairPost(url, path, body) {
  try {
    return await http({ url }, "POST", path, body, { timeoutMs: 10000 });
  } catch (e) {
    if (e instanceof PrtlError && e.status === 404 && path === "/v1/pair/start") throw new Told("This Prtl server can't pair by approval yet. Pair with a 6-digit code instead: prtl pair <code>");
    if (e instanceof PrtlError && (e.status === 429 || e.status < 500)) throw new Told(e.message);
    throw e;
  }
}

/** The QR code (drawn in colour on a terminal), the word code as the fallback, and the link. Pure but for the QR's colours. */
async function pairScreen(start, { color }) {
  const { renderQr } = await import("./qr.mjs");
  const link = start.verification_uri_complete ?? start.verification_uri;
  return [...renderQr(link, { color }), "", `Or type ${start.user_code} in Prtl: Settings → Agents → Pair a Mac`, link];
}

async function pairByApproval(url, machine, { startOnly }) {
  const start = await pairPost(url, "/v1/pair/start", { machine }).catch((e) => {
    throw told(e);
  });
  if (!start?.device_code || !start.user_code) throw new Told(UNREACHABLE);
  const expiresS = Math.min(Number(start.expires_in) || PAIR_MAX_WAIT_S, PAIR_MAX_WAIT_S);
  // A person at a terminal, unless the installer already told them what to do. A pipe starts with the code to scan.
  if (process.stdout.isTTY && !startOnly && !process.env.PRTL_INSTALLER) {
    const { head } = await import("./terminal.mjs");
    const words = [`${styled("strong", "prtl")}  Pair ${machine}`, styled("dim", "Scan this with your phone, then approve it"), styled("dim", hostOf(url))];
    console.log(["", ...head("waiting", words, screen()), ""].join("\n"));
  }
  for (const line of await pairScreen(start, { color: colored(process.stdout) })) console.log(line);
  const pending = { url, device_code: start.device_code, machine, user_code: start.user_code, interval: start.interval ?? 3, expires_at: Date.now() + expiresS * 1000 };
  if (startOnly) {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(PAIR_PENDING, JSON.stringify(pending), { mode: 0o600 });
    return;
  }
  say("dim", "Waiting for you to approve it on your phone. Ctrl-C to stop.");
  await pairPoll(pending);
}

/** `prtl pair --wait`: polls the request `--start` saved, until it's approved, denied or expired. */
async function pairWait() {
  const pending = readJson(PAIR_PENDING);
  if (!pending?.device_code) throw new Told("No pairing is waiting. Run prtl pair --start first.");
  await pairPoll(pending);
}

/** Polls until the request is approved (the token is saved as the 6-digit pairing saves it), denied or expired. */
async function pairPoll(pending) {
  const stop = () => {
    console.log("Stopped. Nothing was paired.");
    process.exit(130);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const every = Number(process.env.PRTL_PAIR_INTERVAL_MS) || Math.min(Math.max(Number(pending.interval) || 3, 1), 30) * 1000;
  let failures = 0;
  try {
    while (Date.now() < pending.expires_at) {
      await new Promise((r) => setTimeout(r, every));
      let r;
      try {
        r = await pairPost(pending.url, "/v1/pair/poll", { device_code: pending.device_code });
        failures = 0;
      } catch (e) {
        if (e instanceof Told) {
          rmSync(PAIR_PENDING, { force: true });
          throw e;
        }
        if (++failures >= 5) throw new Told(UNREACHABLE); // the request stays saved: --wait can try again
        continue;
      }
      if (r?.status === "approved" && r.token) {
        saveConfig({ url: pending.url, token: r.token, machine: r.agent?.machine ?? pending.machine });
        rmSync(PAIR_PENDING, { force: true });
        sayPaired(r.agent?.machine ?? pending.machine, hostOf(pending.url), OWNS_LAUNCHD && agentRunning(), r.account ?? null);
        return;
      }
      if (r?.status === "denied") {
        rmSync(PAIR_PENDING, { force: true });
        throw new Told("Pairing was declined on your phone. Run prtl pair to try again.");
      }
      if (r?.status === "expired") break;
    }
    rmSync(PAIR_PENDING, { force: true });
    throw new Told("That pairing request expired after 10 minutes. Run prtl pair to start again.");
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

/** What `prtl pair` prints once it worked: where the Mac shows up, and the next step for requests. Pure. */
function pairedLines(machine, host, agentOn, account) {
  const who = account === undefined ? null : account?.name || account?.email || "your Prtl";
  return [
    `Paired "${machine}" with ${host}. It's in Prtl now.`,
    ...(who ? [`It joined ${who === "your Prtl" ? who : `${who}'s Prtl`}.`] : []),
    "Claude's questions and permission prompts now show in Prtl as well as the terminal. The first answer wins.",
    agentOn
      ? "The Prtl agent is running: requests you start in Prtl run on this Mac."
      : "To start work on this Mac from Prtl (requests from a project), run: prtl agent on",
  ];
}

/** Says pairedLines. The one-line installer (server/src/install.ts) asks about the agent itself, so it
 *  leaves out that last line. */
function sayPaired(...args) {
  const lines = pairedLines(...args);
  for (const line of process.env.PRTL_INSTALLER ? lines.slice(0, -1) : lines) say("prtl", line);
}

// ───────────────────────────── status ─────────────────────────────

function agentRunning() {
  if (process.env.PRTL_AGENT_RUNNING !== undefined) return process.env.PRTL_AGENT_RUNNING === "1";
  return !!job()?.running;
}
/** Why it doesn't run, and what helps. */
const AGENT_WHY = {
  off: ["prtl", "The Prtl agent is off, so nothing you send from your phone arrives here. To turn it on: prtl agent on"],
  gone: ["warn", "The Prtl agent can't start: the Node it uses is gone, as an upgrade can do. Start a new Claude Code session, or run prtl agent on"],
  node: ["warn", `The Prtl agent can't start: the Node it uses doesn't run, or is older than ${OLDEST_NODE}. Install a newer one, then run prtl agent on`],
  stopped: ["warn", `The Prtl agent has stopped. Run prtl agent on. If it stops again, ${join(CONFIG_DIR, "agent.out.log")} says why`],
};

async function printStatus(cfg, { json }) {
  let m;
  try {
    m = await me(cfg, { fresh: true });
  } catch (e) {
    throw told(e);
  }
  if (!m?.machine) throw new Told(UNREACHABLE); // something answered, but it isn't Prtl
  const running = agentRunning();
  const why = !running && OWNS_LAUNCHD ? whyNot() : null;
  const read = (path, field) => http(cfg, "GET", path, undefined, { timeoutMs: 2500 }).then((r) => (Array.isArray(r?.[field]) ? r[field] : null), () => null);
  const [meta, projects, open] = await Promise.all([
    serverMeta(cfg, { fresh: true }),
    running || !json ? read("/v1/agent/projects", "projects") : null,
    // Only the open ones: reading an answer from here tells Prtl that Claude has it.
    json ? null : read("/v1/answers?status=open&limit=500", "answers"),
  ]);
  if (json) {
    console.log(
      JSON.stringify(
        {
          server: cfg.url,
          contract: meta.contract,
          machine: m.machine,
          ...(m.account !== undefined ? { account: m.account } : {}),
          agent: { running, ...(why ? { why_not: why } : {}), projects: Array.isArray(projects) ? projects.length : null },
          paused: !!m.paused,
          muted: !!m.muted,
          features: meta.features,
          plugin: PLUGIN_VERSION,
        },
        null,
        2,
      ),
    );
    return;
  }
  const sent = sentAsks(CONFIG_DIR);
  const midnight = new Date().setHours(0, 0, 0, 0);
  const today = [...sent].filter(([, a]) => a.delivered >= midnight).sort(([, a], [, b]) => b.delivered - a.delivered);
  // Their titles come from Prtl. These were picked up already, so reading them changes nothing there.
  const delivered = await Promise.all(
    today.slice(0, 3).map(([id, a]) => http(cfg, "GET", `/v1/asks/${id}`, undefined, { timeoutMs: 2500 }).then((env) => ({ title: env?.title, project: a.project, at: a.delivered }), () => null)),
  );
  const waiting = open
    ?.filter((a) => a.status === "open" && a.preset !== "fyi" && !CHECK_IN.test(a.title) && !a.tags?.includes("with-lead")) // with-lead: the project's coordinator has it first
    .map((a) => ({ title: a.title, project: sent.get(a.ask_id)?.project, at: sent.get(a.ask_id)?.at, until: clockOf(a.expires_at) }))
    .reverse();
  const warnings = [];
  if (m.paused) warnings.push(["warn", `${m.machine} is paused in Prtl: asks are refused until you resume it in Agents`]);
  else if (m.muted) warnings.push(["prtl", `${m.machine} is muted in Prtl: pages arrive without a notification`]);
  if (meta.contract < CONTRACT) warnings.push(["warn", "This server is older than this plugin: pages are sent simpler until it's updated"]);
  if (why) warnings.push(AGENT_WHY[why]);
  const { statusLines } = await import("./terminal.mjs");
  const facts = {
    waiting: waiting ?? null,
    delivered: delivered.filter((a) => a?.title),
    today: today.length,
    projects: projects?.map((p) => ({ name: p.name, names: [p.name, p.slug, basename(p.path ?? "")] })) ?? null,
    machine: m.machine,
    kind: m.kind,
    host: hostOf(cfg.url),
    contract: meta.contract,
    running,
    account: m.account?.name || m.account?.email,
    warnings,
  };
  console.log(["", ...statusLines(facts, screen()), ""].join("\n"));
}

// ───────────────────────────── Looks ─────────────────────────────

const cap = (w) => (w ? w[0].toUpperCase() + w.slice(1) : w);

/** One line about a project's Look, or that it has none yet. Pure. */
function lookLine(info) {
  if (!info?.has_own_look) return `${info?.project ?? "This project"} has no Look yet: pages use your default`;
  const r = info.resolved ?? {};
  const who = info.set_by === "person" ? "picked by you" : `picked by ${info.set_by_name ?? "an agent"}`;
  const parts = [info.project, who, info.theme?.name ?? r.name ?? cap(r.base ?? info.theme?.base ?? "quiet")];
  const la = r.light?.accent;
  const da = r.dark?.accent;
  if (la || da) parts.push(`accent ${[la, da].filter(Boolean).join(" / ")}`);
  const d = r.font?.display;
  if (d?.name || d?.family) parts.push(`${d.name ?? d.family} titles`);
  if (typeof r.radius === "number") parts.push(`corners ${r.radius}`);
  if (r.motion?.ease) parts.push(r.motion.ease);
  return parts.filter(Boolean).join(" · ");
}

async function look(cfg, args) {
  const opt = (f) => {
    const i = args.indexOf(f);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const project = opt("--project") ?? projectOf(process.cwd());
  const meta = await serverMeta(cfg);
  const cant = new Told(`Prtl at ${hostOf(cfg.url)} can't share Looks yet`);
  if (!has(meta, "get_look")) throw cant;
  const path = `/v1/agent/looks/${encodeURIComponent(project)}`;
  let info;
  try {
    info = await http(cfg, "GET", path);
  } catch (e) {
    throw e instanceof PrtlError && e.status === 404 ? cant : told(e);
  }
  if (args[0] === "set") {
    const file = args.find((a, i) => i > 0 && !a.startsWith("--") && args[i - 1] !== "--project");
    if (!file) throw new Told("Usage: prtl look set <theme.json> [--project <name>]");
    if (!info.can_set) throw new Told(`You set ${project}'s Look yourself, so it stays. Change it in Prtl → Settings → Looks.`);
    let theme;
    try {
      theme = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      throw new Told(`${file} isn't a Look: ${e.message}`);
    }
    const resolved = await resolveFiles(cfg, { theme }, meta, [dirname(resolve(file)), process.cwd()]);
    try {
      info = await http(cfg, "PUT", path, { theme: resolved.ask.theme });
    } catch (e) {
      throw told(e, "Look");
    }
  }
  if (args.includes("--json")) return console.log(JSON.stringify(info, null, 2));
  if (args.includes("--css")) return process.stdout.write(String(info.css ?? "").replace(/\n?$/, "\n"));
  say("prtl", lookLine(info));
}

// ───────────────────────────── prtl ask ─────────────────────────────

/** "15:00" today, "Fri 11:44" another day, in this Mac's time zone. */
function clockOf(iso, now = new Date()) {
  const d = new Date(iso ?? "");
  if (Number.isNaN(d.getTime())) return null;
  const hhmm = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
  return d.toDateString() === now.toDateString() ? hhmm : `${d.toLocaleDateString("en-GB", { weekday: "short" })} ${hhmm}`;
}

/** What happens if nobody answers, as the end of the waiting line. Pure. */
function defaultPhrase(ask) {
  const d = String(ask?.if_unanswered ?? "skip");
  if (d === "skip") return "then nothing is sent";
  if (d === "deny") return "then deny is sent";
  if (d === "recommended") return "then each recommended option is sent";
  if (d === "terminal") return "then it goes back to the terminal";
  if (d === "as_is") return "then the order stays as it is";
  if (d.startsWith("option:")) {
    const opts = ask?.answer?.options ?? [];
    const i = opts.findIndex((o) => o.id === d.slice(7));
    return i >= 0 ? `then ${letterOf(i)}, ${opts[i].label} is sent` : `then ${d.slice(7)} is sent`;
  }
  return `then ${d} applies`;
}

/** The closing line: "Answered on iPhone at 11:44 · 4 answers, 2 notes". Pure. */
function closingLine(env, original) {
  const parts = [];
  if (env.status === "answered") {
    const at = clockOf(env.answered?.at);
    parts.push(`Answered${env.answered?.on ? ` on ${env.answered.on}` : ""}${at ? ` at ${at}` : ""}`);
    const answers = env.answer?.answers;
    if (original?.answer?.preset === "decide" && answers && typeof answers === "object") {
      const n = Object.keys(answers).length;
      const notes = Object.values(answers).reduce((k, a) => k + Object.keys(a?.notes ?? {}).length, 0) + (env.note ? 1 : 0);
      parts.push(`${n} ${n === 1 ? "answer" : "answers"}${notes ? `, ${notes} ${notes === 1 ? "note" : "notes"}` : ""}`);
    } else if (env.summary) parts.push(env.summary);
  } else if (env.status === "expired") parts.push(env.summary ?? `Nobody answered in time; the default (${env.if_unanswered}) applies`);
  else parts.push(env.summary ?? `Withdrawn: ${env.withdrawn_reason ?? ""}`.trim());
  return parts.join(" · ");
}

async function prtlAsk(cfg, args) {
  const file = args.find((a) => !a.startsWith("--"));
  const race = args.includes("--race");
  let original;
  try {
    original = JSON.parse(file && file !== "-" ? readFileSync(file, "utf8") : await readStdin());
  } catch (e) {
    throw new Told(file && file !== "-" && !existsSync(file) ? `Prtl couldn't find ${file}.` : `${file && file !== "-" ? file : "The ask"} isn't valid JSON: ${e.message}`);
  }
  const meta = await serverMeta(cfg);
  original.context = { cwd: process.cwd(), project: projectOf(process.cwd()), ...(original.context ?? {}) };
  if (race) original.context.also_open_on = cfg.machine ?? hostname().replace(/\.local$/, "");
  const bases = file && file !== "-" ? [dirname(resolve(file)), process.cwd()] : [process.cwd()];
  const { ask: withFiles, files, warnings } = await resolveFiles(cfg, original, meta, bases);
  const sending = sendingLine(files);
  if (sending) note("dim", sending);
  for (const w of warnings) note("warn", w);
  const { ask, notes } = downgrade(withFiles, meta);
  if (notes.length) note("warn", downgradeLine(cfg, notes));
  const noWait = args.includes("--no-wait");
  // Stopped (answered somewhere else first): take the page back off the phone. Listening starts before the page is
  // sent, so a stop that lands while it's being created still takes it back.
  let created = null;
  let stopping = false;
  const onStop = () => {
    if (stopping) return;
    stopping = true;
    if (created) withdraw();
  };
  if (!noWait) for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, onStop);
  try {
    created = await createAsk(cfg, ask, meta);
  } catch (e) {
    if (stopping) process.exit(130);
    throw told(e);
  }
  noteSent(CONFIG_DIR, created.ask_id, ask.context?.project);
  if (noWait) return console.log(JSON.stringify(notes.length ? { ...created, downgraded: notes } : created, null, 2));
  if (stopping) return withdraw();
  const where = String(created.page_url ?? "").replace(/^https?:\/\//, "");
  const expires = clockOf(created.expires_at);
  const { CELL } = await import("./terminal.mjs");
  const tell = (cell, role, text) => console.error(`${paint(process.stderr, cell === "idle" ? "dim" : "answer", CELL[cell])} ${paint(process.stderr, role, text)}`);
  tell("waiting", "dim", `Waiting for your answer · ${where}${race ? " · also open on this Mac's decide page" : expires ? ` · expires ${expires}, ${defaultPhrase(ask)}` : ""}`);
  function withdraw() {
    const local = race && has(meta, "also_open_on");
    const reason = local ? "local_page" : encodeURIComponent(`Answered on ${cfg.machine ?? "the Mac"} instead`);
    http(cfg, "DELETE", `/v1/asks/${created.ask_id}?reason=${reason}`, undefined, { timeoutMs: 4000 })
      .then(() => note("prtl", local ? `Took the page back off your phone. Its receipt reads: Answered on ${cfg.machine ?? "this Mac"}'s decide page.` : "Took the page back off your phone."))
      .catch(() => note("warn", "Couldn't take the page back off your phone: it expires on its own."))
      .finally(() => process.exit(130));
    return new Promise(() => {}); // exits once the page is taken back
  }
  const giveUpAt = (Date.parse(created.expires_at ?? "") || Date.now() + 7 * 86_400_000) + 120_000;
  const asking = (open) => noteAsk(CONFIG_DIR, process.env.CLAUDE_CODE_SESSION_ID, open);
  asking(true);
  process.on("exit", () => asking(false));
  for (;;) {
    let env;
    try {
      env = await http(cfg, "GET", `/v1/asks/${created.ask_id}?wait=40&says=1`, undefined, { timeoutMs: 60000 });
    } catch (e) {
      if (Date.now() > giveUpAt) throw told(e);
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (env.status !== "open") {
      notePickedUp(CONFIG_DIR, [{ ...env, ask_id: created.ask_id }]);
      inHand([env]);
      const restored = restoreAnswer(original, env, notes);
      tell(env.status === "answered" ? "delivered" : "idle", "prtl", closingLine(restored, original));
      process.stdout.write(`${JSON.stringify(restored, null, 2)}\n`, isOut);
      return;
    }
    asking(true);
  }
}

// ───────────────────────────── prtl upload ─────────────────────────────

async function prtlUpload(cfg, args) {
  const paths = args.filter((a) => !a.startsWith("--"));
  if (!paths.length) throw new Told("Usage: prtl upload <file…> [--json] (png, jpeg, gif, webp, mp4, mov, webm, ttf or otf)");
  const meta = await serverMeta(cfg);
  const out = [];
  const refs = new Map();
  for (const p of paths) {
    const abs = resolve(p);
    if (!existsSync(abs)) throw new Told(`Prtl couldn't find ${p}.`);
    const mime = UPLOAD_TYPES[extname(abs).toLowerCase()];
    if (!mime) throw new Told(`${p}: Prtl uploads png, jpeg, gif, webp, mp4, mov, webm, ttf and otf files.`);
    const bytes = statSync(abs).size;
    const limit = uploadKind(mime) === "font" ? meta.limits.font_bytes : meta.limits.blob_bytes;
    if (bytes > limit) throw tooBig(p, bytes, limit, mime);
    if (!refs.has(abs)) {
      try {
        refs.set(abs, await blobUploader(cfg)({ abs, mime }));
      } catch (e) {
        throw told(e, "file");
      }
    }
    out.push({ file: p, kind: uploadKind(mime), ref: refs.get(abs), bytes });
  }
  if (args.includes("--json")) console.log(JSON.stringify(out));
  else for (const o of out) console.log(o.ref);
}

// ───────────────────────────── prtl ask --from-page ─────────────────────────────

// D2 B: the Prtl copy of a local decide page is built from the page itself (~/.claude/decide/README.md's skeleton),
// so both copies ask the same questions, in the same order, with the same letters and recommendation. Claude checks the
// ask.json it writes, then sends it with prtl ask --race.

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TAGS = new Set(["script", "style", "textarea", "title"]);

/** A small tolerant HTML tree: {tag, attrs, start, innerStart, innerEnd, end, children}. Enough for the decide skeleton. Pure. */
function parseHtml(html) {
  const root = { tag: "#root", attrs: {}, start: 0, innerStart: 0, innerEnd: html.length, end: html.length, children: [], parent: null };
  let cur = root;
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (!m[2]) continue;
    const tag = m[2].toLowerCase();
    if (m[1]) {
      let n = cur;
      while (n && n !== root && n.tag !== tag) n = n.parent;
      if (!n || n === root) continue; // a stray close tag
      for (let c = cur; c !== n.parent; c = c.parent) {
        c.innerEnd = c === n ? m.index : c.innerEnd ?? m.index;
        c.end = c === n ? re.lastIndex : c.end ?? m.index;
      }
      cur = n.parent;
      continue;
    }
    const attrs = {};
    for (const a of (m[3] ?? "").matchAll(/([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? "";
    const el = { tag, attrs, start: m.index, innerStart: re.lastIndex, innerEnd: re.lastIndex, end: re.lastIndex, children: [], parent: cur };
    cur.children.push(el);
    if (VOID_TAGS.has(tag) || /\/\s*$/.test(m[3] ?? "")) continue;
    if (RAW_TAGS.has(tag)) {
      const close = html.toLowerCase().indexOf(`</${tag}`, re.lastIndex);
      const stop = close < 0 ? html.length : close;
      el.innerEnd = stop;
      el.end = close < 0 ? html.length : html.indexOf(">", close) + 1;
      re.lastIndex = el.end;
      continue;
    }
    cur = el;
  }
  return root;
}

const hasClass = (el, c) => (el.attrs.class ?? "").split(/\s+/).includes(c);
function findAll(el, pred, out = []) {
  for (const c of el.children) {
    if (pred(c)) out.push(c);
    findAll(c, pred, out);
  }
  return out;
}
const findOne = (el, pred) => findAll(el, pred)[0] ?? null;
const inner = (html, el) => html.slice(el.innerStart, el.innerEnd);
const outer = (html, el) => html.slice(el.start, el.end);
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };
const textOf = (html, el) =>
  el
    ? inner(html, el)
        .replace(/<[^>]*>/g, " ")
        .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (e, n) => ENTITIES[n.toLowerCase()] ?? (n[0] === "#" ? String.fromCodePoint(n[1].toLowerCase() === "x" ? parseInt(n.slice(2), 16) : Number(n.slice(1))) : e))
        .replace(/\s+/g, " ")
        .trim()
    : "";

/**
 * Builds a decide ask from a local decide page. Pure apart from `write(name, html)`, which saves a mock next to the
 * page (the mock's own file, so prtl ask uploads the images it uses). Returns {ask, counts}.
 */
function askFromPage(html, { decideCss = "", write = () => {} } = {}) {
  const doc = parseHtml(html);
  const head = findOne(doc, (e) => hasClass(e, "d-head"));
  const pageTitle = textOf(html, head ? findOne(head, (e) => e.tag === "h1") : findOne(doc, (e) => e.tag === "h1")) || textOf(html, findOne(doc, (e) => e.tag === "title"));
  const summary = head ? textOf(html, findOne(head, (e) => e.tag === "p")) : "";
  const pageStyles = findAll(doc, (e) => e.tag === "style").map((e) => inner(html, e)).join("\n");
  const counts = { questions: 0, options: 0, screenshots: 0, recordings: 0, diagrams: 0, mocks: 0 };
  const artifacts = [];
  const questions = [];
  const mock = (body, visual, phone) =>
    `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=393">\n<style>${decideCss}</style>\n<style>${pageStyles}</style>\n<style>html,body{margin:0;background:transparent}.d-visual{min-height:0;padding:0;background:transparent}.d-phone{zoom:1;border:0;border-radius:0;box-shadow:none}</style>\n</head><body>${phone ? body : `<div class="${visual.attrs.class ?? "d-visual"}">${body}</div>`}</body></html>\n`;
  for (const q of findAll(doc, (e) => hasClass(e, "d-question"))) {
    const qid = q.attrs["data-id"] || `q${questions.length + 1}`;
    const options = [];
    for (const o of findAll(q, (e) => hasClass(e, "d-option"))) {
      const oid = o.attrs["data-id"] || `o${options.length + 1}`;
      const label = textOf(html, findOne(o, (e) => e.tag === "h3")) || oid;
      const why = textOf(html, findOne(o, (e) => hasClass(e, "d-why")));
      const recommended = "data-recommended" in o.attrs;
      const chips = (cls) => findAll(o, (e) => e.tag === "li" && hasClass(e, cls)).map((li) => textOf(html, li)).filter(Boolean).slice(0, 4);
      const option = dropEmpty({ id: oid, label, recommended: recommended || undefined, why: recommended && why ? why : undefined, description: !recommended && why ? why : undefined });
      const pros = chips("pro");
      const cons = chips("con");
      if (pros.length) option.pros = pros;
      if (cons.length) option.cons = cons;
      const visual = findOne(o, (e) => hasClass(e, "d-visual"));
      if (visual) {
        const name = `${qid}-${oid}`;
        const alt = `${textOf(html, findOne(q, (e) => e.tag === "h2")) || qid} ${letterOf(options.length)}: ${label}`;
        const phone = findOne(visual, (e) => hasClass(e, "d-phone"));
        const holder = phone ?? visual;
        const kids = holder.children.filter((c) => c.tag !== "#text");
        const body = inner(html, holder).trim();
        const only = kids.length === 1 && body === outer(html, kids[0]).trim() ? kids[0] : null;
        const src = (el) => el?.attrs.src || findOne(el, (e) => e.tag === "source")?.attrs.src;
        if (only?.tag === "img" && src(only) && !/^(https?:|data:)/.test(src(only))) {
          artifacts.push({ kind: "image", name: `${name}${extname(src(only)) || ".png"}`, path: src(only), alt });
          counts.screenshots++;
        } else if (only?.tag === "video" && src(only) && !/^(https?:|data:)/.test(src(only))) {
          artifacts.push(dropEmpty({ kind: "video", name: `${name}${extname(src(only)) || ".mp4"}`, path: src(only), loop: true, poster: only.attrs.poster || undefined, alt }));
          counts.recordings++;
        } else if (only?.tag === "svg") {
          artifacts.push({ kind: "svg", name: `${name}.svg`, content: outer(html, only), alt });
          counts.diagrams++;
        } else if (body) {
          const file = `prtl-${name}.html`;
          const content = mock(phone ? outer(html, phone) : body, visual, !!phone);
          write(file, content);
          artifacts.push(dropEmpty({ kind: /<script\b/i.test(body) ? "canvas" : "html", name: `${name}.html`, path: file, height: phone ? 852 : undefined, alt }));
          counts.mocks++;
        }
        if (artifacts.length && artifacts[artifacts.length - 1].name.startsWith(name)) option.visual = artifacts[artifacts.length - 1].name;
      }
      options.push(option);
      counts.options++;
    }
    questions.push(
      dropEmpty({
        id: qid,
        title: textOf(html, findOne(q, (e) => e.tag === "h2")) || qid,
        summary: textOf(html, findOne(q, (e) => hasClass(e, "d-ask"))) || undefined,
        options,
        multiple: q.attrs["data-pick"] === "many" || undefined,
        allow_other: q.attrs["data-other"] === "off" ? false : undefined,
        optional: "data-optional" in q.attrs || undefined,
      }),
    );
    counts.questions++;
  }
  const ask = dropEmpty({
    title: pageTitle || "Decisions",
    summary: summary || undefined,
    artifacts,
    answer: { preset: "decide", questions },
    expires_in: "6h",
    if_unanswered: "skip",
  });
  return { ask, counts };
}

async function fromPage(args) {
  const i = args.indexOf("--from-page");
  const folder = args[i + 1];
  if (!folder || folder.startsWith("--")) throw new Told("Usage: prtl ask --from-page <folder> [--write <folder>/ask.json]");
  const page = join(resolve(folder), "index.html");
  if (!existsSync(page)) throw new Told(`Prtl couldn't find ${page}.`);
  const html = readFileSync(page, "utf8");
  const cssFile = join(homedir(), ".claude", "decide", "decide.css");
  const decideCss = existsSync(cssFile) ? readFileSync(cssFile, "utf8") : "";
  const { ask, counts } = askFromPage(html, { decideCss, write: (name, text) => writeFileSync(join(resolve(folder), name), text) });
  if (!counts.questions) throw new Told(`${page} has no .d-question sections: it isn't a decide page.`);
  const w = args.indexOf("--write");
  const pictures = [
    counts.screenshots && `${counts.screenshots} ${counts.screenshots === 1 ? "screenshot" : "screenshots"}`,
    counts.recordings && `${counts.recordings} ${counts.recordings === 1 ? "recording" : "recordings"}`,
    counts.diagrams && `${counts.diagrams} ${counts.diagrams === 1 ? "diagram" : "diagrams"}`,
    counts.mocks && `${counts.mocks} ${counts.mocks === 1 ? "mock" : "mocks"}`,
  ].filter(Boolean);
  const what = `${counts.questions} ${counts.questions === 1 ? "question" : "questions"}, ${counts.options} options${pictures.length ? `, ${pictures.join(", ")}` : ""}`;
  if (w >= 0 && args[w + 1]) {
    writeFileSync(args[w + 1], JSON.stringify(ask, null, 2) + "\n");
    note("prtl", `Wrote ${args[w + 1]}: ${what}. Check it (the default is skip), then send it: prtl ask --race ${args[w + 1]}`);
  } else console.log(JSON.stringify(ask, null, 2));
}

// ───────────────────────────── CLI ─────────────────────────────

const HELP = `
  prtl pair [url] [name]              pair this Mac: scan the QR code in Prtl (or type the word code), then approve
  prtl pair --start | --wait          the same in two steps (for Claude Code: --start prints the code and returns)
  prtl pair [url] <code> [name]       pair with a 6-digit code from Prtl's Pair a Mac (older servers)
  prtl status [--json]                what waits on you, this Mac and its server; exits 1 when unpaired or unreachable
  prtl ask <ask.json|-> [--no-wait] [--race]
                                        send a page (local files upload) and wait; prints the answer as JSON
  prtl upload <file…> [--json]        upload images, recordings or fonts; prints one ref per line
  prtl save <file> [--title T] [--project P] [--note N] [--update <artifact>]
                                        keep a page, doc, drawing or picture as an artifact; prints its link
  prtl look [--project P] [--css|--json]   the project's Look (--css: exactly what pages get)
  prtl look set <theme.json> [--project P] pick the project's Look (unless the person chose one)
  prtl unpair                         forget this Mac's token
  prtl agent [on|off|status|run]      the Prtl agent: runs requests from Prtl's project pages
  prtl project [add [folder]|list]    make this folder a Prtl project`;

async function help() {
  const { head } = await import("./terminal.mjs");
  console.log(["", ...head("answered", [`Prtl for Claude Code ${PLUGIN_VERSION}`, styled("dim", "The answer layer for your agents.")], screen()), HELP].join("\n"));
}

async function main(argv) {
  const [cmd, ...args] = argv;
  if (cmd === "hook") {
    const event = args[0];
    const cfg = loadConfig();
    let input = {};
    try {
      input = JSON.parse((await readStdin()) || "{}");
    } catch {}
    if (!cfg || !HOOKS[event]) return; // not paired: stay out of the way
    detectRun(input.cwd, input.session_id);
    if (SEND_MS[event]) SEND_BY = HOOK_AT + SEND_MS[event];
    SESSION = safeId(input.session_id);
    if (RUN) noteShared(true);
    if (event === "SessionStart") {
      removeAutoAway();
      if (OWNS_LAUNCHD) await import("./agent.mjs").then((a) => a.lookAfterAgent()).catch((e) => log("agent copy", e.message));
    }
    try {
      await HOOKS[event](cfg, input);
      // An answer that needs no words (the terminal's prompt stays) is taken too, after whatever was written.
      if (IN_HAND.length) process.stderr.write("", () => process.stdout.write("", isOut));
    } catch (e) {
      // Fail open: whatever went wrong, Claude Code carries on as if Prtl weren't here.
      log(event, "error", e.message ?? String(e));
    }
    return;
  }
  if (cmd === "mcp") return mcpProxy();
  if (cmd === "migrate") return (await import("./legacy-install.mjs")).migrate({ configDir: CONFIG_DIR, own: OWNS_LAUNCHD, say: (line) => say("prtl", line) });
  if (cmd === "agent" || cmd === "project") return (await import("./agent.mjs")).cli(cmd, args);
  if (args.includes("--json")) PLAIN = true;
  if (cmd === "pair") return pair(args);
  if (cmd === "ask" && args.includes("--from-page")) return fromPage(args); // builds a file; needs no server
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return help();

  const cfg = loadConfig();
  if (!cfg) throw new Told(NOT_PAIRED);

  if (cmd === "status") return printStatus(cfg, { json: args.includes("--json") });
  if (cmd === "upload") return prtlUpload(cfg, args);
  if (cmd === "save") return prtlSave(cfg, args);
  if (cmd === "look") return look(cfg, args);
  if (cmd === "ask") return prtlAsk(cfg, args);
  if (cmd === "unpair") return unpair(cfg);
  return help();
}

/**
 * Takes this Mac out of Prtl: the hub removes it (its token stops working and its open pages go), the Prtl agent
 * stops (it can't connect any more), and the local token is forgotten. Offline, it forgets locally and says so.
 */
async function unpair(cfg) {
  let removed = false;
  if (cfg?.token) {
    try {
      await http(cfg, "DELETE", "/v1/me", undefined, { timeoutMs: 5000 });
      removed = true;
    } catch (e) {
      removed = e?.status === 401; // already gone on the hub
      if (!removed) log("unpair: hub not reached", String(e?.message ?? e));
    }
  }
  // Its Prtl agent can't connect once the token is gone, so it stops too (only this config's own launchd job).
  if (OWNS_LAUNCHD && existsSync(PLIST)) await (await import("./agent.mjs")).cli("agent", ["off"]).catch(() => {});
  rmSync(CONFIG, { force: true });
  rmSync(STATE, { force: true });
  BOX.clear(); // what hadn't gone out yet
  forgetStatus(CONFIG_DIR);
  const host = cfg?.url ? hostOf(cfg.url) : "Prtl";
  say("prtl", removed ? `This Mac is no longer paired with ${host}.` : `Forgot this Mac's Prtl token, but couldn't reach ${host}: remove the Mac in Prtl too.`);
}

// Pure parts, exported for plugin/test. Importing this file runs nothing.
export { questionsToAsk, answersFor, permissionAsk, permissionReply, ruleSuggestion, stopAsk, stopReply, elicitationAsk, stepText, parseCsv, projectOf, hookWaitSeconds };
export { downgrade, restoreAnswer, foldOption, LEGACY_META, PLUGIN_VERSION, CONTRACT, CLIENT_HEADER, serverMeta, createAsk };
export { collectUploads, artifactArgs, titleOf, sendingLine, parsePairArgs, pairedLines, pairScreen, told, TOKEN_EXPIRED, PrtlError, lookLine, defaultPhrase, closingLine, clockOf, FileProblem };
export { stepGroup, stepData, newMessages, todosFor, takeInbox, planAsk, planReply, ruleText, detectRun, chatEvent, postMessages };
export { unifiedDiff, editDiff, questionLine, HABIT_LINE, catchupLines, deliveredLine, CHECK_IN, SIGN, askFromPage, parseHtml };

function isMain() {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain())
  main(process.argv.slice(2)).catch((e) => {
    note("bad", e instanceof Told || e instanceof FileProblem ? e.message : e instanceof PrtlError ? told(e).message : (e.message ?? String(e)));
    process.exit(1);
  });
