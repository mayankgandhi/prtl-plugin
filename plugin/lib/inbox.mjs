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

/** Takes the waiting messages for a session, oldest first: {text, seqs, from} or null. from: "lead" when they're all the project's coordinator's. */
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
      if (v && typeof v === "object" && !Array.isArray(v)) entries.push(v);
    } catch {}
    rmSync(mine, { force: true });
  }
  try {
    rmdirSync(box); // only when empty; a message that arrived meanwhile keeps it
  } catch {}
  if (!entries.length) return null;
  const seqs = [];
  const lines = [];
  for (const e of entries) {
    const text = String(e.text ?? "").trim();
    if (text) lines.push(text);
    const files = (Array.isArray(e.attachments) ? e.attachments : []).filter((a) => typeof a === "string" && a).map((a) => resolve(e.cwd ?? cwd ?? ".", a));
    if (files.length) lines.push(`(attached files: ${files.join(", ")})`);
    if (e.event_seq !== undefined) seqs.push(e.event_seq);
  }
  try {
    mkdirSync(join(inbox, "delivered"), { recursive: true, mode: 0o700 });
    for (const seq of seqs) writeFileSync(join(inbox, "delivered", `${sessionId}-${seq}.json`), JSON.stringify({ session_id: sessionId, event_seq: seq, at: new Date().toISOString() }));
  } catch {}
  if (!lines.length) return null;
  return { text: lines.join("\n"), seqs, from: entries.every((e) => e.from === "lead") ? "lead" : "owner" };
}

/** The hook's stdout for a taken message. Written as the owner's words, factual, under the 10 000-character cap. */
export function contextFor(text, from = "owner") {
  const who = from === "lead" ? "This came through Prtl while you were working." : "The owner sent this from Prtl while you were working (their words):";
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: `${who} ${text}`.slice(0, 9500),
    },
  };
}

function main() {
  let input = {};
  try {
    input = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {}
  const got = takeInbox(input.session_id, input.cwd);
  if (got?.text) process.stdout.write(JSON.stringify(contextFor(got.text, got.from)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch {}
}
