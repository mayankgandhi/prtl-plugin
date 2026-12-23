// A pull request as GitHub has it now, through `gh`, by its address: no worktree needed, only some folder to run in.
// Prtl asks when its owner opens a chat (server/src/pr-refresh.ts). What went wrong comes back as a reason the phone has
// words for, never as a pull request that might be old.
import { existsSync } from "node:fs";
import { homedir } from "node:os";

export const PR_FIELDS = "number,title,url,state,isDraft,baseRefName,headRefName,headRefOid,statusCheckRollup,mergeable,additions,deletions,changedFiles";

/** The first of these folders that's still there: the chat's worktree, else the project's own. */
export const firstFolder = (folders) => (Array.isArray(folders) ? folders : []).find((f) => typeof f === "string" && f && existsSync(f)) ?? null;

/** `gh` exits with 4 when nobody is signed in (or the sign-in no longer works). */
const GH_SIGNED_OUT = 4;

function whyNot(e) {
  if (e.code === "ENOENT") return { ok: false, reason: "gh_missing", error: "The GitHub CLI isn't installed on this Mac: brew install gh" };
  const words = String(e.text ?? e.message ?? e);
  if (e.code === GH_SIGNED_OUT || /gh auth login|HTTP 401|Bad credentials/i.test(words)) return { ok: false, reason: "gh_signed_out", error: "The GitHub CLI isn't signed in on this Mac: gh auth login" };
  return { ok: false, reason: "failed", error: words.trim().split("\n")[0].slice(0, 300) };
}

/**
 * cmd: { number, url, folders }. `stdout` runs a command and gives its output; `map` turns gh's JSON into Prtl's.
 * Without an address the number needs a folder of the repository.
 */
export async function lookAtPullRequest(cmd, { stdout, map }) {
  const url = /^https:\/\/[^\s]+\/pull\/\d+$/.test(cmd.url ?? "") ? cmd.url : null;
  const folder = firstFolder(cmd.folders);
  if (!url && !(folder && Number.isInteger(cmd.number))) return { ok: false, reason: "failed", error: "There's no pull request to look at" };
  try {
    const v = JSON.parse(await stdout("gh", ["pr", "view", url ?? String(cmd.number), "--json", PR_FIELDS], { cwd: folder ?? homedir() }));
    return v?.number ? { ok: true, pr: map(v) } : { ok: false, reason: "failed", error: "GitHub didn't say anything about it" };
  } catch (e) {
    return whyNot(e);
  }
}
