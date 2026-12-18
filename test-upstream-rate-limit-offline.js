/**
 * Offline tests for src/shared/upstream-rate-limit.js (no network): Retry-After parsing,
 * UpstreamCooldown (floor, extend-only, subclass overrides) and the FIFO concurrency limiter.
 * Run: node test-upstream-rate-limit-offline.js
 */
const assert = require("assert");
const { parseRetryAfterMs, UpstreamCooldown, makeConcurrencyLimiter } = require("./src/shared/upstream-rate-limit");

const res = (status, retryAfter) => ({ status, headers: { get: (k) => (k === "retry-after" ? retryAfter : null) } });

(async () => {
  // parseRetryAfterMs
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  assert.strictEqual(parseRetryAfterMs("120", now), 120000);
  assert.strictEqual(parseRetryAfterMs(" 1.5 ", now), 1500);
  assert.strictEqual(parseRetryAfterMs("0", now), 0);
  assert.strictEqual(parseRetryAfterMs(new Date(now + 90000).toUTCString(), now), 90000);
  assert.strictEqual(parseRetryAfterMs(new Date(now - 90000).toUTCString(), now), 0, "past date -> 0");
  for (const junk of [null, undefined, "", "soon", "-5", "1e3"]) assert.strictEqual(parseRetryAfterMs(junk, now), 0, String(junk));
  console.log("✓ parseRetryAfterMs: seconds, decimals, HTTP-date, past date, junk");

  // UpstreamCooldown with a controllable clock (subclass overrides now())
  class Clocked extends UpstreamCooldown {
    constructor(o) {
      super(o);
      this.t = 1000;
    }
    now() {
      return this.t;
    }
  }
  const c = new Clocked({ floorMs: 60000 });
  assert.strictEqual(c.observe(res(200)), false);
  assert.strictEqual(c.observe(null), false);
  assert.strictEqual(c.observe(res(503)), false, "503 is not back-off by default");
  assert.strictEqual(c.isActive(), false);
  assert.strictEqual(c.observe(res(429)), true);
  assert.strictEqual(c.remainingMs(), 60000, "floor applies without Retry-After");
  c.observe(res(429, "300"));
  assert.strictEqual(c.remainingMs(), 300000, "longer Retry-After extends");
  c.observe(res(429, "5"));
  assert.strictEqual(c.remainingMs(), 300000, "shorter 429 never shortens");
  c.t += 300000;
  assert.strictEqual(c.isActive(), false, "expires exactly at until");
  c.observe(res(429));
  c.reset();
  assert.strictEqual(c.isActive(), false);
  console.log("✓ UpstreamCooldown: floor, extend-only, expiry, reset");

  // Inheritance: a subclass widens what counts as back-off and caps the wait.
  class CdnCooldown extends Clocked {
    isBackoffStatus(s) {
      return s === 429 || s === 492 || s === 503;
    }
    cooldownMsFor(r) {
      return Math.min(super.cooldownMsFor(r), 120000);
    }
  }
  const d = new CdnCooldown({ floorMs: 30000 });
  assert.strictEqual(d.observe(res(492)), true);
  assert.strictEqual(d.remainingMs(), 30000);
  d.observe(res(503, "3600"));
  assert.strictEqual(d.remainingMs(), 120000, "subclass cap applied");
  assert.ok(d instanceof UpstreamCooldown);
  console.log("✓ UpstreamCooldown subclass: custom statuses and capped wait");

  // makeConcurrencyLimiter: cap, FIFO order, rejection isolation, k<1 clamps to 1
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const limit = makeConcurrencyLimiter(3);
  let inflight = 0;
  let peak = 0;
  const started = [];
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) =>
      limit(async () => {
        started.push(i);
        inflight++;
        peak = Math.max(peak, inflight);
        await sleep(5);
        inflight--;
        if (i === 4) throw new Error("boom");
        return i;
      })
    )
  );
  assert.strictEqual(peak, 3);
  assert.deepStrictEqual(started, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], "FIFO start order");
  assert.strictEqual(results[4].status, "rejected");
  assert.strictEqual(results.filter((r) => r.status === "fulfilled").length, 9, "one failure does not stall the queue");
  const one = makeConcurrencyLimiter(0);
  let p1 = 0;
  let a1 = 0;
  await Promise.all([1, 2, 3].map(() => one(async () => ((a1++, (p1 = Math.max(p1, a1))), await sleep(2), a1--))));
  assert.strictEqual(p1, 1, "k=0 clamps to 1");
  const sync = await limit(() => 42);
  assert.strictEqual(sync, 42, "sync task values pass through");
  console.log("✓ makeConcurrencyLimiter: cap, FIFO, failure isolation, k clamp, sync tasks");

  console.log("\n🎉 upstream rate-limit offline tests passed\n");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
