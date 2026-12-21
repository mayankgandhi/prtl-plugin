// What Prtl draws in a terminal: its mark, the three fills an answer goes through, and the screen `prtl status` prints.
// Pure: facts in, lines out. The drawings are design/brand's (plugin/test/terminal.test.mjs checks they match). Only the
// answer asks for a color, and every row also says its state by shape and in words, so it reads the same in a pipe, with
// NO_COLOR and in a theme that remaps blue.

/** The mark in half blocks, which keeps its cells square. The answer is the last two characters of the last line. */
export const MARK = [" ▄████▄ ", "██    ██", "██      ", "██    "];
/** The mark's answer: nothing waiting, waiting on you, answered. */
export const ANSWER = { none: "", waiting: "▀▄", answered: "██" };
/** The small cut, for a narrow terminal. Its answer is one cell, so it says only whether there is one. */
export const MICRO = ["█▀▀█", "█  "];
const MICRO_ANSWER = "▄";
/** One answer in a list: waiting on you, delivered, nothing asked. */
export const CELL = { waiting: "▒", delivered: "█", idle: "▯" };

const GAP = "   ";
const MAX_WAITING = 8;
const MAX_IDLE = 5;
const plain = (_role, text) => text;

// ───────────── measuring ─────────────

const graphemes = new Intl.Segmenter();
/** Characters a terminal draws two columns wide: East Asian ones and emoji. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\ufe0f]|\p{Emoji_Presentation}/u;
const columnsOf = (g) => (WIDE.test(g) ? 2 : 1);
export const columns = (text) => [...graphemes.segment(text)].reduce((n, { segment }) => n + columnsOf(segment), 0);

/** Titles come from agents: one line, and never an escape code of their own. */
export const oneLine = (text) => String(text ?? "").replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim();

/** At most `max` columns, ending in "…" when something was left out. */
export function cut(text, max) {
  if (columns(text) <= max) return text;
  let out = "";
  let n = 0;
  for (const { segment } of graphemes.segment(text)) {
    if ((n += columnsOf(segment)) > max - 1) break;
    out += segment;
  }
  return `${out.trimEnd()}…`;
}

/** The facts on as many lines as they need, never broken inside one. */
function wrap(parts, width) {
  const lines = [];
  for (const p of parts) {
    const last = lines.at(-1);
    if (last !== undefined && columns(last) + 3 + columns(p) <= width) lines[lines.length - 1] = `${last} · ${p}`;
    else lines.push(p);
  }
  return lines;
}

// ───────────── the mark with words beside it ─────────────

/** The cut that leaves the words room: the whole mark, the small one, or none. */
const artFor = (width) => (width >= 44 ? MARK : width >= 28 ? MICRO : null);
/** How many columns are left beside it. */
const besideMark = (width) => width - (artFor(width) ? artFor(width)[0].length + GAP.length : 0);

/** `text`: up to four lines, already painted. */
export function head(state, text, { width = Infinity, paint = plain } = {}) {
  const art = artFor(width);
  if (!art) return text;
  const sign = art === MARK ? ANSWER[state] : state === "none" ? "" : MICRO_ANSWER;
  return Array.from({ length: Math.max(art.length, text.length) }, (_, i) => {
    const row = art[i] ?? "";
    const answer = i === art.length - 1 ? sign : "";
    const drawn = answer ? row + paint("answer", answer) : row;
    return text[i] ? `${drawn}${" ".repeat(art[0].length - row.length - answer.length)}${GAP}${text[i]}` : answer ? drawn : drawn.trimEnd();
  });
}

// ───────────── prtl status ─────────────

