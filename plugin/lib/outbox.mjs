// What a session has to say to Prtl, kept on this Mac until Prtl has it. The hooks (prtl.mjs) and the agent (agent.mjs)
// both save and send here. Node built-ins only: launchd runs a copy.
//
// Every update is a file of its own, written before it's sent and removed once Prtl answered, so a timeout, a killed
// hook or a restart loses nothing, and two processes never write the same file:
//
//   <config dir>/outbox/<chat>/<time>-<process>-<n>-<id>.<new|sent><tries>.json      0600, folders 0700
//
// <chat> is the request (run_…) or the terminal session (s-…). A chat's updates go out oldest first, one sender at a
// time (the .lock in its folder); the first one Prtl can't take now holds back the rest, so nothing arrives out of order.
// ".sent" means it was tried and may have arrived. Each carries an id, and a server that knows ids ("event_ids" in
// /v1/meta) takes it once. An older server can't tell, so there one that may have arrived isn't sent again, unless it's
// a kind that server recognises by itself.
//
// Nothing here is kept for long: gone once delivered, after 3 days, over 400 for one chat or 20 MB in all, when the Mac
// is unpaired (or paired to something else), and, for terminal sessions, when sharing turns out to be off.

import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KEEP_MS = 3 * 86_400_000;
const MAX_PER_CHAT = 400;
const MAX_BYTES = 20_000_000;
const LOCK_STALE_MS = 60_000; // longer than anyone holds it
const HOLD_MS = 25_000;
const HARD_TRIES = 5; // Prtl answers, but not to this one: don't let it hold back the rest for days
const FEATURES_FOR_MS = 10 * 60_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NAME = /^(\d{13})-(\d+)-(\d+)-([\w-]+)\.(new|sent)(\d+)\.json$/;
const CHAT = /^(run_[A-Za-z0-9]+|s-[A-Za-z0-9_-]{1,100})$/;

/** Which answers Claude has: a folder of their own, so no chat's updates hold them back. */
export const ANSWERS = "s-answers";
export const runChat = (runId) => runId;
export const sessionChat = (sessionId) => `s-${sessionId}`;

/** Which pairing an update belongs to: one saved for another hub or an earlier sign-in is never sent. */
const pairingOf = (cfg) => createHash("sha256").update(`${cfg.url}\n${cfg.token}`).digest("hex").slice(0, 16);

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};
let tmps = 0;
/** Whole or not at all, and only for this user. The folder can go between making it and writing (its last update went out). */
function writeWhole(dir, name, value) {
  const tmp = join(dir, `.tmp-${process.pid}-${++tmps}`);
  for (let i = 0; ; i++) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
      return renameSync(tmp, join(dir, name));
    } catch (e) {
      if (e.code !== "ENOENT" || i >= 5) throw e;
    }
  }
}

/** Kinds a server from before event ids takes twice without showing them twice. */
const knownTwice = (entry) => entry.path === "/v1/answers/got" || ["message", "todos", "delivered", "session", "start", "ended", "gone"].includes(entry.body.kind) || (entry.body.kind === "result" && entry.path.startsWith("/v1/runs/"));

/** It never left this Mac, so it can't have arrived. */
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT"]);
const neverLeft = (e) => NOT_SENT.has(e?.cause?.code) || (e?.cause?.errors ?? []).some((x) => NOT_SENT.has(x?.code));

async function post(cfg, entry, timeoutMs, headers) {
  const res = await fetch(cfg.url + entry.path, {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json", ...headers },
    // `at` is when it happened and `sent_at` when it goes, both by this Mac's clock: the server works out how old it is.
    body: JSON.stringify({ ...entry.body, event_id: entry.id, at: entry.at, sent_at: Date.now() }),
  });
  await res.text();
  return res.status;
}

