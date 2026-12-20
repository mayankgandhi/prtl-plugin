// The Mac's one connection to Prtl, kept open by the agent (agent.mjs). Node built-ins only: launchd runs a copy.
//
// A connection can die without a word: the Mac slept, the Wi-Fi changed, a router forgot it. Then close() waits for a
// goodbye from the other end that never comes, so nothing here ever waits for one. A connection that stops answering is
// let go at once (its handlers come off first, so whatever it still says reaches nobody) and a new one is made.
// One loop holds the only connection that counts: the next isn't opened before the last was let go.

const never = () => {};

/**
 * open      () => WebSocket, not open yet
 * ready     runs before each connection (hello). A throw counts as a failed try; `refused(e)` true ends the loop
 * onUp/onDown  this connection answers / is gone
 * asleep    true while the Mac is on its way to sleep: no new connection until it's awake
 * Returns { run, renew, stop, connected }.
 */
export function keepLink({
  open,
  ready = async () => {},
  refused = () => false,
  onUp = never,
  onDown = never,
  onMessage = never,
  asleep = () => false,
  log = never,
  pingMs = 30_000,
  answerMs = 15_000,
  openMs = 15_000,
  tickMs = 5000,
  firstMs = 1000,
  maxMs = 30_000,
  steadyMs = 10_000,
}) {
  let stopped = false;
  let backoff = firstMs;
  let up = false;
  let atOnce = false; // renew() was called: don't wait before the next one
  let letGo = null; // ends the connection being held, or the wait before the next one

  /** Waits, unless renew() or stop() cuts it short. */
  const pause = (ms) =>
    new Promise((done) => {
      const t = setTimeout(end, ms);
      letGo = end;
      function end() {
        clearTimeout(t);
        done();
      }
    });

  /** Holds one connection until it closes, stops answering or is let go. Says why, and how long it was open. */
  const hold = () =>
    new Promise((done) => {
      const ws = open();
      let over = false;
      let openedAt = 0;
      let heardAt = Date.now();
      let deadline = Date.now() + openMs; // the next moment something must have been heard by
      let pingAt = Infinity;
      let tickAt = Date.now();

      const end = (why) => {
        if (over) return;
        over = true;
        clearInterval(tick);
        ws.onopen = ws.onmessage = ws.onclose = null;
        ws.onerror = never;
        try {
          ws.close(); // asks nicely; nobody waits for the answer
        } catch {}
        if (up) {
          up = false;
          onDown(why);
        }
        done({ why, openFor: openedAt ? Date.now() - openedAt : 0 });
      };
      letGo = () => end("a new one was asked for");

      const ping = (within) => {
        pingAt = Date.now() + pingMs;
        deadline = Math.min(deadline, Date.now() + within);
        try {
          ws.send("ping");
        } catch {}
      };
      const tick = setInterval(() => {
        const now = Date.now();
        const gap = now - tickAt;
        tickAt = now;
        // The clock jumped: this process stood still (sleep), so ask now whether anyone is still there.
        if (openedAt && gap > tickMs * 3) {
          deadline = Infinity;
          return ping(tickMs);
        }
        if (now >= deadline) return end(openedAt ? `no answer for ${Math.round((now - heardAt) / 1000)} s` : "couldn't open");
        if (openedAt && now >= pingAt) ping(answerMs);
      }, tickMs);

      ws.onopen = () => {
        openedAt = heardAt = Date.now();
        deadline = Infinity;
        pingAt = Date.now() + pingMs;
        up = true;
        onUp();
      };
      ws.onmessage = (ev) => {
        heardAt = Date.now();
        deadline = Infinity;
        if (ev.data !== "pong") onMessage(ev.data);
      };
      ws.onerror = (e) => log("socket error", e?.message ?? "");
      ws.onclose = (e) => end(`closed ${e?.code ?? ""}`.trim());
    });

  return {
    connected: () => up,
    /** Let go of whatever there is and connect again now (the Mac woke up). */
    renew() {
      backoff = firstMs;
      atOnce = true;
      letGo?.();
    },
    stop() {
      stopped = true;
      letGo?.();
    },
    async run() {
      while (!stopped) {
        while (asleep() && !stopped) await pause(1000);
        if (stopped) return;
        atOnce = false;
        let wait = 0;
        try {
          // renew() during hello starts over: what it said before sleeping is old.
          const renewed = new Promise((r) => (letGo = () => r("renewed")));
          if ((await Promise.race([ready().then(() => "ready"), renewed])) === "renewed" || stopped) continue;
          const { why, openFor } = await hold();
          if (stopped) return;
          log("connection lost", why);
          // One that worked for a while is replaced at once; one that keeps falling over waits longer each time.
          if (openFor >= steadyMs) backoff = firstMs;
          else wait = backoff;
        } catch (e) {
          log("connect failed", e.message);
          if (refused(e)) return;
          wait = backoff;
        }
        if (wait && !atOnce) {
          backoff = Math.min(backoff * 2, maxMs);
          await pause(wait);
        }
      }
    },
  };
}
