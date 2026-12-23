// What Claude said in a session, from its transcript: what Prtl hasn't been told yet, and what it said last. Read by the
// hooks (prtl.mjs) and the agent (agent.mjs). Node built-ins only: launchd runs a copy.
//
// Each entry of a transcript has an id that stays its own, also in the copy `claude --resume` makes. That id is what
// "you had seen the last thing Claude said" is shown by (server/src/own-words.ts), never the words: they can be said twice.
import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const MAX_MESSAGE_CHARS = 20_000;
const FIRST_LOOK_BYTES = 200_000; // a session we meet mid-way: only its recent end, never the whole history
const MAX_READ_BYTES = 4_000_000;
const STATE_KEEP_MS = 7 * 86_400_000;

/** Where Claude Code keeps its own things. */
export const claudeDir = (home = homedir()) => process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
/** Where it keeps a folder's conversations: the path with everything but letters and digits as "-". */
export const transcriptPath = (cwd, session, home = homedir()) => join(claudeDir(home), "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${session}.jsonl`);
export const safeId = (s) => (typeof s === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(s) ? s : null);
const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};

/** Read-modify-write of one per-session table file (transcripts.json, tasks.json); old entries fall away. */
export function patchTable(path, sessionId, update, log = () => {}) {
  try {
    const all = readJson(path) ?? {};
    const now = Date.now();
    for (const [k, v] of Object.entries(all)) if (!(now - (v?.at ?? 0) < STATE_KEEP_MS)) delete all[k];
    const next = update(all[sessionId]);
    all[sessionId] = { ...next, at: now };
    const keys = Object.keys(all);
    if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete all[k];
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(all, null, 2), { mode: 0o600 });
    return all[sessionId];
  } catch (e) {
    log("table error", path, e.message);
    return null;
  }
}

/** Bytes of a file. */
function bytes(file, offset, length) {
  const buf = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try {
    return buf.subarray(0, readSync(fd, buf, 0, length, offset));
  } finally {
    closeSync(fd);
  }
}

/** Claude's words in these lines, oldest first: [{uuid: "<entry's id>:<block>", text, at}]. */
function wordsIn(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"assistant"')) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e?.type !== "assistant" || e.isSidechain || typeof e.uuid !== "string" || !Array.isArray(e.message?.content)) continue;
    // "No response requested.": Claude Code's own line where a step was cut off. What it says of a failed request does count.
    if (e.message.model === "<synthetic>" && !e.isApiErrorMessage) continue;
    e.message.content.forEach((b, i) => {
      const said = b?.type === "text" && typeof b.text === "string" ? b.text.trim() : "";
      if (said) out.push({ uuid: `${e.uuid}:${i}`, text: said, at: Date.parse(e.timestamp) || null });
    });
  }
  return out;
}

/**
 * Claude's new words in the transcript since the last look: [{uuid, text, at}]. The offset per session lives in
 * transcripts.json and moves before they're saved to go out (outbox.mjs keeps them until Prtl has them); it restarts at 0
 * when the file shrank. `skip` is the text of the block that is the result.
 * `met`: only for a session whose place is known.
 */
export function newWords(configDir, sessionId, file, { skip = null, prime = false, met = false, log = () => {} } = {}) {
  const table = join(configDir, "transcripts.json");
  const sid = safeId(sessionId);
  if (!sid || typeof file !== "string" || !file) return [];
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return [];
  }
  const known = readJson(table)?.[sid];
  const upTo = (offset) => patchTable(table, sid, () => ({ offset }), log);
  if (prime) {
    // SessionStart: what is already in the file (a resumed conversation) is history, not news.
    if (!known) upTo(size);
    return [];
  }
  // Its hooks never looked, or too long ago to say: what's there may all be old.
  if (met && typeof known?.offset !== "number") return [];
  let offset = typeof known?.offset === "number" ? known.offset : Math.max(0, size - FIRST_LOOK_BYTES);
  if (size < offset) offset = 0;
  if (size === offset) {
    if (!known || known.offset !== offset) upTo(offset);
    return [];
  }
  let buf;
  try {
    buf = bytes(file, offset, Math.min(size - offset, MAX_READ_BYTES));
  } catch (e) {
    log("transcript read", e.message);
    return [];
  }
  // Only whole lines count; a half-written last line waits for the next look. A first look starting mid-line skips it.
  let start = 0;
  if (!known && offset > 0) {
    const nl = buf.indexOf(10);
    start = nl < 0 ? buf.length : nl + 1;
  }
  const end = buf.lastIndexOf(10) + 1;
  upTo(offset + Math.max(end, start));
  if (end <= start) return [];
  const want = typeof skip === "string" ? skip.trim() : null;
  return wordsIn(buf.subarray(start, end).toString("utf8"))
    .filter((m) => !want || m.text !== want)
    .map((m) => ({ ...m, text: m.text.length > MAX_MESSAGE_CHARS ? `${m.text.slice(0, MAX_MESSAGE_CHARS - 1)}…` : m.text }));
}

/** The last thing Claude said in this transcript: {uuid, text, at}; null when it said nothing, or that can't be read. */
export function lastSaid(file) {
  try {
    const { size } = statSync(file);
    if (!size || bytes(file, size - 1, 1)[0] !== 10) return null; // it's being written right now
    for (let length = Math.min(size, 65_536); length > 0; length = Math.min(size, length * 8)) {
      const buf = bytes(file, size - length, length);
      const nl = length < size ? buf.indexOf(10) : -1; // starting mid-line: that one isn't whole
      const last = nl < 0 && length < size ? undefined : wordsIn(buf.subarray(nl + 1).toString("utf8")).at(-1);
      if (last) return last;
      if (length === size) return null;
    }
  } catch {}
  return null;
}

/** Where a session's transcript is: with its folder's, or, when that was given another way, wherever its id is. */
export function transcriptOf(sessionId, cwd, home = homedir()) {
  if (!safeId(sessionId)) return null;
  const there = (file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (cwd) {
    let real = cwd;
    try {
      real = realpathSync(cwd);
    } catch {}
    const file = transcriptPath(real, sessionId, home);
    if (there(file)) return file;
  }
  const root = join(claudeDir(home), "projects");
  try {
    return readdirSync(root).map((d) => join(root, d, `${sessionId}.jsonl`)).find(there) ?? null;
  } catch {
    return null;
  }
}
