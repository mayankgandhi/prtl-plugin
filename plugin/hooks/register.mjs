// What Prtl does inside Claude Code: the line under the prompt, and your own words. Claude Code loads this from hooks.json
// ("modules", a mod: https://code.claude.com/docs/en/plugins/mods/overview). A version without mods never reads it, and
// one that stops drawing a status line here never calls the hook, so the rest of the plugin doesn't depend on it.
//
// The line only reads small files the hooks and the agent leave in the config folder, every 2 seconds. A status line of
// the owner's own stays, with this under it.
//
// Your words: Claude Code takes a prompt as the person's own when it's typed here, or when a mod submits it as theirs.
// This one does that only with words Prtl says you wrote from your own sign-in, for this session and this turn. When a
// turn ends, the Stop hook leaves a note saying that some may be waiting. The note is no proof, and holds no words: they
// come from Prtl itself, over TLS, with the sign-in this Mac had when the session began, and Prtl gives them once
// (server/src/own-words.ts). Anything else stays with the hook, which gives it with today's label. No settings changed.
import { LINK_FRESH_MS, lineFor, paint, programIn } from "../lib/line.mjs";
import { ownFile, prtlAt, promptOf, takesYours, whoOf } from "../lib/own.mjs";

const LOOK_MS = 2000;
/** Prtl doesn't answer: the hook gives them with the label after a while (prtl.mjs), so this stops before that. */
const TRIES_MS = 40_000;

// Claude Code loads this once per session (and again after /reload-plugins, starting over).
let line = null;
let looked = 0;
let woke = 0;
let looking = false;

async function json($, path) {
  try {
    return JSON.parse(await $.fs.read(path));
  } catch {
    return null;
  }
}
async function names($, path) {
  try {
    return (await $.fs.list(path)).map((e) => e.name);
  } catch {
    return []; // not there: nothing waits
  }
}
async function text($, path) {
  try {
    return await $.fs.read(path);
  } catch {
    return "";
  }
}

/** Without a fresh mark from the agent: did you turn it off, or is the Node gone that launchd starts it with? */
async function agentTrouble($, link, now) {
  if ((link && now - link.at < LINK_FRESH_MS) || (await $.env.get("PRTL_CONFIG_DIR"))) return null;
  const agents = `${await $.env.get("HOME")}/Library/LaunchAgents`;
  if (!(await names($, agents)).includes("live.chance.prtl.agent.plist")) return "off";
  const node = programIn(await text($, `${agents}/live.chance.prtl.agent.plist`));
  return node && !(await names($, node.slice(0, node.lastIndexOf("/")))).includes("node") ? "gone" : null;
}

async function gather($, dir, now) {
  const id = await $.session.id();
  const session = await json($, `${dir}/sessions/${id}.json`);
  const chat = session?.chat;
  const mine = (await names($, `${dir}/asks`)).filter((n) => n.startsWith(`${id}--`));
  const [config, link, record, waiting, lost, asks, messages] = await Promise.all([
    json($, `${dir}/config.json`),
    json($, `${dir}/agent-link.json`),
    chat ? json($, `${dir}/chats/${chat}.json`) : null,
    chat ? names($, `${dir}/outbox/${chat}`) : [],
    chat ? text($, `${dir}/chats/${chat}.lost`) : "",
    Promise.all(mine.map((n) => json($, `${dir}/asks/${n}`))),
    names($, `${dir}/inbox/${id}`),
  ]);
  return {
    paired: !!config?.token,
    agent: await agentTrouble($, link, now),
    session,
    link,
    chat: record,
    waiting: waiting.flatMap((n) => /^(\d{13})-/.exec(n)?.[1] ?? []).map(Number),
    lost: lost.split("\n").filter(Boolean).map(Number),
    asks: asks.flatMap((a) => a?.at ?? []),
    messages: messages.filter((n) => /^\d+\.json$/.test(n)).length,
  };
}

// ───────────── your own words ─────────────

