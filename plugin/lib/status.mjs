// What the line under the prompt reads (hooks/register.mjs draws it, line.mjs words it). Written here by the hooks, the
// CLI and the agent: small files with ids and times, never anyone's words. Node built-ins only: launchd runs a copy.
//
//   sessions/<session>.json     which chat a session is on Prtl, and whether it's shared
//   asks/<session>--<pid>.json  a question of that session's is open on Prtl; `at` is when Prtl last said so
//   agent-link.json             the agent's mark, written every few seconds: is its connection to Prtl up
//   chats/, outbox/             what was sent and what waits (outbox.mjs)

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/** Prtl just said this session's question is open (`open`), or it's over. One file per process that waits. */
export function noteAsk(configDir, sessionId, open) {
  if (!safe(sessionId)) return;
  const name = `${sessionId}--${process.pid}.json`;
  if (open) write(join(configDir, "asks"), name, { at: Date.now() });
  else rmSync(join(configDir, "asks", name), { force: true });
}

/** The agent's mark. `since`: when the connection last went up or down. */
export const noteLink = (configDir, link) => write(configDir, "agent-link.json", { ...link, at: Date.now() });

export function forgetStatus(configDir) {
  for (const n of ["sessions", "asks"]) rmSync(join(configDir, n), { recursive: true, force: true });
  rmSync(join(configDir, "agent-link.json"), { force: true });
}
