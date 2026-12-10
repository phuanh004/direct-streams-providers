/**
 * Hard ceilings on upstream work, ported from the assistant repo's `social/humanize.py`
 * `ActionBudget` (my-assistant-llm#1044). Blast-radius control, not stealth: a bug or a client
 * retry storm hits a fixed limit instead of sending the site an unbounded stream of requests.
 *
 * Like the Python original it refuses instead of waiting: `trySpend()` returns
 * `{ ok: false, reason }` at the limit, and the caller answers with an error. Nothing is queued,
 * delayed or retried later.
 *
 * Two rolling windows (one hour, one day). Space O(perDay) timestamps; trySpend is O(perDay) in
 * the worst case (pruning), with perDay in the hundreds.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function positiveInt(value, fallback) {
  const n = parseInt(value, 10);
  return n > 0 ? n : fallback;
}

/**
 * @param {object} cfg
 * @param {string} cfg.label name used in refusal reasons and logs
 * @param {number} cfg.perHour cap in any rolling hour
 * @param {number} cfg.perDay cap in any rolling 24 hours
 * @param {function(): number} [cfg.now] clock (tests)
 * @param {number[]} [cfg.stamps] restored spend times (persisted budgets)
 * @param {function(number[]): void} [cfg.onChange] called with the stamps after each spend
 */
function createActionBudget(cfg) {
  const label = cfg.label || "action";
  const perHour = positiveInt(cfg.perHour, 1);
  const perDay = positiveInt(cfg.perDay, perHour);
  const now = cfg.now || Date.now;
  let stamps = Array.isArray(cfg.stamps) ? cfg.stamps.filter((t) => typeof t === "number").sort((a, b) => a - b) : [];

  function prune(t) {
    let i = 0;
    while (i < stamps.length && t - stamps[i] >= DAY_MS) i++;
    if (i) stamps = stamps.slice(i);
  }

  function counts(t) {
    prune(t);
    let hour = 0;
    for (let i = stamps.length - 1; i >= 0 && t - stamps[i] < HOUR_MS; i--) hour++;
    return { hour, day: stamps.length };
  }

  function trySpend(n) {
    const k = positiveInt(n, 1);
    const t = now();
    const c = counts(t);
    if (c.hour + k > perHour) return { ok: false, reason: `${label}: hourly cap reached (${c.hour}/${perHour})` };
    if (c.day + k > perDay) return { ok: false, reason: `${label}: daily cap reached (${c.day}/${perDay})` };
    for (let i = 0; i < k; i++) stamps.push(t);
    if (cfg.onChange) {
      try { cfg.onChange(stamps.slice()); } catch (_) {}
    }
    return { ok: true };
  }

  function state() {
    const c = counts(now());
    return { label, perHour, perDay, hour: c.hour, day: c.day };
  }

  return { trySpend, state };
}

module.exports = { createActionBudget, positiveInt, HOUR_MS, DAY_MS };
