/**
 * One-shot recovery of the challenge browser's site session (my-assistant-llm#1044).
 *
 * Seen live 2026-12-08: after days of uptime FlyStream started answering every in-page API call
 * from the kept tab with HTTP 403, across titles, until the companion was restarted. A restart
 * relaunches the browser on the same persistent profile, warms up on the home page (the site's
 * bot check runs again) and reopens the kept API tab. That is the only action proven to clear
 * it, so recovery runs exactly that sequence (`restart`), nothing lighter.
 *
 * Policy (Anh, 2026-12-10): try to fix it ONCE, on the first 403 of an episode, not
 * automatically at any time.
 *   - first 403 with no fix tried yet: one restart (single-flight: concurrent 403s share it);
 *   - 403 again after that restart: no immediate restart. A warning (at most every
 *     WARN_EVERY_MS) says the refusal persists and a person is needed;
 *   - stuck too long: a 403 at least `recheckAfterMs` (default 6 h) after the episode's last
 *     attempt, automatic or manual, gets one more automatic try ("recheck"). Few attempts a day,
 *     not a cycle; the daily cap still applies;
 *   - every log line names the episode and the trigger (first-403 / recheck / manual), and a
 *     manual retry counts as the episode's latest attempt, so the two coordinate;
 *   - the first successful API call (`noteOk`) ends the episode, so a later, separate 403 gets
 *     its own single try;
 *   - outer bound: at most `restartBudget` automatic restarts per rolling 24 h (default 3,
 *     persisted by the host so a crash loop cannot reset it);
 *   - manual (`recover(reason, { manual: true })`, SIGUSR2): forced. An operator's explicit
 *     request always runs its own restart (after one already in flight), ignores the episode
 *     state and the cap, and does not spend the automatic budget. Automatic attempts can be missed;
 *   - `recover()` resolves true when a restart ran and finished, false when it was skipped or
 *     failed. It never rejects.
 * Time O(1) per call; space O(1).
 */

const WARN_EVERY_MS = 5 * 60 * 1000;
const RECHECK_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * @param {object} deps
 * @param {function(): Promise<boolean>} deps.restart relaunch + warm-up + kept tab; true on success
 * @param {function(): number} [deps.now] clock (tests)
 * @param {object} [deps.log] console-like logger
 * @param {object} [deps.restartBudget] action budget ({ trySpend }) for automatic restarts
 * @param {number} [deps.recheckAfterMs] stuck-episode re-check interval (default 6 h)
 */
function createSessionRecovery(deps) {
  const restart = deps.restart;
  const now = deps.now || Date.now;
  const log = deps.log || console;
  let inflight = null;
  const recheckAfterMs = deps.recheckAfterMs > 0 ? deps.recheckAfterMs : RECHECK_AFTER_MS;
  let tried = false; // a restart (auto or manual) already ran in this episode
  let triedAt = 0; // last attempt in this episode
  let lastTrigger = "";
  let episode = 0; // increments when a new episode starts
  let attemptsInEpisode = 0;
  let lastWarnAt = 0;
  const listeners = [];

  function fmt(t) {
    return t ? new Date(t).toISOString() : "never";
  }

  // Throttled "still refused" warning; the reason carries the refusal description.
  function tag() {
    return `[SessionRecovery] episode #${episode}`;
  }

  function warnStuck(reason, why) {
    const t = now();
    if (t - lastWarnAt < WARN_EVERY_MS) return;
    lastWarnAt = t;
    const next = tried ? ` Next automatic re-check: first 403 after ${fmt(triedAt + recheckAfterMs)}.` : "";
    log.warn(`${tag()} ${why}; not restarting now, needs a human. ` +
      `Latest refusal: ${reason || "unspecified"}.${next} ` +
      "Retry by hand: `sudo systemctl kill --kill-whom=main -s USR2 direct-streams-providers`.");
  }

  function run(reason, trigger) {
    if (!tried) {
      episode++;
      attemptsInEpisode = 0;
    }
    tried = true;
    triedAt = now();
    lastTrigger = trigger;
    attemptsInEpisode++;
    log.warn(`${tag()} attempt ${attemptsInEpisode} trigger=${trigger}: restarting browser session (${reason || "unspecified"})`);
    const started = now();
    inflight = Promise.resolve()
      .then(restart)
      .then((ok) => !!ok)
      .catch((err) => {
        log.warn("[SessionRecovery] restart failed:", (err && err.message) || err);
        return false;
      })
      .then((ok) => {
        inflight = null;
        log.warn(`${tag()} attempt ${attemptsInEpisode} trigger=${trigger}: restart ${ok ? "finished" : "failed"} in ${now() - started}ms`);
        if (ok) for (const fn of listeners) { try { fn(); } catch (_) {} }
        return ok;
      });
    return inflight;
  }

  function recover(reason, opts) {
    const manual = !!(opts && opts.manual);
    // Manual is forced: it always runs its own restart, after any one already in flight.
    // Automatic attempts can be missed: they share an in-flight restart or are skipped below.
    if (manual) {
      if (inflight) return inflight.then(() => recover(reason, opts));
      return run(reason, "manual");
    }
    if (inflight) return inflight;
    const recheck = tried && now() - triedAt >= recheckAfterMs;
    if (tried && !recheck) {
      warnStuck(reason, `403 persists after attempt ${attemptsInEpisode} (trigger=${lastTrigger}) at ${fmt(triedAt)}`);
      return Promise.resolve(false);
    }
    if (deps.restartBudget) {
      const spend = deps.restartBudget.trySpend(1);
      if (!spend.ok) {
        warnStuck(reason, `automatic restart cap reached (${spend.reason})`);
        return Promise.resolve(false);
      }
    }
    return run(reason, recheck ? "recheck" : "first-403");
  }

  function noteOk() {
    if (tried) log.log(`${tag()} over: lookups restored after ${attemptsInEpisode} attempt(s), last trigger=${lastTrigger} at ${fmt(triedAt)}`);
    tried = false;
    triedAt = 0;
    lastTrigger = "";
    attemptsInEpisode = 0;
    lastWarnAt = 0;
  }

  // Called after every successful restart (e.g. to drop cached "forbidden" results).
  function onRecovered(fn) {
    if (typeof fn === "function") listeners.push(fn);
  }

  function state() {
    return { episode, tried, triedAt, lastTrigger, attemptsInEpisode, inflight: !!inflight };
  }

  return { recover, noteOk, onRecovered, state };
}

module.exports = { createSessionRecovery, WARN_EVERY_MS, RECHECK_AFTER_MS };
