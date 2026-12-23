// Your own words into a session (docs/concepts/routes-and-delivery.md, "Your words"): what the hooks (prtl.mjs,
// inbox.mjs) and the mod (hooks/register.mjs) both go by. Pure, with no imports: the mod runs inside Claude Code, where
// there's no Node.
//
// Three small files per session in <config dir>/own, and none of them holds a word of yours:
//   <session>.mod.json   the mod:  {turn, who, yours}  the turn it's in, who began the last ones, and whether it can
//                                  submit yours
//   <session>.ask.json   the hook: {n, ids, turn, files}  these may be waiting at Prtl for this turn
//   <session>.said.json  the mod:  {n, ids, state}  asking | taken | entered | late | none

export const ownFile = (dir, session, kind) => `${dir}/own/${session}.${kind}.json`;

/** The first Claude Code whose mods can submit a prompt as the person's own. */
const SINCE = [2, 1, 326];
export function takesYours(version) {
  const v = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ""));
  if (!v) return false;
  for (let i = 0; i < 3; i++) if (Number(v[i + 1]) !== SINCE[i]) return Number(v[i + 1]) > SINCE[i];
  return true;
}

/** Where Prtl is, from the Mac's sign-in. Only over TLS (or on this Mac itself). */
export function prtlAt(config) {
  const { url, token } = config ?? {};
  if (typeof url !== "string" || typeof token !== "string" || !token) return null;
  return /^https:\/\/[^/@]+\/?$/.test(url) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(url) ? { url: url.replace(/\/$/, ""), token } : null;
}

/** What an attachment is called on this Mac. */
export function safeName(name, fallback) {
  const n = String(name ?? "").replace(/\/+$/, "").split("/").pop().replace(/[^A-Za-z0-9._ -]+/g, "_").replace(/^\.+/, "").trim().slice(0, 80);
  return n || fallback;
}
export const withFiles = (text, paths) => (paths.length ? `${text}\n\nAttached files (saved in your working folder; read them as needed):\n${paths.map((p) => `- ${p}`).join("\n")}`.trim() : text);

/**
 * The prompt: Prtl's words, and where the agent put its files. The paths come from this Mac's disk, so only one that is
 * exactly what the agent makes of the name Prtl gives counts. null when they don't fit.
 */
export function promptOf({ text, attachments }, paths) {
  const names = Array.isArray(attachments) ? attachments : [];
  const list = Array.isArray(paths) ? paths : [];
  if (typeof text !== "string" || list.length !== names.length) return null;
  for (const [i, a] of names.entries()) {
    const m = /^\.prtl\/attachments\/(\d+)-([^/\n]+)$/.exec(String(list[i]));
    if (!m || m[2] !== safeName(a?.name, `file-${m[1]}`)) return null;
  }
  const said = withFiles(text, list);
  return said.trim() ? said : null;
}

/** Who begins a turn, by where Claude Code says its prompt came from. Not a person: Claude Code, a hook, another session. */
const NOBODY = new Set(["task-notification", "scheduled-trigger", "peer", "peer-send-message", "projects-relay", "channel", "coordinator", "observer", "observer-activity", "auto-continuation", "slack-ping", "plugin"]);
export const whoOf = (origin) => (NOBODY.has(origin) ? "other" : "person");
