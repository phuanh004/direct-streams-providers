/**
 * Offline tests for the upstream hard caps (src/host/action-budget.js; my-assistant-llm#1044).
 * No network, no browser launch. Covers the rolling hour/day windows, refusal (never waiting),
 * restored stamps, the daily restart cap and its persistence, the manual override, env overrides,
 * cache hits not spending, and the Stremio playlist route.
 * Run: node test-flystream-action-budget-offline.js
 */
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

global.fetch = async (url) => {
  throw new Error("network disabled in offline test: " + url);
};

const { createActionBudget, HOUR_MS, DAY_MS } = require("./src/host/action-budget");
const { createSessionRecovery } = require("./src/host/challenge-browser-session-recovery");
const quiet = { log() {}, warn() {} };

(async () => {
  // 1. Rolling windows; refusal is immediate and names the cap.
  {
    let t = 10 * DAY_MS;
    let saved = null;
    const b = createActionBudget({ label: "api", perHour: 3, perDay: 5, now: () => t, onChange: (s) => (saved = s) });
    for (let i = 0; i < 3; i++) assert.ok(b.trySpend().ok);
    assert.deepStrictEqual(b.trySpend(), { ok: false, reason: "api: hourly cap reached (3/3)" });
    assert.strictEqual(saved.length, 3, "a refused spend is not recorded");
    t += HOUR_MS; // the hour rolls over, the day does not
    assert.ok(b.trySpend().ok && b.trySpend().ok);
    assert.deepStrictEqual(b.trySpend(), { ok: false, reason: "api: daily cap reached (5/5)" });
    t += DAY_MS;
    assert.ok(b.trySpend().ok, "a new day frees the budget");
    assert.deepStrictEqual(b.state(), { label: "api", perHour: 3, perDay: 5, hour: 1, day: 1 });
    const restored = createActionBudget({ label: "r", perHour: 2, perDay: 2, now: () => t, stamps: [t - 1000, t - 2000, "junk"] });
    assert.strictEqual(restored.trySpend().ok, false, "restored stamps count");
    const old = createActionBudget({ label: "r", perHour: 2, perDay: 2, now: () => t, stamps: [t - DAY_MS - 1] });
    assert.ok(old.trySpend().ok, "stamps older than a day are dropped");
  }
  console.log("✓ rolling hour/day windows, immediate refusal, restored stamps");

  // 2. Restart cap: 3 automatic restarts per day, then stop (logged once); manual still runs.
  {
    let t = 20 * DAY_MS;
    let restarts = 0;
    const warns = [];
    const budget = createActionBudget({ label: "automatic session restarts", perHour: 3, perDay: 3, now: () => t });
    const rec = createSessionRecovery({
      restart: async () => { restarts++; return true; },
      now: () => t,
      restartBudget: budget,
      log: { log() {}, warn: (m) => warns.push(m) },
    });
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(await rec.recover("403"), true);
      rec.noteOk(); // the episode ends; the next 403 is a new episode
      t += 60000;
    }
    assert.strictEqual(await rec.recover("403"), false, "4th episode's restart in a day refused by the cap");
    assert.strictEqual(await rec.recover("403"), false);
    assert.strictEqual(restarts, 3);
    assert.strictEqual(warns.filter((w) => /automatic restart cap reached .*needs a human/.test(w)).length, 1, "logged once (throttled)");
    assert.strictEqual(await rec.recover("operator", { manual: true }), true, "manual bypasses cap and backoff");
    assert.strictEqual(restarts, 4);
    assert.strictEqual(budget.state().day, 3, "manual does not spend the automatic budget");
  }
  console.log("✓ 3 automatic restarts/day then stop (logged once); manual SIGUSR2 path still runs");

  // 3. Host: env overrides, allow(), persisted restart count survives a process restart.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsp-budget-"));
  Object.assign(process.env, {
    DSP_STATE_DIR: stateDir,
    FLYSTREAM_BUDGET_HOURLY: "2",
    FLYSTREAM_BUDGET_DAILY: "9",
    STREMIO_PLAYLIST_BUDGET_HOURLY: "1",
    FLYSTREAM_RESTARTS_DAILY: "1",
  });
  const hostPath = require.resolve("./src/host/chromium-challenge-browser");
  const warn = console.warn;
  const log = console.log;
  console.warn = () => {};
  console.log = () => {};
  try {
    let host = require(hostPath);
    assert.ok(host.allow("flystream-api").ok && host.allow("flystream-api").ok);
    assert.strictEqual(host.allow("flystream-api").ok, false, "env hourly cap 2");
    assert.ok(host.allow("stremio-playlist").ok);
    assert.strictEqual(host.allow("stremio-playlist").ok, false, "env playlist cap 1");
    assert.ok(host.allow("unknown-kind").ok);
    // No browser was launched; a restart without session URLs just reports false, but spends.
    assert.strictEqual(await host.recover("403"), false);
    const file = path.join(stateDir, "session-restarts.json");
    assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).restarts.length, 1, "restart persisted");
    assert.strictEqual((fs.statSync(file).mode & 0o777).toString(8), "600");
    delete require.cache[hostPath]; // a new process: counters reset, restart count restored
    host = require(hostPath);
    assert.ok(host.allow("flystream-api").ok, "hourly lookup budget is per process");
    assert.deepStrictEqual(host.budgetState().restarts.day, 1, "daily restart count restored from disk");
    assert.strictEqual(await host.recover("403 again"), false, "cap still applies after a process restart");
    assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).restarts.length, 1);
  } finally {
    console.warn = warn;
    console.log = log;
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
  console.log("✓ host: env overrides, allow(), restart count persisted 0600 and restored");

  // 4. Provider: refusal -> budget_exceeded without a browser call; cache hits do not spend.
  {
    const fly = require("./src/flystream/index");
    const meta = { title: "Budget", year: 2024 };
    let spends = 0;
    let executes = 0;
    let allowOk = true;
    global.challengeBrowser = {
      allow: (kind) => {
        assert.strictEqual(kind, "flystream-api");
        spends++;
        return allowOk ? { ok: true } : { ok: false, reason: "FlyStream API lookups: hourly cap reached (60/60)" };
      },
      execute: async () => {
        executes++;
        return { status: 200, result: JSON.stringify({ status: 200, body: JSON.stringify({ streams: [{ url: "/hls/a.m3u8", quality: "720p" }] }) }) };
      },
    };
    console.warn = () => {};
    console.log = () => {};
    try {
      const a = await fly.getStreamResult("910001", "movie", 1, 1, { meta });
      assert.strictEqual(a.streams.length, 1);
      await fly.getStreamResult("910001", "movie", 1, 1, { meta });
      await Promise.all([fly.getStreamResult("910002", "movie", 1, 1, { meta }), fly.getStreamResult("910002", "movie", 1, 1, { meta })]);
      assert.strictEqual(spends, 2, "cache hit and in-flight duplicate do not spend");
      allowOk = false;
      const before = executes;
      const r = await fly.getStreamResult("910003", "movie", 1, 1, { meta });
      assert.strictEqual(r.error, "budget_exceeded");
      assert.strictEqual(executes, before, "refused lookup never reaches the browser");
    } finally {
      console.warn = warn;
      console.log = log;
      delete global.challengeBrowser;
    }
  }
  console.log("✓ provider: budget_exceeded without a browser call; cache hits and dedup free");

  // 5. Stremio playlist route: budget spent only for a valid request; refusal is a 429 playlist.
  {
    const { serveMediaPlaylist } = require("./src/shared/hls-stremio-proxy-safe-playlist");
    const INDEX = "https://flystream.net/source-hls/" + "ab".repeat(16) + "/index.m3u8?cv=Tok";
    let asked = 0;
    const refuse = () => { asked++; return { ok: false, reason: "Stremio playlist fetches: hourly cap reached (60/60)\nX" }; };
    const nofetch = async () => { throw new Error("must not fetch"); };
    assert.strictEqual((await serveMediaPlaylist({ u: "https://evil/x" }, {}, "https://h:7443", nofetch, refuse)).status, 400);
    assert.strictEqual(asked, 0, "invalid URL does not spend");
    const r = await serveMediaPlaylist({ u: INDEX }, {}, "https://h:7443", nofetch, refuse);
    assert.strictEqual(r.status, 429);
    assert.ok(r.body.startsWith("#EXTM3U\n# budget: ") && r.body.split("\n").length === 3, "single-line reason");
  }
  console.log("✓ Stremio playlist route: 429 at the cap, invalid URLs never spend");

  console.log("🎉 action budget offline tests passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