const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
const clock = (t) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
function age(ms) {
  const m = Math.floor(ms / 60_000);
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

/**
 * The rows, in columns: cell, project, title, and what's known about it. `more` holds that last one from its fullest
 * wording to its shortest; a narrow terminal gets the fullest one that leaves the titles room, then shorter titles.
 */
function table(rows, width, paint) {
  if (!rows.length) return [];
  const name = Math.min(16, Math.floor(width / 4), Math.max(...rows.map((r) => columns(r.project))));
  const longest = Math.max(...rows.map((r) => columns(r.title)));
  const left = 2 + (name ? name + 2 : 0);
  let level = 0;
  let room;
  for (; ; level++) {
    const more = Math.max(...rows.map((r) => columns(r.more[level] ?? "")));
    room = width - left - (more ? more + 2 : 0);
    if (level === 2 || room >= Math.min(longest, 36)) break;
  }
  room = Math.max(room, 12);
  const title = Math.min(longest, room, 60);
  return rows.map((r) => {
    const project = cut(r.project, name);
    const words = cut(r.title, room);
    const more = r.more[level];
    return [
      paint(r.cell === "idle" ? "dim" : "answer", CELL[r.cell]),
      " ",
      name ? `${paint("strong", project)}${" ".repeat(name - columns(project) + 2)}` : "",
      words,
      more ? `${" ".repeat(Math.max(0, title - columns(words)) + 2)}${paint("dim", more)}` : "",
    ].join("");
  });
}

/**
 * What `prtl status` prints.
 *
 * waiting    this Mac's questions still waiting on you, newest first: {title, project?, at?, until?}; null when Prtl didn't say
 * delivered  the last few answers picked up here today: {title, project?, at} · today  how many in all
 * projects   the names of this Mac's projects, or null when Prtl didn't say
 * warnings   lines already worded, as [role, text]
 */
export function statusLines({ waiting, delivered = [], today = 0, projects, machine, kind, host, contract, running, account, warnings = [] }, { width = Infinity, paint = plain, now = Date.now() } = {}) {
  const n = waiting?.length ?? 0;
  const state = n ? "waiting" : waiting && today ? "answered" : "none";
  const said = waiting === null ? "Paired" : n ? paint("answer", `${n} waiting on you`) : "Nothing waiting.";
  const counts = ["from this Mac", today ? `${today} delivered today` : null, projects ? many(projects.length, "project") : null].filter(Boolean);
  const beside = besideMark(width);
  const beneath = [...(waiting ? [wrap(counts, beside)[0]] : []), cut(host, beside)].map((l) => paint("dim", l));
  const out = head(state, [`${paint("strong", "prtl")}  ${said}`, ...beneath], { width, paint });

  const told = waiting === null ? [...warnings, ["warn", "Prtl didn't say what's waiting. Try again in a minute."]] : warnings;
  if (told.length) out.push("", ...told.map(([role, text]) => paint(role, text)));

  if (waiting) {
    const from = [kind?.replace(/-/g, " "), machine];
    const rows = waiting.slice(0, MAX_WAITING).map((a) => {
      const when = a.at ? age(now - a.at) : a.until ? `until ${a.until}` : null;
      const say = (...parts) => parts.filter(Boolean).join(" · ");
      return { cell: "waiting", project: oneLine(a.project), title: oneLine(a.title), more: [say(...from, when), say(from[0], when), say(when)] };
    });
    for (const a of delivered) rows.push({ cell: "delivered", project: oneLine(a.project), title: oneLine(a.title), more: [`delivered ${clock(a.at)}`, `delivered ${clock(a.at)}`, clock(a.at)] });
    const busy = new Set([...waiting, ...delivered].map((a) => oneLine(a.project).toLowerCase()));
    const idle = (projects ?? []).filter((p) => !p.names.some((x) => busy.has(oneLine(x).toLowerCase())));
    for (const p of idle.slice(0, MAX_IDLE)) rows.push({ cell: "idle", project: oneLine(p.name), title: "nothing waiting", more: [] });
    const lines = table(rows, width, paint);
    if (n > MAX_WAITING) lines.splice(MAX_WAITING, 0, paint("dim", `  and ${n - MAX_WAITING} more waiting on you`));
    if (idle.length > MAX_IDLE) lines.push(paint("dim", `  and ${many(idle.length - MAX_IDLE, "more project", "more projects")} with nothing waiting`));
    if (lines.length) out.push("", ...lines);
  }

  const facts = [`This Mac: ${machine}`, account ? `Account: ${account}` : null, `Prtl agent: ${running ? "running" : "not running"}`, `contract ${contract}`].filter(Boolean);
  out.push("", ...wrap(facts, width).map((l) => paint("dim", l)));
  return out;
}
