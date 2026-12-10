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
 *   - 403 again after that restart: no further automatic restart. A warning (at most every
 *     WARN_EVERY_MS) says the refusal persists and a person is needed;
 *   - the first successful API call (`noteOk`) ends the episode, so a later, separate 403 gets
 *     its own single try;
 *   - outer bound: at most `restartBudget` automatic restarts per rolling 24 h (default 3,
 *     persisted by the host so a crash loop cannot reset it);
 *   - manual (`recover(reason, { manual: true })`, SIGUSR2): an operator's explicit request,
 *     always runs and does not spend the automatic budget;
 *   - `recover()` resolves true when a restart ran and finished, false when it was skipped or
 *     failed. It never rejects.
 * Time O(1) per call; space O(1).
 */

const WARN_EVERY_MS = 5 * 60 * 1000;

/**
 * @param {object} deps
 * @param {function(): Promise<boolean>} deps.restart relaunch + warm-up + kept tab; true on success
 * @param {function(): number} [deps.now] clock (tests)
 * @param {object} [deps.log] console-like logger
 * @param {object} [deps.restartBudget] action budget ({ trySpend }) for automatic restarts
 */
function createSessionRecovery(deps) {
  const restart = deps.restart;
  const now = deps.now || Date.now;
  const log = deps.log || console;
  let inflight = null;
  let tried = false; // an automatic restart already ran in this episode
  let triedAt = 0;
  let lastWarnAt = 0;
  const listeners = [];

  function fmt(t) {
    return t ? new Date(t).toISOString() : "never";
  }

  // Throttled "still refused" warning; the reason carries the refusal description.
  function warnStuck(reason, why) {
    const t = now();
    if (t - lastWarnAt < WARN_EVERY_MS) return;
    lastWarnAt = t;
    log.warn(`[SessionRecovery] ${why}; not restarting automatically, needs a human. ` +
      `Latest refusal: ${reason || "unspecified"}. ` +
      "Check the refusal, then `sudo systemctl kill -s USR2 direct-streams-providers` to retry by hand.");
  }

  function run(reason, manual) {
    log.warn(`[SessionRecovery] restarting browser session${manual ? " (manual)" : " (first 403 of this episode)"}: ${reason || "unspecified"}`);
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
        log.warn(`[SessionRecovery] restart ${ok ? "finished" : "failed"} in ${now() - started}ms`);
        if (ok) for (const fn of listeners) { try { fn(); } catch (_) {} }
        return ok;
      });
    return inflight;
  }

  function recover(reason, opts) {
    const manual = !!(opts && opts.manual);
    if (inflight) return inflight;
    if (manual) return run(reason, true);
    if (tried) {
      warnStuck(reason, `403 persists after the automatic restart at ${fmt(triedAt)}`);
      return Promise.resolve(false);
    }
    if (deps.restartBudget) {
      const spend = deps.restartBudget.trySpend(1);
      if (!spend.ok) {
        warnStuck(reason, `automatic restart cap reached (${spend.reason})`);
        return Promise.resolve(false);
      }
    }
    tried = true;
    triedAt = now();
    return run(reason, false);
  }

  function noteOk() {
    if (tried) log.log(`[SessionRecovery] lookups restored; episode that began with the restart at ${fmt(triedAt)} is over`);
    tried = false;
    triedAt = 0;
    lastWarnAt = 0;
  }

  // Called after every successful restart (e.g. to drop cached "forbidden" results).
  function onRecovered(fn) {
    if (typeof fn === "function") listeners.push(fn);
  }

  function state() {
    return { tried, triedAt, inflight: !!inflight };
  }

  return { recover, noteOk, onRecovered, state };
}

module.exports = { createSessionRecovery, WARN_EVERY_MS };
