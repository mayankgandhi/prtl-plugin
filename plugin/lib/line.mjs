// The words of the line under the prompt: what the hooks and the agent wrote down (status.mjs, outbox.mjs) -> one short
// line about this session. Pure, with no imports: hooks/register.mjs runs it inside Claude Code, where there's no Node.

/** The agent writes its mark every 10 s; older than this, nobody knows how the connection is. */
export const LINK_FRESH_MS = 35_000;
/** Prtl says a question is still open at least every 40 s while something waits for its answer. */
const ASK_FRESH_MS = 75_000;
/** An update is on its way for a moment after every step: only one that waits longer is worth saying. */
const WAITING_MS = 10_000;
const LOST_FOR_MS = 3_600_000;

const clock = (t) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const updates = (n) => `${n} ${n === 1 ? "update" : "updates"}`;

/**
 * paired   this Mac has a sign-in
 * session  sessions/<id>.json {chat, shared} · link  agent-link.json {at, connected, since, refused?}
 * chat     chats/<chat>.json {ok_at, fail_since}
 * waiting  when each update that hasn't gone out yet happened · lost  when each was given up
 * asks     when Prtl last said a question of this session's is open · messages  the owner's, not handed over yet
 * woke     when this Mac last woke, as far as the line noticed
 */
export function lineFor({ paired, session, link, chat, waiting = [], lost = [], asks = [], messages = 0, woke = 0 }, now) {
  const late = waiting.filter((at) => now - at > WAITING_MS).length;
  const fresh = !!link && now - link.at < LINK_FRESH_MS;
  const connected = fresh && link.connected === true;
  if (!paired) return { tone: "off", text: "not paired · /prtl:pair" };
  if (link?.refused) return { tone: "bad", text: "signed out of Prtl · /prtl:pair" };
  if (session?.shared === false) return { tone: "off", text: "not on Prtl · sharing is off for this Mac" };
  if (chat?.fail_since && waiting.length)
    return connected
      ? { tone: "warn", text: `${updates(waiting.length)} waiting since ${clock(chat.fail_since)} · trying again` }
      : { tone: "bad", text: `can't reach Prtl since ${clock(chat.fail_since)} · ${updates(waiting.length)} waiting` };
  if (!link) return { tone: "off", text: "waiting for the Prtl agent" };
  if (!fresh) return now - woke < 20_000 ? { tone: "off", text: "checking the connection" } : { tone: "bad", text: "agent not running · phone messages won't arrive" };
  const also = late ? ` · ${updates(late)} waiting` : "";
  if (!connected) return now - link.since < 5000 ? { tone: "off", text: `connecting${also}` } : { tone: "bad", text: `phone link down since ${clock(link.since)} · reconnecting${also}` };
  if (messages) return { tone: "ask", text: messages === 1 ? "message from your phone waiting" : `${messages} messages from your phone waiting` };
  if (asks.some((at) => now - at < ASK_FRESH_MS)) return { tone: "ask", text: "question waiting on your phone" };
  if (late) return { tone: "warn", text: `connected · sending ${updates(late)}` };
  const gone = lost.filter((at) => now - at < LOST_FOR_MS).length;
  if (gone) return { tone: "warn", text: `connected · ${updates(gone)} couldn't be sent` };
  if (!session || !chat?.ok_at) return { tone: "off", text: "connected · nothing sent from this session yet" };
  return { tone: "ok", text: `on your phone · last update ${clock(chat.ok_at)}` };
}

const COLOR = { ok: 32, ask: 36, warn: 33, bad: 31, off: 90 };
const MARK = { ok: "●", ask: "●", warn: "▲", bad: "▲", off: "○" };
/** With a colour for the terminal; a problem is coloured whole, so it's seen. */
export function paint({ tone, text }) {
  const c = (s) => `\x1b[${COLOR[tone]}m${s}\x1b[39m`;
  return `${c(MARK[tone])} Prtl · ${tone === "bad" || tone === "warn" ? c(text) : text}`;
}
