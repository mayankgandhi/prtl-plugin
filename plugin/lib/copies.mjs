// A request's worktree is its copy of the code. It's removed only when nothing in it would be lost (the branch and the
// conversation stay), and put back from the branch when you write to the chat again (docs/concepts/sessions.md).

import { execFile } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Only a worktree Prtl made is ever removed. */
export const OURS = /\/\.claude\/worktrees\/prtl-[a-z0-9]+$/;
/** Files Prtl and Claude Code put there themselves: not your work. */
const HOUSEKEEPING = [".prtl/", ".claude/settings.local.json"];

const sh = (cmd, args, opts = {}) =>
  new Promise((res, rej) => {
    execFile(cmd, args, { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, out, errOut) => {
      if (!err) return res(String(out ?? ""));
      rej(Object.assign(new Error(String(errOut ?? "").trim().split("\n")[0] || err.message), { code: err.code }));
    });
  });
const git = (cwd, ...a) => sh("git", ["-C", cwd, ...a]);
const has = (cwd, ref) => git(cwd, "rev-parse", "--verify", "--quiet", ref).then(() => true, () => false);
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export const repoTop = (path) => path.split("/.claude/worktrees/")[0];

/** The files changed here since the last commit, without Prtl's and Claude Code's own. */
async function changed(path, opts) {
  return (await sh("git", ["-C", path, "status", "--porcelain", "-z", "--untracked-files=all"], opts))
    .split("\0")
    .filter((l) => l.length > 3 && /^[ MADRCTU?!]{2} /.test(l))
    .map((l) => l.slice(3))
    .filter((f) => !HOUSEKEEPING.some((h) => f === h || f.startsWith(h)));
}

/**
 * How many changed files a request's own worktree holds, for the server to say what a stop left ({files}). Nothing
 * for any other folder, where they may be yours, and when git can't say soon: the stop is heard of first.
 */
export async function filesLeft(path) {
  if (!path || !OURS.test(path) || !existsSync(path)) return {};
  return changed(path, { timeout: 5000 }).then((f) => ({ files: f.length }), () => ({}));
}

/**
 * What would be lost with this worktree, in words ("2 files aren't committed"); null when everything in it is saved:
 * committed, and pushed (or merged as it is, when the pull request's branch is already gone). When in doubt, it says so:
 * the copy stays.
 */
export async function unsaved(path, branch) {
  try {
    const files = await changed(path);
    if (files.length) return `${count(files.length, "file isn't", "files aren't")} committed`;
    // With nowhere to push to, what's only on this worktree's branch counts.
    const elsewhere = (await git(path, "remote")).trim() ? ["--remotes"] : [...(branch ? [`--exclude=${branch}`] : []), "--branches"];
    const ahead = Number((await git(path, "rev-list", "--count", "HEAD", "--not", ...elsewhere)).trim());
    if (!ahead) return null;
    const head = (await git(path, "rev-parse", "HEAD")).trim();
    if (await mergedAs(path, branch, head)) return null;
    return `${count(ahead, "commit isn't", "commits aren't")} pushed`;
  } catch (e) {
    return `it couldn't be checked (${e.message.slice(0, 120)})`;
  }
}

/** GitHub merged a pull request whose last commit is this one (a squash merge deletes the branch it was pushed to). */
async function mergedAs(path, branch, head) {
  if (!branch) return false;
  try {
    const prs = JSON.parse(await sh("gh", ["pr", "list", "--head", branch, "--state", "merged", "--json", "headRefOid"], { cwd: path }));
    return prs.some((p) => p.headRefOid === head);
  } catch {
    return false;
  }
}

/** Removes a worktree `unsaved` found nothing in. Never forced: git itself refuses if something appeared since. */
export async function removeCopy(path) {
  const top = repoTop(path);
  for (const h of HOUSEKEEPING) rmSync(join(path, h), { recursive: true, force: true });
  // Claude Code locks the worktrees it works in.
  await git(top, "worktree", "unlock", path).catch(() => {});
  await git(top, "worktree", "remove", path);
}

/**
 * Puts a removed worktree back where it was, on its branch: the local one, else the remote's, else (both deleted after
 * a merge) a new branch of that name off the default branch.
 */
export async function restoreCopy(path, branch) {
  if (existsSync(path)) return;
  if (!OURS.test(path) || !branch || branch.startsWith("-")) throw new Error(`The request's folder ${path} is gone on this Mac`);
  const top = repoTop(path);
  await git(top, "worktree", "prune").catch(() => {});
  await git(top, "fetch", "--quiet", "origin").catch(() => {});
  if (await has(top, `refs/heads/${branch}`)) return void (await git(top, "worktree", "add", path, branch));
  if (await has(top, `refs/remotes/origin/${branch}`)) return void (await git(top, "worktree", "add", "--track", "-b", branch, path, `origin/${branch}`));
  const base = (await has(top, "refs/remotes/origin/HEAD")) ? "origin/HEAD" : "HEAD";
  await git(top, "worktree", "add", "--no-track", "-b", branch, path, base);
}
