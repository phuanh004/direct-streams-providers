/**
 * Shared upstream politeness primitives (QuickJS/Hermes safe: no Node APIs, no timers needed).
 *
 * - parseRetryAfterMs(value): RFC 9110 Retry-After (delta-seconds or HTTP-date) -> ms, 0 if absent
 *   or unparseable. O(1).
 * - UpstreamCooldown: "this host told us to back off" window, shared across requests. A 429 starts
 *   max(floorMs, Retry-After); a later, shorter 429 never shortens it. Extend it to change what
 *   counts as a back-off answer (override isBackoffStatus) or how long to wait (override
 *   cooldownMsFor). O(1) time and space per call.
 * - makeConcurrencyLimiter(k): FIFO promise pool, at most k tasks in flight. O(1) per enqueue and
 *   dequeue (index head, no Array#shift), O(n) space for n queued tasks.
 */

function readHeader(res, name) {
  return res && res.headers && typeof res.headers.get === "function" ? res.headers.get(name) : null;
}

function parseRetryAfterMs(value, nowMs) {
  if (value == null || value === "") return 0;
  const raw = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.max(0, Number(raw) * 1000);
  const at = Date.parse(raw);
  if (!isFinite(at)) return 0;
  return Math.max(0, at - (nowMs == null ? Date.now() : nowMs));
}

class UpstreamCooldown {
  /** @param {{ name?: string, floorMs?: number }} [opts] */
  constructor(opts) {
    const o = opts || {};
    this.name = o.name || "upstream";
    this.floorMs = o.floorMs == null ? 10 * 60 * 1000 : o.floorMs;
    this.until = 0;
  }

  now() {
    return Date.now();
  }

  /** Statuses that mean "slow down". Subclasses may add e.g. 492 or 503. */
  isBackoffStatus(status) {
    return status === 429;
  }

  /** Cooldown for one back-off answer: never shorter than floorMs. */
  cooldownMsFor(res) {
    return Math.max(this.floorMs, parseRetryAfterMs(readHeader(res, "retry-after"), this.now()));
  }

  isActive() {
    return this.now() < this.until;
  }

  remainingMs() {
    return Math.max(0, this.until - this.now());
  }

  /**
   * Feed every upstream response through here.
   * @returns {boolean} true when the response was a back-off answer (cooldown started/extended)
   */
  observe(res) {
    if (!res || !this.isBackoffStatus(res.status)) return false;
    const until = this.now() + this.cooldownMsFor(res);
    if (until > this.until) this.until = until;
    return true;
  }

  reset() {
    this.until = 0;
  }
}

function makeConcurrencyLimiter(k) {
  const max = Math.max(1, k | 0);
  let active = 0;
  let head = 0;
  let queue = [];
  const pump = () => {
    while (active < max && head < queue.length) {
      const job = queue[head];
      queue[head++] = null;
      if (head === queue.length) {
        queue = [];
        head = 0;
      }
      active++;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .then(() => {
          active--;
          pump();
        });
    }
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      pump();
    });
}

module.exports = { parseRetryAfterMs, UpstreamCooldown, makeConcurrencyLimiter };
