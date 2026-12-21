// What the line under the prompt reads (hooks/register.mjs draws it, line.mjs words it). Written here by the hooks, the
// CLI and the agent: small files with ids, times and project names, never anyone's words. Node built-ins only: launchd runs a copy.
//
//   sessions/<session>.json     which chat a session is on Prtl, and whether it's shared
//   asks/<session>--<n>.json    a question of that session's is open on Prtl; `at` is when Prtl last said so
//   agent-link.json             the agent's mark, written every few seconds: is its connection to Prtl up
//   chats/, outbox/             what was sent and what waits (outbox.mjs)
//   sent.jsonl                  the questions sent from here: which project, when, and when the answer was picked up.
//                               For `prtl status`: Prtl's own list of open questions has neither

import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const safe = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(s);

function write(dir, name, value) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.tmp-${process.pid}-${name}`);
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    renameSync(tmp, join(dir, name)); // whole or not at all: the line may be reading it
  } catch {} // the line then says what it last knew for sure, or nothing
}

/** `shared`: true, false, or null while Prtl hasn't said. Written only when it changed. */
export function noteSession(configDir, sessionId, value) {
  if (!safe(sessionId)) return;
  const dir = join(configDir, "sessions");
  const next = JSON.stringify(value);
  try {
    if (readFileSync(join(dir, `${sessionId}.json`), "utf8") === next) return;
  } catch {}
  write(dir, `${sessionId}.json`, value);
}

/**
 * Prtl just said this session's question is open (`open`), or it's over. One file per question, so they can be counted:
 * a hook asks one, so its process names it; the MCP proxy can wait for several and passes their ids.
 */
export function noteAsk(configDir, sessionId, open, which = process.pid) {
  if (!safe(sessionId) || !safe(String(which))) return;
  const name = `${sessionId}--${which}.json`;
  if (open) write(join(configDir, "asks"), name, { at: Date.now() });
  else rmSync(join(configDir, "asks", name), { force: true });
}

/** The agent's mark. `since`: when the connection last went up or down. */
export const noteLink = (configDir, link) => write(configDir, "agent-link.json", { ...link, at: Date.now() });

const SENT = "sent.jsonl";
const SENT_MAX = 200_000; // over a thousand questions

/** One line per fact, added to the end, because hooks run side by side. */
function addSent(configDir, facts) {
  const file = join(configDir, SENT);
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    appendFileSync(file, facts.map((f) => `${JSON.stringify(f)}\n`).join(""), { mode: 0o600 });
    if (statSync(file).size <= SENT_MAX) return;
    const tmp = join(configDir, `.tmp-${process.pid}-${SENT}`);
    writeFileSync(tmp, readFileSync(file, "utf8").slice(-SENT_MAX / 2), { mode: 0o600 }); // sentAsks skips the cut line
    renameSync(tmp, file);
  } catch {} // `prtl status` then says less about it
}

/** A question went to Prtl from this Mac. */
export function noteSent(configDir, askId, project) {
  if (safe(askId)) addSent(configDir, [{ id: askId, project: project ?? null, at: Date.now() }]);
}

/** Prtl handed these answers over just now. One that was picked up before keeps its time. */
export function notePickedUp(configDir, answers) {
  const sent = sentAsks(configDir);
  const fresh = answers.filter((a) => a?.status === "answered" && sent.has(a.ask_id) && !sent.get(a.ask_id).delivered);
  if (fresh.length) addSent(configDir, fresh.map((a) => ({ id: a.ask_id, delivered: Date.now() })));
}

/** ask id → {project, at, delivered?} */
export function sentAsks(configDir) {
  const asks = new Map();
  let text = "";
  try {
    text = readFileSync(join(configDir, SENT), "utf8");
  } catch {}
  for (const line of text.split("\n")) {
    try {
      const { id, ...fact } = JSON.parse(line);
      if (fact.at || asks.has(id)) asks.set(id, { ...fact, ...asks.get(id) }); // the first line about a thing stands
    } catch {}
  }
  return asks;
}

export function forgetStatus(configDir) {
  for (const n of ["sessions", "asks"]) rmSync(join(configDir, n), { recursive: true, force: true });
  for (const n of ["agent-link.json", SENT]) rmSync(join(configDir, n), { force: true });
}
