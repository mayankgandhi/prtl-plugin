// What is running on this Mac: the full list of Claude Code sessions, as Prtl shows it.
//
// `claude agents --json` is the truth. Claude Code also keeps a small file per process (~/.claude/sessions/<pid>.json);
// it isn't documented, so it's only read for two things the list doesn't say (is it a script's own run, did Claude make
// the name up) and watched as a hint to look sooner. With none of those files everything still works, more slowly.
import { mkdirSync, readFileSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

export const sessionsDir = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "sessions");

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

/**
 * The repository a folder is part of, so a worktree counts as its repo: `root` is the main checkout, `home` the same
 * folder inside it (…/wt/apps/web → …/repo/apps/web). Null outside git, and for a repository that is your whole home
 * folder (dotfiles). A submodule is a repository of its own. Reads .git only, never runs git.
 */
export function repoOf(cwd, userHome = homedir()) {
  if (!String(cwd ?? "").startsWith("/")) return null;
  for (let top = resolve(cwd); top !== userHome && top !== dirname(top); top = dirname(top)) {
    const dotGit = join(top, ".git");
    let pointer;
    try {
      pointer = readFileSync(dotGit, "utf8");
    } catch (e) {
      if (e.code === "EISDIR") return { root: top, home: resolve(cwd) }; // the main checkout
      if (e.code === "ENOENT" || e.code === "ENOTDIR") continue;
      return null; // macOS privacy, or a folder we can't read
    }
    // A worktree's .git is a file: "gitdir: <repo>/.git/worktrees/<name>".
    const common = /^gitdir: (.+?)\/worktrees\/[^/]+\/?\s*$/.exec(pointer)?.[1];
    if (!common) return { root: top, home: resolve(cwd) };
    const at = resolve(top, common);
    const root = basename(at) === ".git" ? dirname(at) : at.replace(/\.git$/, "");
    return { root, home: join(root, relative(top, resolve(cwd))) };
  }
  return null;
}

/**
 * The request a session belongs to, from runs.json: by its folder or its id, as the hooks see it (prtl.mjs detectRun).
 * One that began with /clear inside a request (cleared.json) is a conversation of its own.
 */
export function runOf(map, cleared, cwd, sessionId) {
  if (cleared?.[sessionId]) return null;
  // portal-: folders made before Prtl had its name.
  const own = String(cwd ?? "").split("/").findLast((d) => /^(prtl|portal)-[a-z0-9]+$/.test(d) && map?.[d]?.run_id);
  return (own ? map[own] : map?._sessions?.[sessionId])?.run_id ?? null;
}

/**
 * The sessions with a live process, from `claude agents --json` output; null when that isn't a list (say nothing then,
 * rather than end chats that are fine). `bgRuns` maps a background session's short id to the request it was started for.
 */
export function liveSessions(list, { dir = sessionsDir(), runs = {}, cleared = {}, bgRuns = {} } = {}) {
  if (!Array.isArray(list)) return null;
  const out = new Map();
  for (const a of list) {
    if (!a?.pid || typeof a.sessionId !== "string" || !a.sessionId) continue;
    const file = readJson(join(dir, `${a.pid}.json`));
    // A script's own run of Claude (claude -p, the Agent SDK) is nobody's chat.
    if (/^sdk\b/.test(file?.entrypoint ?? "")) continue;
    const cwd = typeof a.cwd === "string" ? a.cwd : "";
    const name = typeof a.name === "string" ? a.name.trim().slice(0, 80) : "";
    // "portal-f8": the folder and two digits, which Claude Code uses until the session has a real name.
    const made = file?.sessionId === a.sessionId && file.nameSource ? file.nameSource === "derived" : name.replace(/-[0-9a-f]{2}$/, "") === basename(cwd) && name !== basename(cwd);
    const s = {
      session_id: a.sessionId,
      pid: a.pid,
      cwd,
      kind: a.kind === "background" ? "background" : "interactive",
      name: made || !name ? null : name,
      status: ["busy", "waiting", "idle"].includes(a.status) ? a.status : null,
      waiting_for: typeof a.waitingFor === "string" ? a.waitingFor.slice(0, 200) : null,
      started_at: Number.isFinite(a.startedAt) ? a.startedAt : null,
      run_id: cleared?.[a.sessionId] ? null : ((a.id && bgRuns[a.id]) || runOf(runs, cleared, cwd, a.sessionId)),
    };
    // One conversation open in two windows is one chat: the window opened last speaks for it.
    const other = out.get(s.session_id);
    if (!other || (s.started_at ?? 0) >= (other.started_at ?? 0)) out.set(s.session_id, s);
  }
  return [...out.values()].sort((a, b) => a.session_id.localeCompare(b.session_id));
}

/**
 * Calls `hint` soon after a session's process comes, goes or changes state. Returns a function that stops it.
 */
export function watchSessions(hint, { dir = sessionsDir(), wait = 150, log = () => {} } = {}) {
  let timer = null;
  let w = null;
  try {
    mkdirSync(dir, { recursive: true });
    w = watch(dir, () => {
      timer ??= setTimeout(() => {
        timer = null;
        hint();
      }, wait);
    });
    w.on("error", (e) => log("sessions watch", e.message));
  } catch (e) {
    log("sessions watch failed", e.message); // the regular look still covers it
  }
  return () => {
    clearTimeout(timer);
    w?.close();
  };
}