export function outbox(configDir, { log = () => {}, headers = {} } = {}) {
  const ROOT = join(configDir, "outbox");
  const folder = (chat) => join(ROOT, chat);
  let made = 0;
  let features = null; // { url, ids, at }

  const names = (chat) => {
    try {
      return readdirSync(folder(chat)).filter((n) => NAME.test(n)).sort(inOrder);
    } catch {
      return [];
    }
  };
  // By time, and within one process by its own count: two in the same millisecond keep the order they were said in.
  const inOrder = (a, b) => {
    const [, at, pid, n] = NAME.exec(a);
    const [, bt, bpid, bn] = NAME.exec(b);
    return at - bt || pid - bpid || n - bn;
  };
  const chats = () => {
    try {
      return readdirSync(ROOT).filter((n) => CHAT.test(n));
    } catch {
      return [];
    }
  };

  // ── how each chat is doing: chats/<chat>.json, written only by whoever holds its lock, and chats/<chat>.lost ──

  const recordFile = (chat) => join(configDir, "chats", `${chat}.json`);
  const record = (chat) => readJson(recordFile(chat)) ?? {};
  function note(chat, patch) {
    try {
      writeWhole(join(configDir, "chats"), `${chat}.json`, { ...record(chat), ...patch });
    } catch (e) {
      log("outbox record", e.message);
    }
  }
  function giveUp(chat, name, why) {
    log("update given up", chat, NAME.exec(name)[4], why);
    rmSync(join(folder(chat), name), { force: true });
    try {
      // One line each, appended: counted right whoever gives up, with or without the lock.
      mkdirSync(join(configDir, "chats"), { recursive: true, mode: 0o700 });
      appendFileSync(join(configDir, "chats", `${chat}.lost`), `${Date.now()}\n`, { mode: 0o600 });
    } catch {}
  }

  // ── one sender per chat ──

  function lock(chat) {
    const file = join(folder(chat), ".lock");
    try {
      writeFileSync(file, `${process.pid} ${Date.now()}`, { flag: "wx", mode: 0o600 });
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") return false;
    }
    let held;
    try {
      held = readFileSync(file, "utf8");
      const [pid, at] = held.split(" ").map(Number);
      const age = Date.now() - (at || statSync(file).mtimeMs);
      if (age < LOCK_STALE_MS && (!pid || pid === process.pid || alive(pid))) return false;
    } catch {
      return false; // just released: the caller looks again
    }
    // Its holder is gone. Renaming it away is atomic, so only one process clears it.
    const mine = join(folder(chat), `.lock-${process.pid}`);
    try {
      if (readFileSync(file, "utf8") === held) renameSync(file, mine);
      rmSync(mine, { force: true });
    } catch {}
    return false;
  }
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === "EPERM";
    }
  };
  function unlock(chat) {
    const file = join(folder(chat), ".lock");
    try {
      if (readFileSync(file, "utf8").startsWith(`${process.pid} `)) rmSync(file, { force: true }); // not one taken over while this Mac slept
      rmdirSync(folder(chat)); // only when nothing is left in it
    } catch {}
  }

  /** Can the server tell a repeat by its id? null when it can't be asked now. */
  async function knowsIds(cfg) {
    if (features?.url === cfg.url && Date.now() - features.at < FEATURES_FOR_MS) return features.ids;
    try {
      const res = await fetch(`${cfg.url}/v1/meta`, { signal: AbortSignal.timeout(3000), headers });
      if (res.status >= 500) return null;
      const meta = await res.json().catch(() => ({}));
      features = { url: cfg.url, at: Date.now(), ids: !!meta.features?.includes?.("event_ids") };
      return features.ids;
    } catch {
      return null;
    }
  }

  /** Too many waiting: steps go first, then the oldest. Only looked at while updates pile up. */
  function makeRoom(chat) {
    const all = names(chat);
    if (all.length <= MAX_PER_CHAT) return;
    const idle = all.filter((n) => n.includes(".new")); // not the one being sent
    const step = idle.find((n) => readJson(join(folder(chat), n))?.body.kind === "step");
    if (idle.length) giveUp(chat, step ?? idle[0], `over ${MAX_PER_CHAT} waiting`);
  }

  /** Sends what waits, oldest first, while holding the lock: "empty", "later" (can't now), "time" or "off". */
  async function drain(chat, cfg, { until, sendMs, shared }) {
    const pairing = pairingOf(cfg);
    const stuck = new Set();
    for (;;) {
      const name = names(chat).find((n) => !stuck.has(n));
      if (!name) {
        if (!stuck.size && record(chat).fail_since) note(chat, { fail_since: null }); // all given up: nothing fails now
        return stuck.size ? "later" : "empty";
      }
      const file = join(folder(chat), name);
      const entry = readJson(file);
      const [, at, , , , state, tries] = NAME.exec(name);
      if (!entry?.path || !entry.body) {
        giveUp(chat, name, "unreadable");
        continue;
      }
      if (entry.pairing !== pairing) {
        log("update dropped", chat, entry.id, "this Mac was paired again");
        rmSync(file, { force: true });
        continue;
      }
      if (Date.now() - at > KEEP_MS) {
        giveUp(chat, name, "waited 3 days");
        continue;
      }
      if (entry.ask_sharing) {
        const on = await shared();
        if (on === null) {
          note(chat, { fail_since: record(chat).fail_since ?? Date.now() });
          return "later";
        }
        if (!on) {
          for (const n of names(chat)) rmSync(join(folder(chat), n), { force: true });
          log("updates dropped", chat, "sharing is off");
          note(chat, { fail_since: null });
          return "off";
        }
      }
      if (state === "sent" && !knownTwice(entry)) {
        const ids = await knowsIds(cfg);
        if (ids === null) {
          note(chat, { fail_since: record(chat).fail_since ?? Date.now() });
          return "later";
        }
        if (!ids) {
          giveUp(chat, name, "it may have arrived, and this server can't tell a repeat");
          continue;
        }
      }
      const left = until - Date.now();
      if (left < 250) return "time";
      const as = (s, n) => join(folder(chat), name.replace(/\.(new|sent)\d+\.json$/, `.${s}${n}.json`));
      const trying = as("sent", Number(tries) + 1);
      try {
        renameSync(file, trying);
      } catch {
        continue; // gone meanwhile (unpaired)
      }
      let status = 0;
      let why = "";
      let kept = trying;
      try {
        status = await post(cfg, entry, Math.min(sendMs, left), headers);
        why = `HTTP ${status}`;
      } catch (e) {
        why = e.cause?.code ?? e.message;
        if (neverLeft(e)) {
          kept = as("new", tries);
          try {
            renameSync(trying, kept);
          } catch {}
        }
      }
      if (status >= 200 && status < 300) {
        rmSync(trying, { force: true });
        note(chat, { ok_at: Date.now(), fail_since: null });
        // Prtl took a later one, so it isn't down: what it keeps refusing is given up.
        for (const n of stuck) giveUp(chat, n, "Prtl kept failing on it");
        stuck.clear();
        continue;
      }
      log("update not sent", chat, entry.body.kind, why);
      if (status === 401) {
        clear();
        throw Object.assign(new Error("Prtl refused this Mac's sign-in"), { status: 401 });
      }
      if (status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429) {
        giveUp(chat, kept.slice(folder(chat).length + 1), why);
        continue;
      }
      note(chat, { fail_since: record(chat).fail_since ?? Date.now() });
      if (status >= 500 && Number(tries) + 1 >= HARD_TRIES) {
        stuck.add(kept.slice(folder(chat).length + 1));
        continue;
      }
      return "later";
    }
  }

  /** Forgets everything waiting (the Mac was unpaired). */
  function clear() {
    rmSync(ROOT, { recursive: true, force: true });
    rmSync(join(configDir, "chats"), { recursive: true, force: true });
  }

  return {
    /**
     * Saves one update. `askSharing`: a terminal session's, sent only once sharing is known to be on. `at` is when it
     * happened (a hook's start: hooks run side by side).
     */
    save(chat, cfg, path, body, { at = Date.now(), askSharing = false } = {}) {
      if (!CHAT.test(chat)) throw new Error(`not a chat: ${chat}`);
      const id = randomUUID();
      const n = ++made;
      writeWhole(folder(chat), `${String(Math.max(0, Math.floor(at))).padStart(13, "0")}-${process.pid}-${n}-${id}.new0.json`, { id, at, pairing: pairingOf(cfg), path, body, ...(askSharing ? { ask_sharing: true } : {}) });
      makeRoom(chat);
      return id;
    },

    /**
     * Sends what waits for one chat, for at most `budgetMs`. Someone else sending it already is waited for, then looked
     * at again: what was saved while they finished is never left behind. Never throws, except a refused sign-in (401).
     */
    async deliver(chat, cfg, { budgetMs = 8000, sendMs = 4000, shared = async () => true } = {}) {
      const until = Date.now() + Math.min(budgetMs, HOLD_MS);
      for (;;) {
        if (!names(chat).length) return "empty";
        if (!lock(chat)) {
          if (Date.now() + 50 >= until) return "time";
          await sleep(50);
          continue;
        }
        let r;
        try {
          r = await drain(chat, cfg, { until, sendMs, shared });
        } finally {
          unlock(chat);
        }
        if (r !== "empty") return r;
      }
    },

    waiting: (chat) => names(chat).length,
    chats,
    clear,

    /** The agent's housekeeping: what's over the size limit, half-written leftovers and old records. */
    tidy() {
      let files = [];
      for (const chat of chats()) {
        for (const n of (() => { try { return readdirSync(folder(chat)); } catch { return []; } })()) {
          let st;
          try {
            st = statSync(join(folder(chat), n));
          } catch {
            continue;
          }
          if (NAME.test(n)) files.push({ chat, n, size: st.size });
          else if (n.startsWith(".tmp-") && Date.now() - st.mtimeMs > 3_600_000) rmSync(join(folder(chat), n), { force: true });
        }
        try {
          rmdirSync(folder(chat));
        } catch {}
      }
      files.sort((a, b) => inOrder(a.n, b.n));
      let total = files.reduce((s, f) => s + f.size, 0);
      for (const f of files) {
        if (total <= MAX_BYTES) break;
        giveUp(f.chat, f.n, "over 20 MB waiting");
        total -= f.size;
      }
      for (const dir of ["chats", "sessions", "asks"])
        try {
          for (const n of readdirSync(join(configDir, dir))) if (Date.now() - statSync(join(configDir, dir, n)).mtimeMs > 7 * 86_400_000) rmSync(join(configDir, dir, n), { force: true });
        } catch {}
    },
  };
}
