#!/usr/bin/env node
// Steer delivery: the owner's messages from Prtl reach a running session at its next tool call.
//
// Registered as a synchronous PostToolUse hook, so it stays tiny: node:fs, node:path and node:os only, no network,
// and a session with nothing waiting costs one stat. The Prtl agent writes one file per message,
// <config dir>/inbox/<session_id>/<event_seq>.json ({event_seq, text, attachments: [relative paths], at, cwd?}), each
// atomically (temp file, then rename). This claims each file by renaming it (atomic: two hooks never deliver the same
// message, and a message the agent adds while we read is simply taken next time), prints
// hookSpecificOutput.additionalContext, and leaves <config dir>/inbox/delivered/<session_id>-<event_seq>.json for the
// agent to report. Never throws, never prints anything else.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const configDir = () => process.env.PRTL_CONFIG_DIR ?? join(homedir(), ".config", "prtl");

/** What Claude Code shows of a hook's words (its own limit is 10 000 characters). */
const MAX_WORDS = 9500;

/**
 * Takes the waiting messages for a session, oldest first, as many as Claude is shown at once (the rest at the next step):
 * {text, seqs, from, answers?} or null. from: "lead" when they're all the project's coordinator's. answers: what the
 * owner answered to Claude's questions, in Prtl's words.
 */
export function takeInbox(sessionId, cwd, dir = configDir()) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) return null;
  const inbox = join(dir, "inbox");
  const box = join(inbox, sessionId);
  if (!existsSync(box)) return null;
  let names = [];
  try {
    names = readdirSync(box).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return null;
  }
  names.sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
  const entries = [];
  let size = 200; // the headings
  for (const name of names) {
    const file = join(box, name);
    const mine = `${file}.${process.pid}.taking`;
    try {
      renameSync(file, mine);
    } catch {
      continue; // another hook took this one
    }
    try {
      const v = JSON.parse(readFileSync(mine, "utf8"));
      if (v && typeof v === "object" && !Array.isArray(v)) {
        size += JSON.stringify([v.text, v.attachments]).length;
        if (entries.length && size > MAX_WORDS) {
          renameSync(mine, file);
          break;
        }
        entries.push(v);
      }
    } catch {}
    rmSync(mine, { force: true });
  }
  try {
    rmdirSync(box); // only when empty; a message that arrived meanwhile keeps it
  } catch {}
  if (!entries.length) return null;
  const seqs = [];
  const lines = [];
  const answers = [];
  for (const e of entries) {
    const text = String(e.text ?? "").trim();
    if (text) (e.about === "answer" ? answers : lines).push(text);
    const files = (Array.isArray(e.attachments) ? e.attachments : []).filter((a) => typeof a === "string" && a).map((a) => resolve(e.cwd ?? cwd ?? ".", a));
    if (files.length) lines.push(`(attached files: ${files.join(", ")})`);
    if (e.event_seq !== undefined) seqs.push(e.event_seq);
  }
  try {
    mkdirSync(join(inbox, "delivered"), { recursive: true, mode: 0o700 });
    for (const seq of seqs) writeFileSync(join(inbox, "delivered", `${sessionId}-${seq}.json`), JSON.stringify({ session_id: sessionId, event_seq: seq, at: new Date().toISOString() }));
  } catch {}
  if (!lines.length && !answers.length) return null;
  const from = entries.every((e) => e.from === "lead") ? "lead" : "owner";
  return { text: lines.join("\n"), seqs, from, ...(answers.length ? { answers: answers.join("\n") } : {}) };
}

/** Taken messages as Claude is told of them: whose words they are, and Prtl's own (the answers) apart from them. */
export function wordsOf({ text, from = "owner", answers }, doing = "working") {
  const who = from === "lead" ? `This came through Prtl while you were ${doing}.` : `The owner sent this from Prtl while you were ${doing} (their words):`;
  const said = [...(text ? [`${who} ${text}`] : []), ...(answers ? [`From Prtl: ${answers}`] : [])].join("\n\n");
  const cut = "… (cut here: too long for one hook)";
  return said.length > MAX_WORDS ? said.slice(0, MAX_WORDS - cut.length) + cut : said;
}

/** The hook's stdout for taken messages. */
export const contextFor = (got) => ({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: wordsOf(got) } });

function main() {
  let input = {};
  try {
    input = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {}
  const got = takeInbox(input.session_id, input.cwd);
  if (got) process.stdout.write(JSON.stringify(contextFor(got)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch {}
}
