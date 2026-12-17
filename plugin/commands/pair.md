---
description: Pair this Mac with Prtl: approve it on your phone (or type a 6-digit code from Pair a Mac)
argument-hint: "[prtl address] [6-digit code] [name of this Mac]"
allowed-tools: Bash(prtl pair:*)
---
If `$ARGUMENTS` contains a 6-digit code (418207, 418 207 or 418-207), run `prtl pair $ARGUMENTS` with the Bash tool
and repeat what it printed, keeping its last line (the next step) as it is.


Otherwise pair by approval on the phone, in two steps, because a command's output only shows once it finishes:

1. Run `prtl pair --start $ARGUMENTS` (the arguments are an optional Prtl address and a name for this Mac). It
   prints a QR code, a word code like TULIP-42 and a link, and returns at once. Show the person the word code and the
   link in your own message ("Open the link on your phone, or type TULIP-42 in Prtl: Settings → Agents → Pair a Mac"), and show
   the QR code in a code block so it can be scanned.
2. Right after, run `prtl pair --wait` with `run_in_background: true`. It polls until the person approves it on
   their phone, declines it or 10 minutes pass. When it finishes, tell the person what it printed: which Prtl this
   Mac joined, or that it was declined or expired (and that `/prtl:pair` starts a new one).

If `prtl pair --start` says this Mac is already paired, say so and stop.
