// The Prtl agent as launchd's job: which Node it's started with, whether it runs, and putting it right after an upgrade
// took its Node away. Node built-ins only: launchd runs a copy.
//
// process.execPath is the folder of one version (/opt/homebrew/Cellar/node/26.3.0/bin/node), and Homebrew and mise
// delete that folder when they upgrade. So the plist names the link they keep up to date.
//
// Every SessionStart looks at the plist (needsHeal: files only, so it's quick). When something is wrong, a process of
// its own puts it right (heal): launchd reads a plist only when it loads the job, so the job is loaded again, once the
// agent is idle. An agent you turned off stays off.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LINK_FRESH_MS, PROGRAM, programIn } from "./line.mjs";

export const LABEL = "live.chance.prtl.agent";
export const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const DOMAIN = `gui/${process.getuid()}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────────── a Node that stays ─────────────

/** What the README and the installer ask for */
export const OLDEST_NODE = 22;
/**
 * One version's own folder → the links its manager moves along when it upgrades. nvm and fnm have one only if you set
 * it. Volta and asdf have none, only programs that look for Node each time (asdf's is a shell script); like nvm and fnm,
 * they leave the old version's folder there when you upgrade.
 */
const LINKS = [
  [/^(.*)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/, ([, at, name]) => (name === "node" ? [`${at}/bin/node`, `${at}/opt/node/bin/node`] : [`${at}/opt/${name}/bin/node`, `${at}/bin/node`])],
  [/^(.*\/installs\/node)\/(\d+)\.\d+\.\d+\/bin\/node$/, ([, at, major]) => [`${at}/latest/bin/node`, `${at}/${major}/bin/node`]], // mise
  [/^(.*)\/versions\/node\/v[^/]+\/bin\/node$/, ([, at]) => [`${at}/current/bin/node`]], // nvm
  [/^(.*)\/node-versions\/v[^/]+\/installation\/bin\/node$/, ([, at]) => [`${at}/aliases/default/bin/node`]], // fnm
];
const linksOf = (node) => {
  for (const [is, links] of LINKS) if (is.test(node)) return links(is.exec(node));
  return [];
};
const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};
/** Does it run, from where launchd would start it, and is it new enough? */
function runs(node) {
  const r = spawnSync(node, ["-p", "process.versions.node"], { cwd: "/", env: { HOME: homedir(), PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 5000 });
  return r.status === 0 && parseInt(r.stdout, 10) >= OLDEST_NODE;
}

/** The link that leads to this Node, or, once an upgrade took it, to the one that came for it. Null when there's none. */
export function lasting(node) {
  const links = linksOf(node).filter(existsSync);
  const here = real(node);
  return [...links.filter((l) => here && real(l) === here), ...links.filter((l) => !here || real(l) !== here)].find(runs) ?? null;
}
/** The Node to name for later: in a file, or by a program that runs on for days. */
export const nodeToKeep = () => lasting(process.execPath) ?? process.execPath;

// ───────────── the plist ─────────────

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&amp;/g, "&");
const PATHS = /(<key>PATH<\/key>\s*<string>)([^<]*)(<\/string>)/;

const readPlist = () => {
  try {
    return readFileSync(PLIST, "utf8");
  } catch {
    return null; // off
  }
};
/** Whole or not at all: launchd reads it when you log in. */
export function writePlist(text) {
  mkdirSync(dirname(PLIST), { recursive: true });
  const next = `${PLIST}.${process.pid}.new`;
  writeFileSync(next, text);
  renameSync(next, PLIST);
}
export function plistFor({ args, env, log }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${esc(a)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${esc(v)}</string>`).join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${esc(log)}</string>
  <key>StandardErrorPath</key><string>${esc(log)}</string>
</dict></plist>
`;
}
/** The same plist with another Node, and its folder in PATH in the old one's place. */
function withNode(text, node) {
  const was = dirname(programIn(text));
  const path = (all) => [...new Set(unesc(all).split(":").map((d) => (d === was ? dirname(node) : d)))].join(":");
  return text.replace(PROGRAM, (_, a, _node, z) => a + esc(node) + z).replace(PATHS, (_, a, all, z) => a + esc(path(all)) + z);
}

// ───────────── launchd ─────────────

const launchctl = (...args) => execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });

/** What launchd holds of the agent: {running, program}, or null when it's not loaded, or loaded from another home. */
export function job() {
  try {
    const out = launchctl("print", `${DOMAIN}/${LABEL}`);
    const says = (key) => new RegExp(`^\\s*${key} = (.+)$`, "m").exec(out)?.[1].trim();
    const from = says("path");
    if (from && from !== PLIST && real(from) !== real(PLIST)) return null;
    return { running: says("state") === "running", program: says("program") ?? null };
  } catch {
    return null;
  }
}
export function unload() {
  if (!job()) return; // not loaded, or not this home's
  try {
    launchctl("bootout", `${DOMAIN}/${LABEL}`);
  } catch {} // it just went
}
/** bootout returns before the old one is gone; bootstrap fails ("5: Input/output error") until it is. */
export async function load() {
  for (let i = 0; ; i++) {
    try {
      return void launchctl("bootstrap", DOMAIN, PLIST);
    } catch (e) {
      if (i >= 10) throw new Error(`launchctl couldn't load ${PLIST}: ${String(e.stderr || e.message).trim()}`);
      await sleep(400);
      if (!existsSync(PLIST)) return; // turned off meanwhile
    }
  }
}

