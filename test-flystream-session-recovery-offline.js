/**
 * Offline tests for automatic FlyStream session recovery (my-assistant-llm#1044). No network:
 * global fetch throws, the host browser is a stub.
 * Covers: single-flight, backoff + reset, restart failure, the provider's 403 trigger and refusal
 * description, hosts without recover(), and the end-to-end path 403 -> recovery -> forbidden cache
 * cleared -> retry lands in the cache.
 * Run: node test-flystream-session-recovery-offline.js
 */
const assert = require("assert");

global.fetch = async (url) => {
  throw new Error("network disabled in offline test: " + url);
};

const { createSessionRecovery, BACKOFF_MS } = require("./src/host/challenge-browser-session-recovery");
const quiet = { log() {}, warn() {} };
const tick = () => new Promise((r) => setImmediate(r));

(async () => {
  // 1. Single-flight: N concurrent 403s -> one restart.
  {
    let restarts = 0;
    let release;
    const rec = createSessionRecovery({ restart: () => new Promise((r) => { restarts++; release = r; }), log: quiet });
    const ps = Array.from({ length: 8 }, () => rec.recover("403"));
    await tick();
    assert.strictEqual(restarts, 1, "one restart for concurrent refusals");
    assert.ok(rec.state().inflight);
    release(true);
    assert.deepStrictEqual(await Promise.all(ps), Array(8).fill(true));
    assert.strictEqual(rec.state().inflight, false);
  }
  console.log("✓ concurrent 403s share one restart");

  // 2. Backoff 5/10/20/40/60 min (cap), reset by a successful call; restart failure -> false.
  {
    let t = 1000000;
    let restarts = 0;
    const rec = createSessionRecovery({ restart: async () => { restarts++; return true; }, now: () => t, log: quiet });
    assert.strictEqual(await rec.recover("a"), true);
    assert.strictEqual(await rec.recover("b"), false, "skipped inside the first backoff window");
    assert.strictEqual(restarts, 1);
    const expect = [5, 10, 20, 40, 60, 60].map((m) => m * 60000);
    assert.deepStrictEqual(BACKOFF_MS.concat(BACKOFF_MS[4]), expect);
    for (let i = 0; i < 5; i++) {
      t = rec.state().nextAllowedAt - 1;
      assert.strictEqual(await rec.recover("early"), false);
      t += 1;
      const before = t;
      assert.strictEqual(await rec.recover("due"), true);
      assert.strictEqual(rec.state().nextAllowedAt - before, expect[i + 1], `window after attempt ${i + 2}`);
    }
    rec.noteOk();
    assert.deepStrictEqual(rec.state(), { attempts: 0, nextAllowedAt: 0, inflight: false });
    assert.strictEqual(await rec.recover("after ok"), true, "a success clears the backoff");

    const failing = createSessionRecovery({ restart: async () => { throw new Error("launch failed"); }, log: quiet });
    assert.strictEqual(await failing.recover("x"), false, "a failed restart resolves false, never rejects");
    let heard = 0;
    const listened = createSessionRecovery({ restart: async () => true, log: quiet });
    listened.onRecovered(() => heard++);
    await listened.recover("y");
    assert.strictEqual(heard, 1);
  }
  console.log("✓ backoff 5/10/20/40/60 min, reset on success, failed restart -> false, listeners");

  // 3. Provider trigger + refusal description; hosts without recover() unaffected.
  const api = require("./src/flystream/flystream-api-streams");
  {
    const html = "<html><head><title>Access denied\n</title></head><body>cf</body></html>";
    assert.strictEqual(api.describeRefusal({ ct: "text/html; charset=utf-8", body: html }), "text/html title=Access denied len=" + html.length);
    const json = JSON.stringify({ error: "session expired" });
    assert.strictEqual(api.describeRefusal({ ct: "application/json", body: json }), "application/json error=session expired len=" + json.length);
    assert.strictEqual(api.describeRefusal({ body: "" }), "unknown type len=0");
  }
  console.log("✓ refusal described without cookies: type, title / JSON error, length");

  // 4. End to end through getStreamResult with a stub host browser.
  const fly = require("./src/flystream/index");
  const meta = { title: "Godzilla x Kong", year: 2024 };
  const okBody = JSON.stringify({ streams: [{ url: "/hls/ok.m3u8", quality: "1080p" }] });
  let mode = "403";
  let recoverCalls = 0;
  let okNotes = 0;
  let finishRecovery;
  global.challengeBrowser = {
    execute: async () => ({
      status: 200,
      result: mode === "captcha"
        ? JSON.stringify({ status: 403, ct: "text/html", body: "<title>Just a moment</title><div class=cf-turnstile></div>" })
        : mode === "403"
        ? JSON.stringify({ status: 403, ct: "text/html", body: "<title>Forbidden</title>" })
        : JSON.stringify({ status: 200, ct: "application/json", body: okBody }),
      cookies: "c=1",
      userAgent: "UA",
    }),
    recover: () => {
      recoverCalls++;
      return new Promise((r) => (finishRecovery = r));
    },
    noteSessionOk: () => okNotes++,
  };
  const warn = console.warn;
  const logs = [];
  console.warn = (...a) => logs.push(a.join(" "));
  const log = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    const a = await fly.getStreamResult("900001", "movie", 1, 1, { meta });
    const b = await fly.getStreamResult("900002", "movie", 1, 1, { meta });
    assert.strictEqual(a.error, "upstream_forbidden");
    assert.strictEqual(b.error, "upstream_forbidden");
    assert.strictEqual(recoverCalls, 2, "each 403 asks the host (the host single-flights)");
    assert.ok(logs.some((l) => /browser HTTP 403 \(text\/html title=Forbidden len=24\)/.test(l)), "refusal reason logged");
    assert.strictEqual((await fly.getStreamResult("900002", "movie", 1, 1, { meta })).error, "upstream_forbidden", "cached while recovering");

    mode = "ok"; // the restarted session is accepted
    finishRecovery(true);
    for (let i = 0; i < 20; i++) await tick();
    const after = await fly.getStreamResult("900002", "movie", 1, 1, { meta });
    assert.ok(!after.error, "forbidden entry cleared and the retry filled the cache");
    assert.deepStrictEqual(after.streams.map((s) => s.url), ["https://flystream.net/hls/ok.m3u8"]);
    assert.ok(okNotes >= 1, "a successful call resets the host backoff");
    assert.ok(logs.some((l) => /retry after session recovery: 1 stream\(s\)/.test(l)));

    // An interactive checkpoint never triggers a restart (R13: stop and tell a human).
    mode = "captcha";
    const before = recoverCalls;
    const cp = await fly.getStreamResult("900004", "movie", 1, 1, { meta });
    assert.strictEqual(cp.error, "upstream_forbidden");
    assert.strictEqual(recoverCalls, before, "no recovery for a CAPTCHA page");
    assert.ok(logs.some((l) => /interactive checkpoint; automatic recovery skipped/.test(l)));

    // Host without recover(): a 403 is still reported, nothing else happens.
    mode = "403";
    delete global.challengeBrowser.recover;
    const c = await fly.getStreamResult("900003", "movie", 1, 1, { meta });
    assert.strictEqual(c.error, "upstream_forbidden");
  } finally {
    console.warn = warn;
    console.log = log;
    delete global.challengeBrowser;
  }
  console.log("✓ 403 -> host recovery -> stale forbidden entries dropped -> retry cached; no recover() -> plain 403");

  console.log("🎉 FlyStream session recovery offline tests passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
