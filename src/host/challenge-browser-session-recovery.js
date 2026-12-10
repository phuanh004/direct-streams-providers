/**
 * Automatic recovery of the challenge browser's site session (my-assistant-llm#1044).
 *
 * Seen live 2026-12-08: after days of uptime FlyStream started answering every in-page API call
 * from the kept tab with HTTP 403, across titles, until the companion was restarted. A restart
 * relaunches the browser on the same persistent profile, warms up on the home page (the site's
 * bot check runs again) and reopens the kept API tab. That is the only action proven to clear
 * it, so recovery runs exactly that sequence (`restart`), nothing lighter.
 *
 * Contract:
 *   - single-flight: concurrent 403s (several titles, clients retrying) share one recovery;
 *   - backoff: if the 403 persists after a recovery, the next one waits 5, 10, 20, 40, then
 *     60 min (cap), so a real site-side rule cannot turn into a relaunch loop;
 *   - reset: the first successful API call (`noteOk`) clears the backoff;
 *   - `recover()` resolves true when a restart ran and finished, false when it was skipped
 *     (backing off) or failed. It never rejects.
 * Time O(1) per call; space O(1).
 */

const BACKOFF_MS = [5, 10, 20, 40, 60].map((m) => m * 60 * 1000);

/**
 * @param {object} deps
 * @param {function(): Promise<boolean>} deps.restart relaunch + warm-up + kept tab; true on success
 * @param {function(): number} [deps.now] clock (tests)
 * @param {object} [deps.log] console-like logger
 */
function createSessionRecovery(deps) {
  const restart = deps.restart;
  const now = deps.now || Date.now;
  const log = deps.log || console;
  let inflight = null;
  let attempts = 0; // recoveries since the last successful call
  let nextAllowedAt = 0;
  const listeners = [];

  function recover(reason) {
    if (inflight) return inflight;
    const t = now();
    if (t < nextAllowedAt) {
      return Promise.resolve(false);
    }
    attempts++;
    nextAllowedAt = t + BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
    if (attempts > 1) {
      log.warn(`[SessionRecovery] previous recovery did not restore lookups (attempt ${attempts})`);
    }
    log.warn(`[SessionRecovery] restarting browser session (attempt ${attempts}): ${reason || "unspecified"}`);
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
        log.warn(`[SessionRecovery] restart ${ok ? "finished" : "failed"} in ${now() - started}ms; next allowed in ${Math.round((nextAllowedAt - now()) / 60000)} min`);
        if (ok) for (const fn of listeners) { try { fn(); } catch (_) {} }
        return ok;
      });
    return inflight;
  }

  function noteOk() {
    if (attempts > 0) log.log(`[SessionRecovery] lookups restored after ${attempts} recovery attempt(s)`);
    attempts = 0;
    nextAllowedAt = 0;
  }

  // Called after every successful restart (e.g. to drop cached "forbidden" results).
  function onRecovered(fn) {
    if (typeof fn === "function") listeners.push(fn);
  }

  function state() {
    return { attempts, nextAllowedAt, inflight: !!inflight };
  }

  return { recover, noteOk, onRecovered, state };
}

module.exports = { createSessionRecovery, BACKOFF_MS };