// ───────────── putting it right ─────────────

/**
 * Left in the config folder while the job still has to be loaded again. "waiting": for the agent to be idle.
 * "loading": it's unloaded by us, not by you, so one that was cut off here is loaded by the next.
 */
const reloadFile = (dir) => join(dir, "agent-reload");
const LOCK = "agent-heal.lock";
const HEAL_MS = Number(process.env.PRTL_HEAL_MS) || 10 * 60_000;
const HEAL_LOOK_MS = Number(process.env.PRTL_HEAL_LOOK_MS) || 2000;

const read = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
/** The agent's mark (status.mjs), while it's fresh: it's running, and since 0.9.0 it says whether it's busy. */
function mark(dir) {
  try {
    const m = JSON.parse(read(join(dir, "agent-link.json")));
    return Date.now() - m.at < LINK_FRESH_MS && !m.refused ? m : null;
  } catch {
    return null;
  }
}
export const forgetReload = (dir) => rmSync(reloadFile(dir), { force: true });

/** From files alone: is there something to look into? */
export function needsHeal(dir) {
  const node = programIn(readPlist());
  return !!node && (!existsSync(node) || linksOf(node).some(existsSync) || existsSync(reloadFile(dir)) || !mark(dir));
}
export function startHeal(dir) {
  if (!needsHeal(dir)) return;
  spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "agent.mjs"), "heal"], { detached: true, stdio: "ignore" })
    .on("error", () => {}) // the next session tries again
    .unref();
}

/** Names a Node that stays in the plist. True when it changed: launchd has yet to read it. */
export function healPlist(dir) {
  const text = readPlist();
  const node = programIn(text);
  if (!node) return false;
  // By the Node it had, not the session's: a session in a project with another one doesn't change the agent's.
  const next = lasting(node) ?? (runs(node) ? node : [lasting(process.execPath), process.execPath].find((n) => n && runs(n)));
  if (!next || next === node || !existsSync(PLIST)) return false;
  writePlist(withNode(text, next));
  if (!existsSync(reloadFile(dir))) writeFileSync(reloadFile(dir), "waiting", { mode: 0o600 });
  return true;
}

/** One at a time: a lock whose process is gone doesn't count. */
function lock(dir) {
  const file = join(dir, LOCK);
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
      return () => rmSync(file, { force: true });
    } catch {}
    try {
      process.kill(Number(read(file)) || 0x7fffffff, 0);
      return null;
    } catch {
      rmSync(file, { force: true });
    }
  }
  return null;
}

export async function heal(dir, { log = () => {} } = {}) {
  const unlock = lock(dir);
  if (!unlock) return;
  try {
    const file = reloadFile(dir);
    if (healPlist(dir)) log(`the agent's Node is now ${programIn(readPlist())}`);
    for (const end = Date.now() + HEAL_MS; Date.now() < end; await sleep(HEAL_LOOK_MS)) {
      const node = programIn(readPlist());
      if (!node) return forgetReload(dir); // you turned it off
      const held = job();
      if (!held && read(file) !== "loading") return forgetReload(dir); // not loaded, and not by us: it stays off
      if (held?.running && (held.program ?? node) === node) return forgetReload(dir);
      if (!runs(node)) return; // it wouldn't start either
      // One that runs is left alone until it says it's idle. Older versions don't say, and end themselves when the
      // plugin was updated.
      if (held?.running && mark(dir)?.busy !== false) continue;
      writeFileSync(file, "loading", { mode: 0o600 });
      if (held) unload();
      await load();
      forgetReload(dir);
      return log("the agent was loaded again");
    }
  } finally {
    unlock();
  }
}

/** Why the agent doesn't run, for `prtl status`: off | gone (its Node) | node (it doesn't run) | stopped. Null when it runs. */
export function whyNot() {
  const held = job();
  if (held?.running) return null;
  const named = programIn(readPlist());
  if (!named) return "off";
  const node = held?.program ?? named;
  return runs(node) ? "stopped" : existsSync(node) ? "node" : "gone";
}