let prtl = null; // {url, token}, as they were when the session began
let yours = false; // this Claude Code can take a prompt as yours
let taker = "";
let turn = null; // Claude Code's id of the turn it's in, or was in last
let who = []; // who began the last turns: [turn, "own" | "person" | "other"]
let busy = false;
let origins = []; // prompts on their way in: {text, who}
let giving = null; // {n, ids, text, turn, state} the words submitted, until their turn begins
let handled = null; // the note seen to last
let asking = null; // {n, since}
const owed = []; // what Prtl must still hear: {path, body, then}

async function folder($) {
  return (await $.env.get("PRTL_CONFIG_DIR")) || `${await $.env.get("HOME")}/.config/prtl`;
}
async function begin($) {
  try {
    const url = await $.env.get("PRTL_URL");
    const token = await $.env.get("PRTL_TOKEN");
    prtl = prtlAt(url && token ? { url, token } : await json($, `${await folder($)}/config.json`));
    taker = crypto.randomUUID();
    yours = !!prtl && takesYours((await $.session.version()).version);
  } catch {
    yours = false;
  }
}
async function post($, path, body) {
  try {
    const r = await $.http.fetch(`${prtl.url}/v1/agent/own/${path}`, { method: "POST", headers: { authorization: `Bearer ${prtl.token}`, "content-type": "application/json" }, body: JSON.stringify(body), timeoutMs: 8000, redirect: "manual" });
    if (r.ok) return { value: JSON.parse(r.text) };
    return { refused: r.status >= 400 && r.status < 500 && r.status !== 429 };
  } catch {
    return { refused: false };
  }
}
async function write($, kind, value) {
  await $.fs.write(ownFile(await folder($), await $.session.id(), kind), JSON.stringify(value));
}
/** The hooks read this: whose prompt began the turn (they may come to it a turn later), and whether yours can go in as yours. */
async function mark($) {
  try {
    await write($, "mod", { turn, who: Object.fromEntries(who), yours });
  } catch {}
}
/** Said to Prtl until it has heard; only then the hook is told, so that it finds them free. */
async function flush($) {
  while (owed.length) {
    const { path, body, then } = owed[0];
    const r = await post($, path, body);
    if (!r.value && !r.refused) return;
    owed.shift();
    if (then) await write($, "said", then);
  }
}

/**
 * What Claude said last in this session, by its row's id, which is the transcript's too: from Claude Code itself, at this
 * moment. Prtl gives your words only when that's the last it has, and you had seen it (own-words.ts there).
 */
async function lastSaid($) {
  try {
    for (const last of [40, 4096]) {
      const rows = await $.session.messages({ last });
      const row = rows.findLast((m) => m.role === "assistant" && m.text.trim());
      if (row) return row.uuid ?? null;
      if (rows.length < last) return null;
    }
  } catch {}
  return null;
}

