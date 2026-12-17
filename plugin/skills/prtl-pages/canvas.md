# Canvas: your own HTML and scripts, live on the page

A `canvas` block is a sandboxed page you write: HTML, CSS and scripts, all inline. It runs with no network, no cookies
and its own origin, sized at 393 px wide (it sizes its own height). It can't press Prtl's buttons; it can pre-select an
option card, which the person still sends with Prtl's own button.

## What a canvas gets

- **The Look** as CSS variables on `:root`, the same ones every block gets. Use only these (never copy their values
  into your script, and never the old `--p-*` names):
  `--look-page`, `--look-surface`, `--look-ink`, `--look-muted`, `--look-line`, `--look-accent`, `--look-on-accent`,
  `--look-good`, `--look-warn`, `--look-bad`, `--look-font-text`, `--look-font-title`, `--look-font-code`,
  `--look-title-weight`, `--look-body`, `--look-scale`, `--look-unit`, `--look-corner`, `--look-ease`,
  `--look-duration`, `--look-stagger`, `--look-scheme` (`light` or `dark`, whichever applies now).
- **`window.prtl`**, Prtl's runtime:
  - `prtl.pick(option)` on a choose page, `prtl.pick(question, option)` on a decide page: pre-selects that option
    card. It never sends.
  - `prtl.on(fn)`: calls `fn(selection)` now, whenever the person's picks change, and when the Look changes.
    `selection` is `{question: [option ids]}` (`"_"` is the question on a choose page).
  - `prtl.selection`, `prtl.theme` (the resolved Look), `prtl.look.variables`, `prtl.spec` (the page's answer
    spec).
- **Files** as `prtl:<ref>` URLs (`<img src="prtl:blob_…">`): Prtl swaps in the uploaded file. With the Claude
  Code plugin, write local paths and they upload.

## Rules

- Inline everything: styles, scripts, fonts, images. `http(s)` URLs never load.
- Restyle when the Look changes: read colors from the CSS variables in your CSS, not from values copied into JS. A Look
  change swaps the variables in place, without a reload.
- Honor `prefers-reduced-motion: reduce`: replace movement with a short opacity fade, no rise, scale or stagger.
- Links leave through Prtl (it shows the domain first); the canvas itself never navigates.
- Give the block `alt`, and a `fallback` image (a screenshot) for the lock screen, exports and older servers.
- Keep it light: one file, well under 1 MB.

## Example

[canvas-template.html](canvas-template.html) draws two option variants side by side; tapping one pre-selects its option
card. Send it as:

```json
{
  "title": "Option cards: which density?",
  "artifacts": [{ "kind": "canvas", "name": "cards.html", "path": "mocks/cards.html", "height": 420, "fallback": "shots/cards.png", "alt": "Two option card densities, live" }],
  "answer": { "preset": "choose", "options": [
    { "id": "roomy", "label": "Roomy", "visual": "cards.html", "recommended": true, "why": "Pictures read at a glance" },
    { "id": "compact", "label": "Compact", "visual": "cards.html", "pros": ["More per screen"], "cons": ["Smaller pictures"] } ] },
  "expires_in": "4h",
  "if_unanswered": "skip"
}
```
