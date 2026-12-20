// The line under the prompt in the terminal: how this session is doing on Prtl. Claude Code loads this from hooks.json
// ("modules", a mod: https://code.claude.com/docs/en/plugins/mods/overview). A version without mods never reads it, and
// one that stops drawing a status line here never calls the hook, so the rest of the plugin doesn't depend on it.
//
// It only reads small files the hooks and the agent leave in the config folder, every 2 seconds: no network, no tokens,
// and no settings changed. A status line of the owner's own stays, with this under it.
import { lineFor, paint } from "../lib/line.mjs";

const LOOK_MS = 2000;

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

async function gather($, dir) {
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
    session,
    link,
    chat: record,
    waiting: waiting.flatMap((n) => /^(\d{13})-/.exec(n)?.[1] ?? []).map(Number),
    lost: lost.split("\n").filter(Boolean).map(Number),
    asks: asks.flatMap((a) => a?.at ?? []),
    messages: messages.filter((n) => /^\d+\.json$/.test(n)).length,
  };
}

async function look($) {
  if (looking) return;
  looking = true;
  try {
    const now = await $.clock.now();
    if (looked && now - looked > LOOK_MS * 5) woke = now; // this process stood still: the Mac slept
    looked = now;
    const dir = (await $.env.get("PRTL_CONFIG_DIR")) || `${await $.env.get("HOME")}/.config/prtl`;
    const next = paint(lineFor({ ...(await gather($, dir)), woke }, now));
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
    void look($);
    $.clock.every(LOOK_MS, () => look($));
    return next(e);
  });

  on("ui.render", { component: "StatusLine" }, ($, e, next) => {
    if (!line || e.props.maxRows === 0) return next(e);
    return next({ ...e, props: { ...e.props, text: e.props.text ? `${e.props.text}\n${line}` : line } });
  });
}