/** The turn ended and the hook left a note: takes what Prtl has for it, and submits it as yours. */
async function give($) {
  if (!yours) return;
  await flush($);
  if (giving?.since && (await $.clock.now()) - giving.since > 10_000) await entered($, giving); // it went in, and nobody told of its turn
  if (busy || giving || !turn) return;
  const note = await json($, ownFile(await folder($), await $.session.id(), "ask"));
  if (!note?.n || note.n === handled || !Array.isArray(note.ids)) return;
  const { n, ids } = note;
  if (note.turn !== turn) {
    handled = n;
    return write($, "said", { n, ids, state: "none" });
  }
  // Before Prtl is asked: from here on no other hook gives them.
  if (asking?.n !== n) {
    asking = { n, since: await $.clock.now() };
    await write($, "said", { n, ids, state: "asking" });
  }
  const said = await lastSaid($);
  const { value, refused } = await post($, "take", { ids, session_id: await $.session.id(), turn: note.turn, taker, said, as: "prompt" });
  if (!value && !refused && (await $.clock.now()) - asking.since < TRIES_MS) return; // again at the next look: Prtl gives the same taker the same
  handled = n;
  if (!value?.ids?.length) return write($, "said", { n, ids, state: "none" });
  const text = promptOf(value, (Array.isArray(note.files) ? note.files : []).filter((f) => value.ids.includes(f?.own)).flatMap((f) => f.paths ?? []));
  giving = { n, ids: value.ids, text, turn: note.turn, state: "taken" };
  if (!text || busy || turn !== note.turn || !said || (await lastSaid($)) !== said) return late($);
  await write($, "said", { n, ids: value.ids, state: "taken" });
  // Not waited for: it goes in when its turn begins, and `began` says how that went.
  void submit($, giving);
}
async function submit($, mine) {
  try {
    await $.prompt.submit({ text: mine.text, asUser: true });
    mine.since = await $.clock.now();
  } catch {
    if (giving === mine && mine.state === "taken") await late($); // it never began a turn
  }
}
async function entered($, mine) {
  mine.state = "entered";
  giving = null;
  await write($, "said", { n: mine.n, ids: mine.ids, state: "entered" }).catch(() => {});
  owed.push({ path: "entered", body: { ids: mine.ids, taker } });
  void flush($);
}
/** Claude had gone on: they aren't yours to that any more. */
async function late($) {
  const { n, ids } = giving;
  giving = null;
  owed.push({ path: "late", body: { ids, taker }, then: { n, ids, state: "late" } });
  await flush($);
}

/** A prompt begins a turn. True: it's your own words and Claude has gone on since, so they mustn't go in. */
async function began($, e) {
  const text = String(e.prompt ?? "").trim();
  const at = origins.findIndex((o) => o.text === text);
  const [typed] = at < 0 ? [] : origins.splice(at, 1);
  // Claude Code doesn't tell a mod of the prompt it submits itself, so one that came another way is somebody else's.
  const mine = !typed && giving?.state === "taken" && giving.text.trim() === text ? giving : null;
  if (mine && turn !== mine.turn) {
    mine.state = "late";
    void late($);
    return true;
  }
  turn = e.prompt_id ?? null;
  busy = true;
  if (mine) await entered($, mine);
  who = [...who.slice(-9), [turn, mine ? "own" : (typed?.who ?? "person")]];
  await mark($);
  return false;
}

async function look($) {
  if (looking) return;
  looking = true;
  try {
    const now = await $.clock.now();
    if (looked && now - looked > LOOK_MS * 5) woke = now; // this process stood still: the Mac slept
    looked = now;
    await give($).catch(() => {});
    const dir = await folder($);
    const next = paint(lineFor({ ...(await gather($, dir, now)), woke }, now));
    if (next === line) return;
    line = next;
    $.ui.invalidate("ui.render");
  } catch {
    line = null; // better no line than a wrong one
  } finally {
    looking = false;
  }
}

export function register(on) {
  on("session.start", async ($, e, next) => {
    // Not waited for: the session starts as fast as without it.
    void begin($).then(() => look($));
    $.clock.every(LOOK_MS, () => look($));
    return next(e);
  });

  on("prompt.submit", ($, e, next) => {
    origins = [...origins.slice(-19), { text: String(e.text ?? "").trim(), who: whoOf(e.origin?.kind) }];
    return next(e);
  });
  // Before the commands in hooks.json (`next`): they read what's written here.
  on("classic.UserPromptSubmit", async ($, e, next) => {
    if (await began($, e)) return { block: "Prtl didn't send your reply from the phone: Claude had gone on since you wrote it.", suppressOriginalPrompt: true };
    return next(e);
  });
  on("classic.Stop", async ($, e, next) => {
    turn = e.prompt_id ?? turn;
    await mark($);
    return next(e);
  });
  on("turn.complete", ($, e, next) => {
    if (!e.agentId) busy = false;
    return next(e);
  });

  on("ui.render", { component: "StatusLine" }, ($, e, next) => {
    if (!line || e.props.maxRows === 0) return next(e);
    return next({ ...e, props: { ...e.props, text: e.props.text ? `${e.props.text}\n${line}` : line } });
  });
}
