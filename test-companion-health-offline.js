/**
 * Offline tests for #1093 companion observability, concurrent 7Movies downloads fallback,
 * and Movy concise failure logging (no network).
 *
 * Run: node test-companion-health-offline.js
 */
const assert = require("assert");
const path = require("path");

process.env.STREMIO_HLS_HTTPS_PORT = "7443";
process.env.PROVIDER_DEADLINE_MS = "300";

const stub = (rel, exp) => {
  const p = require.resolve(path.join(__dirname, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exp };
};

(async () => {
  // 1. /companion/health: LAN-only, no CORS, cookie names/expiry only (never values), budgets + recovery.
  stub("src/movy/index.js", { getStreams: async () => [], fetchSubtitles: async () => [] });
  stub("src/7movies/index.js", { getStreams: async () => [] });
  stub("src/flystream/index.js", { getStreamResult: async () => ({ streams: [] }) });
  stub("src/stremio/id-resolver.js", { resolveTmdbId: async () => "603" });

  const { route } = require("./src/stremio/router");

  global.challengeBrowser = {
    getHealthSnapshot: async () => ({
      ready: true,
      sessionAgeMin: 42,
      keptTabs: 1,
      cookies: [
        { name: "__ddg1_", expiresAt: "2027-11-08T09:20:28.833Z", expired: false },
        { name: "techaro.lol-anubis-auth-test", expiresAt: "2026-12-17T06:02:37.612Z", expired: true },
      ],
      budgets: { api: { hour: 2, day: 5 }, playlist: { hour: 0, day: 0 }, restarts: { hour: 0, day: 0 } },
      recovery: { episode: 0, attempts: 0 },
    }),
  };

  const wan = await route("/companion/health", {}, "http://172.16.0.5:7070", { clientAddress: "8.8.8.8" });
  assert.strictEqual(wan.status, 403, "/companion/health must refuse public IPs");

  const lan = await route("/companion/health", {}, "http://172.16.0.5:7070", { clientAddress: "172.16.0.9" });
  assert.strictEqual(lan.status, 200);
  assert(!("Access-Control-Allow-Origin" in lan.headers), "no CORS header on /companion/health");
  assert.strictEqual(lan.headers["Cache-Control"], "no-store");
  const body = JSON.parse(lan.body);
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.httpsEnabled, true);
  assert.strictEqual(body.browser.ready, true);
  assert.strictEqual(body.browser.keptTabs, 1);
  assert.strictEqual(body.browser.cookies.length, 2);
  assert.strictEqual(body.browser.cookies[1].expired, true);
  assert(!("value" in body.browser.cookies[0]), "cookie value must never be exposed");
  assert(body.niche && body.niche.strategy === "hybrid", "niche strategy exposed in /companion/health");
  assert(body.niche.budgets && body.niche.budgets.NetPlayz && body.niche.budgets.SweetFox, "niche budgets exposed");
  delete global.challengeBrowser;
  console.log("✓ /companion/health: LAN-only, cookie names/expiry only, budgets + recovery + niche");

  // 2. 7Movies fetch7MoviesDownloadsFallback resolves <=3 picks concurrently on Node (< 2x delay, not 3x).
  delete require.cache[require.resolve("./src/7movies/index")];
  const { fetch7MoviesDownloadsFallback } = require("./src/7movies/index");
  const origFetch = global.fetch;
  try {
    global.fetch = async (u) => {
      if (u.includes("/api/downloads?")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            rows: [
              { file: "Film.2160p.mkv", quality: "2160p", size: "10 GB", bytes: 10e9, languages: ["English"], token: "t1" },
              { file: "Film.1080p.mkv", quality: "1080p", size: "3 GB", bytes: 3e9, languages: ["English"], token: "t2" },
              { file: "Film.720p.mkv", quality: "720p", size: "1 GB", bytes: 1e9, languages: ["English"], token: "t3" },
            ],
          }),
        };
      }
      await new Promise((r) => setTimeout(r, 120));
      const tok = u.split("t=")[1];
      if (tok === "t2") return { ok: false, status: 429 };
      return { ok: true, status: 200, json: async () => ({ url: "https://cdn.example/" + tok + ".mkv" }) };
    };

    const t0 = Date.now();
    const fb = await fetch7MoviesDownloadsFallback("823464", "movie", null, null);
    const dt = Date.now() - t0;
    assert.strictEqual(fb.streams.length, 2, "resolved non-429 picks kept in order");
    assert.strictEqual(fb.uncertain, true, "429 marks uncertain");
    assert(dt < 280, `3 concurrent 120ms fetches should finish in <280ms (took ${dt}ms)`);
    console.log(`✓ 7Movies downloads fallback: 3 picks resolved concurrently in ${dt}ms (429 -> uncertain)`);

    // 3. Movy logs a concise warning on seed failure / 0-stream timeout instead of failing silently.
    delete require.cache[require.resolve("./src/movy/index")];
    const movy = require("./src/movy/index");
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      global.fetch = async () => ({ ok: false, status: 429, headers: { get: () => null }, text: async () => "" });
      const res = await movy.getStreams("999001", "movie");
      assert.deepStrictEqual(res, []);
      assert(warns.some((w) => w.includes("[Movy] seed failed")), "Movy logs warning on seed 429");
    } finally {
      console.warn = origWarn;
    }
    console.log("✓ Movy logs concise warning on seed failure instead of failing silently");
  } finally {
    global.fetch = origFetch;
  }

  console.log("\n🎉 Companion health & diagnostics offline tests passed\n");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
