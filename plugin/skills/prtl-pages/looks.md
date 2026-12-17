# Looks: each project's own

Every project has a Look: its palette (light and dark), fonts, sizes, corners and motion. Pages from that project are
drawn in it; Prtl's own frame around the page (who's asking, the deadline, the buttons' row, receipts) never changes.

## Before the first page from a project

Read the project's Look: the `get_look` tool (`{project}` or `{cwd}`), or `prtl look` on a Mac with the plugin
(`prtl look --css` prints exactly the CSS pages get). It tells you:

- `has_own_look`: whether the project has one yet (otherwise pages use the person's default).
- `can_set`: false when the person chose this Look themselves.
- `css` and `variables`: what every html, svg and canvas block gets. Draw mocks with `var(--look-accent)` and friends so
  they match the page in light and dark.

## When the person chose it

`can_set` is false: never send `project_theme`, and don't use `theme` to work around it. Their choice always wins.

## When the project has no Look yet

Pick one from the project's own design (its accent color, fonts and corner radius), starting from one of Prtl's
bases: `quiet` (calm, system fonts), `paper` (editorial, serif titles) or `glow` (vivid, dark first). Send it once, as
`project_theme` on your first ask from the project; Prtl keeps it for every later page. Don't resend it, and don't
change a Look you picked unless the project's own design changed.

```json
{
  "title": "Empty vault screen: which layout?",
  "artifacts": [{ "kind": "image", "name": "centered.png", "path": "shots/empty-centered.png", "alt": "A centered message with one button" }],
  "answer": { "preset": "choose", "options": [
    { "id": "centered", "label": "Centered message", "visual": "centered.png", "recommended": true, "why": "Familiar; one clear action" },
    { "id": "ghost", "label": "Ghost grid" } ] },
  "project_theme": {
    "base": "glow",
    "name": "Chance ledger",
    "light": { "accent": "#0f7a5c", "on_accent": "#ffffff" },
    "dark": { "accent": "#38d39f", "on_accent": "#0b1512" },
    "font": { "display": { "family": "rounded" } },
    "radius": 20,
    "motion": { "ease": "spring" }
  },
  "expires_in": "1d",
  "if_unanswered": "option:centered"
}
```

Stay inside the ranges Prtl accepts: body text 13–20, scale 1.1–1.4, spacing unit 3–8, corners 0–32, motion duration
0–1200 ms, stagger 0–200 ms; eases `crisp`, `gentle`, `spring`, `snappy`, `fade`, `none`. Colors must read: ink on the
page and text on the accent at 4.5:1, muted text and the accent at 3:1, in both light and dark. Prtl refuses a Look
that doesn't, and names the field.

Fonts: use `family` (`sans`, `serif`, `rounded`, `mono`) unless the project ships its own face. Then upload the .ttf or
.otf (2 MB at most) and name it: `{"name": "Brand", "ref": "blob_…"}` (with the plugin, `{"name": "Brand", "path":
"fonts/Brand.ttf"}`).

## One page that needs its own

`theme` styles a single page over the project's Look, for the rare page that needs it (a preview of a new Look, say).
Only what you set changes.
