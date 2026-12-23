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

/** The Node that launchd's plist starts the agent with, or null. Here because the mod reads it too. */
export const PROGRAM = /(<key>ProgramArguments<\/key>\s*<array>\s*<string>)([^<]+)(<\/string>)/;
export const programIn = (text) => PROGRAM.exec(text ?? "")?.[2].replace(/&lt;/g, "<").replace(/&amp;/g, "&") ?? null;

/**
 * paired   this Mac has a sign-in
 * session  sessions/<id>.json {chat, shared} · link  agent-link.json {at, connected, since, refused?}
 * chat     chats/<chat>.json {ok_at, fail_since}
 * waiting  when each update that hasn't gone out yet happened · lost  when each was given up
 * asks     when Prtl last said a question of this session's is open · messages  the owner's, not handed over yet
 * agent    why there's no mark, when that's known: "off" (you turned it off), "gone" (the Node it starts with)
 * woke     when this Mac last woke, as far as the line noticed
 */
export function lineFor({ paired, session, link, chat, waiting = [], lost = [], asks = [], messages = 0, agent = null, woke = 0 }, now) {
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
  if (!fresh && agent === "off") return { tone: "off", text: "agent off · phone messages won't arrive · prtl agent on" };
  if (!fresh && agent === "gone") return { tone: "bad", text: "agent can't start, its Node is gone · run prtl agent on" };
  if (!link) return { tone: "off", text: "waiting for the Prtl agent" };
  if (!fresh) return now - woke < 20_000 ? { tone: "off", text: "checking the connection" } : { tone: "bad", text: "agent not running, no phone messages · see prtl status" };
  const also = late ? ` · ${updates(late)} waiting` : "";
  if (!connected) return now - link.since < 5000 ? { tone: "off", text: `connecting${also}` } : { tone: "bad", text: `phone link down since ${clock(link.since)} · reconnecting${also}` };
  if (messages) return { tone: "ask", text: messages === 1 ? "message from your phone waiting" : `${messages} messages from your phone waiting` };
  const open = asks.filter((at) => now - at < ASK_FRESH_MS).length;
  if (open) return { tone: "ask", text: `${open} waiting on you` };
  if (late) return { tone: "warn", text: `connected · sending ${updates(late)}` };
  const gone = lost.filter((at) => now - at < LOST_FOR_MS).length;
  if (gone) return { tone: "warn", text: `connected · ${updates(gone)} couldn't be sent` };
  if (!session || !chat?.ok_at) return { tone: "off", text: "connected · nothing sent from this session yet" };
  return { tone: "ok", text: `on your phone · last update ${clock(chat.ok_at)}` };
}

/** Prtl's one-line mark and name (design/brand), in the terminal's own foreground. */
const SIGN = "⡏⢙ prtl";
/** Bright blue is the answer and nothing else; amber and red are trouble; with nothing to report, it's dim. [on, off] */
const STYLE = { ask: [94, 39], warn: [33, 39], bad: [31, 39], off: [2, 22] };
/** The line as drawn. Trouble has a shape too, so it's seen without its color. */
export function paint({ tone, text }) {
  const words = tone === "bad" || tone === "warn" ? `▲ ${text}` : text;
  const style = STYLE[tone];
  return `${SIGN}  ${style ? `\x1b[${style[0]}m${words}\x1b[${style[1]}m` : words}`;
}
