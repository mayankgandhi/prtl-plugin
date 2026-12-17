// Prtl was called Portal until December 2026. This moves a Mac set up under the old name to the new one: its pairing,
// settings and launchd jobs. The install line runs it (`prtl migrate`) before it removes the old plugin.

import { execFileSync } from "node:child_process";
import { existsSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OLD_LABELS = { agent: "live.chance.portal.agent", autoAway: "live.chance.portal.auto-away" };

/**
 * Where chats with no project get their folders. A Mac that already has ~/Portal keeps it: Claude Code trusts that
 * folder, and chats in it would lose their place.
 */
export function looseRoot(home) {
  const old = join(home, "Portal");
  const now = join(home, "Prtl");
  return existsSync(old) && !existsSync(now) ? old : now;
}

const launchctl = (...args) => execFileSync("/bin/launchctl", args, { stdio: "ignore" });
const cli = (...args) => execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "prtl.mjs"), ...args], { stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 });

/**
 * Safe to run again, and does nothing on a Mac that never had the old name. The whole settings folder moves in one
 * rename, so the old plugin reads as unpaired from that moment and a question never goes to the phone twice.
 * `run` and `ctl` are for the tests.
 */
export async function migrate({ configDir, own = true, home = homedir(), say = () => {}, run = cli, ctl = launchctl }) {
  if (!own) return say("PRTL_CONFIG_DIR is set, so there's nothing to move.");
  const oldDir = join(home, ".config", "portal");
  const plist = (label) => join(home, "Library", "LaunchAgents", `${label}.plist`);
  const was = { agent: existsSync(plist(OLD_LABELS.agent)), autoAway: existsSync(plist(OLD_LABELS.autoAway)) };
  const moves = existsSync(join(oldDir, "config.json"));
  if (!moves && !was.agent && !was.autoAway) return say("Nothing to move: this Mac wasn't set up under the old name.");
  if (moves && existsSync(join(configDir, "config.json"))) return say("This Mac is already paired under the new name. The old settings are still in ~/.config/portal.");
  if (moves && existsSync(configDir)) renameSync(configDir, `${configDir}.before-move-${Date.now()}`); // logs from an unpaired run

  // Stop the old jobs first: they run from the folder that's about to move.
  for (const label of Object.values(OLD_LABELS)) {
    try {
      ctl("bootout", `gui/${process.getuid()}/${label}`);
    } catch {} // it wasn't running
  }
  if (moves) {
    renameSync(oldDir, configDir);
    rmSync(join(configDir, "portal.mjs"), { force: true }); // launchd's copy of the old CLI
  }
  say("Moved this Mac's pairing and settings.");

  // The same jobs, under their new names. An old plist goes only once its replacement runs.
  if (was.agent) {
    run("agent", "on");
    rmSync(plist(OLD_LABELS.agent), { force: true });
    say("The Prtl agent is running.");
  }
  if (was.autoAway) {
    rmSync(plist(OLD_LABELS.autoAway), { force: true }); // there's no away mode to switch any more
    rmSync(join(configDir, "auto-away.json"), { force: true });
  }
}
