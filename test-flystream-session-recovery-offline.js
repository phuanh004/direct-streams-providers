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

const { createSessionRecovery, WARN_EVERY_MS } = require("./src/host/challenge-browser-session-recovery");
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
  // Manual is forced: during an in-flight automatic restart it waits, then runs its own.
  {
    let restarts = 0;
    let release;
    const rec = createSessionRecovery({ restart: () => new Promise((r) => { restarts++; release = r; }), log: quiet });
    const auto = rec.recover("403");
    const manual = rec.recover("operator", { manual: true });
    await tick();
    assert.strictEqual(restarts, 1);
    release(true);
    assert.strictEqual(await auto, true);
    await tick();
    assert.strictEqual(restarts, 2, "manual ran its own restart after the automatic one");
    release(true);
    assert.strictEqual(await manual, true);
    assert.strictEqual(rec.state().lastTrigger, "manual");
  }
  console.log("✓ concurrent 403s share one restart; a manual retry is forced (runs after an in-flight one)");

  // 2. One try per episode: first 403 restarts, later 403s only warn (throttled); a success ends
  //    the episode; failed restart -> false; listeners on success.
  {
    let t = 1000000;
    let restarts = 0;
    const warns = [];
    const rec = createSessionRecovery({
      restart: async () => { restarts++; return true; },
      now: () => t,
      log: { log() {}, warn: (m) => warns.push(String(m)) },
    });
    assert.strictEqual(await rec.recover("403 a"), true, "first 403 of the episode restarts");
    assert.strictEqual(await rec.recover("403 b"), false, "second 403 does not restart");
    assert.strictEqual(await rec.recover("403 c"), false);
    t += 60 * 60 * 1000; // an hour later, still inside the 6 h re-check window
    assert.strictEqual(await rec.recover("403 d"), false, "no restart before the re-check time");
    assert.strictEqual(restarts, 1);
    const stuck = warns.filter((w) => /episode #1 403 persists after attempt 1 \(trigger=first-403\) at .*needs a human. Latest refusal: 403 .*Next automatic re-check/.test(w));
    assert.strictEqual(stuck.length, 2, "stuck warning throttled: once at b, once an hour later at d");
    assert.ok(WARN_EVERY_MS === 5 * 60 * 1000);

    // Manual retry inside the episode counts as its latest attempt: the re-check is measured from it.
    t += 5 * 60 * 60 * 1000; // 6 h after the first attempt
    assert.strictEqual(await rec.recover("operator", { manual: true }), true);
    assert.deepStrictEqual(
      (({ episode, attemptsInEpisode, lastTrigger }) => ({ episode, attemptsInEpisode, lastTrigger }))(rec.state()),
      { episode: 1, attemptsInEpisode: 2, lastTrigger: "manual" }
    );
    t += 60 * 60 * 1000;
    assert.strictEqual(await rec.recover("403 e"), false, "auto re-check waits 6 h from the manual attempt");
    t += 5 * 60 * 60 * 1000;
    assert.strictEqual(await rec.recover("403 f"), true, "stuck 6 h after the last attempt -> one re-check");
    assert.strictEqual(rec.state().lastTrigger, "recheck");
    assert.strictEqual(await rec.recover("403 g"), false, "and only one");
    assert.ok(warns.some((w) => /episode #1 attempt 3 trigger=recheck: restarting/.test(w)));
    assert.strictEqual(restarts, 3);

    rec.noteOk();
    assert.deepStrictEqual(rec.state(), { episode: 1, tried: false, triedAt: 0, lastTrigger: "", attemptsInEpisode: 0, inflight: false });
    assert.strictEqual(await rec.recover("new episode"), true, "a success ends the episode; next 403 gets one try");
    assert.strictEqual(rec.state().episode, 2);
    assert.ok(warns.some((w) => /episode #2 attempt 1 trigger=first-403/.test(w)));
    assert.strictEqual(restarts, 4);

    const failing = createSessionRecovery({ restart: async () => { throw new Error("launch failed"); }, log: quiet });
    assert.strictEqual(await failing.recover("x"), false, "a failed restart resolves false, never rejects");
    assert.strictEqual(await failing.recover("y"), false, "and is not retried automatically");
    let heard = 0;
    const listened = createSessionRecovery({ restart: async () => true, log: quiet });
    listened.onRecovered(() => heard++);
    await listened.recover("y");
    assert.strictEqual(heard, 1);
  }
  console.log("✓ one restart per 403 episode; throttled \"needs a human\" warnings; 6 h re-check from the last auto/manual attempt; episode + trigger logged");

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
