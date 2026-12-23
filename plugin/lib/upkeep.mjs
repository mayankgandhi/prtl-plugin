// Which version of Prtl launchd's agent runs. Every Claude Code session's SessionStart can write the agent's files, and a
// session keeps the plugin it began with: one that began before an update still writes the older files when it compacts
// or resumes, and that older code asks nobody. So the newer ones look after themselves:
//   a session     never writes over newer files, nor over the older ones you went back to (mayReplace)
//   the agent     puts its own files back when older ones lie there, and runs on (keeper)
// A downgrade is yours when Claude Code itself says so: its list of installed plugins has an older Prtl than this one.
// Then nothing is put back. Where that list says nothing, the files are put back three times and then left alone.
//   a mix         (a session killed halfway through its copy) is never run: the agent couldn't start again from it. It's
//                 put back like older files, and the agent only ends itself for a set that belongs together (whole)

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nodeToKeep } from "./launchd.mjs";
import { claudeDir } from "./said.mjs";
import { fingerprint } from "./team.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TRIES = 3;
/** What was put here last, written after everything else: file → its hash. Versions before 0.8.0 don't write it. */
const SET = "copied.json";
/** A copy takes a moment: a lock older than this was left by one that was killed */
const LOCK_MS = 10_000;

/** The version of the files in a folder: every version so far says it in prtl.mjs. Null when it doesn't. */
export function versionOf(dir) {
  try {
    return /^const PLUGIN_VERSION = "(\d+\.\d+\.\d+)"/m.exec(readFileSync(join(dir, "prtl.mjs"), "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}

export function older(a, b) {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  const i = x.findIndex((n, at) => n !== y[at]);
  return i >= 0 && x[i] < y[i];
}

/** Claude Code's own list of the Prtls installed here: [{version, installPath}]. Empty when it doesn't say. */
function listed(dir) {
  try {
    const { plugins } = JSON.parse(readFileSync(join(dir, "plugins", "installed_plugins.json"), "utf8"));
    return Object.entries(plugins).flatMap(([name, at]) => (name.startsWith("prtl@") ? [at].flat() : [])).filter((p) => /^\d+\.\d+\.\d+$/.test(p?.version));
  } catch {
    return [];
  }
}

/** The newest Prtl that Claude Code has installed here, or null when its list doesn't say. */
export const installed = (dir = claudeDir()) => listed(dir).reduce((a, { version }) => (a && older(version, a) ? a : version), null);

const hash = (content) => createHash("sha256").update(content).digest("hex");
const same = (a, b) => {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
};

/**
 * Do the files in `dir` belong together? Since 0.8.0 the list written last says so. Older ones do when they're that
 * version's own, or, when it isn't installed any more, when they load.
 */
export function whole(dir, names, { claude = claudeDir() } = {}) {
  try {
    const set = Object.entries(JSON.parse(readFileSync(join(dir, SET), "utf8")));
    if (set.length && set.every(([name, is]) => hash(readFileSync(join(dir, name))) === is)) return true;
  } catch {}
  const version = versionOf(dir);
  if (!version || !older(version, "0.8.0")) return false;
  const from = listed(claude).filter((p) => p.version === version && typeof p.installPath === "string").map((p) => join(p.installPath, "lib")).find((d) => versionOf(d) === version);
  if (from) return names.every((n) => !existsSync(join(from, n)) || same(join(from, n), join(dir, n)));
  return spawnSync(nodeToKeep(), ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(join(dir, "agent.mjs")).href)}); process.exit(0)`], { stdio: "ignore", timeout: 10_000 }).status === 0;
}

/** Whether these files may go over the ones in `dir`. `asked`: you ran `prtl agent on`, so not knowing isn't a no. */
export function mayReplace(dir, { mine = versionOf(HERE), asked = false, now = installed() } = {}) {
  const there = versionOf(dir);
  if (!there || !mine || there === mine) return true;
  // You went back to an older version, and this session began before that: the older files are the ones you want.
  if (older(there, mine)) return asked || !now || !older(now, mine);
  return now ? !older(mine, now) : asked;
}

/** One writer at a time (older versions don't know of it). False when another is at it. */
function alone(dir, write) {
  const lock = join(dir, "copying.lock");
  try {
    if (Date.now() - statSync(lock).mtimeMs > LOCK_MS) rmSync(lock, { force: true });
  } catch {}
  try {
    closeSync(openSync(lock, "wx", 0o600));
  } catch {
    return false;
  }
  try {
    write();
    return true;
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Whole or not at all, also for one who reads it now, or writes the old one still. */
function put(file, content) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${process.pid}.new`;
  writeFileSync(next, content);
  renameSync(next, file);
}

/** Puts files (name → content, those others need first) in `dir`. */
export function putFiles(dir, files) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return alone(dir, () => {
    for (const [name, content] of files) put(join(dir, name), content);
    put(join(dir, SET), JSON.stringify(Object.fromEntries([...files].map(([name, content]) => [name, hash(content)]))));
  });
}

/** The agent's files, and the iPhone driver's folder as `ios-driver/…` */
export function filesIn(dir, names, driver = null) {
  const files = new Map(names.map((n) => [n, readFileSync(join(dir, n))]));
  if (driver && existsSync(driver))
    for (const e of readdirSync(driver, { recursive: true, withFileTypes: true }))
      if (e.isFile()) files.set(join("ios-driver", relative(driver, join(e.parentPath, e.name))), readFileSync(join(e.parentPath, e.name)));
  return files;
}

/**
 * The running agent's look at the files it was started from, every so often. It holds its own, so there's always
 * something to put back. `look()` says "restart" for a newer version, and for the same one with other content
 * (development); older ones, and a mix, it puts back itself. A change counts once it looks the same twice: not one being
 * written.
 */
export function keeper({ dir = HERE, names, driver = null, log = () => {}, now = installed, belongs = () => whole(dir, names) }) {
  const mine = versionOf(dir);
  const files = filesIn(dir, names, driver);
  const paths = names.map((n) => join(dir, n));
  const started = fingerprint(paths);
  const back = new Map();
  let seen = started;
  let checked = {}; // it's asked at every look while a restart waits
  const together = (is) => (checked.is === is ? checked : (checked = { is, ok: belongs() })).ok;
  return function look() {
    const is = fingerprint(paths);
    const settled = is === seen;
    seen = is;
    if (is === started || !settled) return null;
    const there = versionOf(dir);
    const has = now();
    const times = back.get(there) ?? 0;
    const wanted = !!there && (!older(there, mine) || (has ? older(has, mine) : times >= TRIES));
    const mix = wanted && !together(is);
    if (wanted && !mix) return "restart";
    try {
      if (!putFiles(dir, files)) return null;
      seen = started;
      back.set(there, times + 1);
      log(mix || !there ? `these files didn't belong together: ${mine} is back` : `an older session put version ${there} here: ${mine} is back`);
    } catch (e) {
      log("couldn't put the agent's files back", e.message);
    }
    return null;
  };
}
