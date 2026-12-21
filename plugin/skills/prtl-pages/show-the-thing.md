# Show the thing itself

A page is judged by what's on it. Put the real thing there, at phone width, in the project's Look, so the person can
decide without reading code. Every picture gets `alt` (what it shows, for VoiceOver and the lock screen) and, when
there are several, a `caption` ("Light", "Dark", "Largest text").

## Screenshots: light, dark and the largest text

For an app on the iOS simulator, claim one first (`simpool claim` prints its name; use only the pool's simulators),
then:

```sh
xcrun simctl io "Pool Regular" screenshot shots/settings-light.png
xcrun simctl ui "Pool Regular" appearance dark
xcrun simctl io "Pool Regular" screenshot shots/settings-dark.png
xcrun simctl ui "Pool Regular" appearance light
xcrun simctl ui "Pool Regular" content_size accessibility-extra-extra-extra-large
xcrun simctl io "Pool Regular" screenshot shots/settings-ax5.png
xcrun simctl ui "Pool Regular" content_size large
simpool release
```

For a web page, take them in a browser at 393 px wide (the width Prtl draws option pictures at). Send them as `image`
blocks; with the Claude Code plugin, give `path` and it uploads them. Elsewhere, call `upload` without data to get an
`upload_url`, then `curl -T shot.png "$upload_url"` (inline base64 costs tokens; `from_url` takes a public https
image).

## A looping screen recording, for motion

```sh
xcrun simctl io "Pool Regular" recordVideo --codec=h264 shots/glow.mp4   # stop with Ctrl-C (SIGINT) after the motion
```

Keep it under 30 seconds and 12 MB. Send it as `video` with `loop: true` (it plays muted, like a GIF) and a `poster`
(a screenshot of its first frame): Reduce Motion shows the poster instead, and an older Prtl server shows only the
poster. Say in `alt` what moves.

## An SVG diagram, for architecture and flows

Draw boxes and arrows in `currentColor`, so the diagram reads in light and dark. Keep `var(--look-accent)` for the one
part you're asking about:

```html
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 393 120" font-family="var(--look-font-text)">
  <rect x="8" y="40" width="110" height="40" rx="8" fill="none" stroke="currentColor"/>
  <text x="63" y="65" text-anchor="middle" fill="currentColor" font-size="13">Apps</text>
  <path d="M118 60H262" stroke="currentColor" stroke-width="2" marker-end="url(#arrow)"/>
  <rect x="270" y="40" width="115" height="40" rx="8" fill="none" stroke="currentColor"/>
  <text x="327" y="65" text-anchor="middle" fill="currentColor" font-size="13">/v1/sync</text>
  <defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0L8 4L0 8z" fill="currentColor"/></marker></defs>
</svg>
```

Label every box in words; keep text at 13 or larger; no scripts (an svg block is locked).

## An HTML mock, for a static screen

An `html` block is a static mock: HTML and CSS, no scripts, written for 393 px wide. Read the project's Look first
(`get_look`) and use its variables (`var(--look-page)`, `var(--look-ink)`, `var(--look-accent)`, `var(--look-corner)`,
`var(--look-font-text)`, …) instead of copying colors, so the mock matches the page around it in light and dark.
Images inside it are `prtl:<ref>` (an uploaded file); with the plugin, write a local `src="img/card.png"` and it
uploads and rewrites it. Nothing loads from the network: inline fonts and styles.

## A canvas, for anything live

A `canvas` block runs your own HTML and scripts in a sandbox: no network, no cookies, its own origin. Use it for
interactive prototypes, live charts or a mock whose variants the person can tap. A tapped variant can pre-select its
option card (`window.prtl.pick`); only the person presses Send. Give it a `fallback` image for places scripts can't
run. See [canvas.md](canvas.md) and start from [canvas-template.html](canvas-template.html).

## Version 2, with a before/after

When the person asks for changes ("Fix and show me again"), fix them and send the new version with `follows` set to the
earlier `ask_id`. The page shows the two versions side by side, and the old page stops waiting.
