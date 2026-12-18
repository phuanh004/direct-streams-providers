/**
 * Offline edge cases for the niche tier's upstream handling (no network): fetchWithDeadline
 * (headers + body), makeSingleFlight, shared quality classes, SweetFox/Punkflix (single-flight,
 * 429 cooldown + Retry-After, body stall, malformed JSON, URL/subtitle/id edge cases, cache TTLs)
 * and NetPlayz (single-flight, bounded metadata body, error vs miss TTL).
 *
 * Run: node test-niche-politeness-offline.js
 */
const assert = require("assert");

const { fetchWithDeadline, makeSingleFlight, qualityFromResolution } = require("./src/shared/provider-utils");
const sf = require("./src/stremio/sweetfox-client");
const np = require("./src/stremio/netplayz-client");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const res = (status, json, opts = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => (opts.headers || {})[k.toLowerCase()] || null },
  json: () =>
    opts.throwJson
      ? Promise.reject(new SyntaxError("Unexpected token < in JSON"))
      : opts.stallMs
      ? new Promise((r) => setTimeout(() => r(json), opts.stallMs))
      : Promise.resolve(json),
  text: () => (opts.stallMs ? new Promise((r) => setTimeout(() => r(JSON.stringify(json)), opts.stallMs)) : Promise.resolve(JSON.stringify(json))),
});
const PUNK = { title: "T", quality: { resolution: "3840x1600" }, stream: { hls: "https://media.punkflix.net/s/a/index.m3u8" }, subtitles: [] };

// Silences console.log / console.warn inside fn; returns { value, warns }.
async function quiet(fn) {
  const log = console.log;
  const warn = console.warn;
  const warns = [];
  console.log = () => {};
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    return { value: await fn(), warns };
  } finally {
    console.log = log;
    console.warn = warn;
  }
}

(async () => {
  // ---- fetchWithDeadline
  {
    let t = Date.now();
    await assert.rejects(fetchWithDeadline("u", {}, 80, () => new Promise(() => {}), "X"), /X 80ms/);
    assert.ok(Date.now() - t < 300, "header stall bounded");

    let r = await fetchWithDeadline("u", {}, 80, async () => res(200, { a: 1 }, { stallMs: 2000 }));
    t = Date.now();
    await assert.rejects(r.json(), /Fetch 80ms/);
    assert.ok(Date.now() - t < 300, "json body stall bounded");

    r = await fetchWithDeadline("u", {}, 80, async () => res(200, { a: 1 }, { stallMs: 2000 }));
    await assert.rejects(r.text(), /80ms/, "text body stall bounded");

    let signal;
    r = await fetchWithDeadline("u", {}, 60, async (_u, init) => ((signal = init.signal), res(200, { a: 1 })));
    assert.deepStrictEqual(await r.json(), { a: 1 });
    await sleep(100);
    assert.strictEqual(signal.aborted, false, "a finished body read clears the timer (no late abort)");

    r = await fetchWithDeadline("u", {}, 40, async (_u, init) => ((signal = init.signal), res(200, {})));
    await sleep(80);
    assert.strictEqual(signal.aborted, true, "an unread body is aborted at the deadline");

    await assert.rejects(fetchWithDeadline("u", {}, 500, async () => { throw new TypeError("fetch failed"); }), /fetch failed/);
    assert.strictEqual(await fetchWithDeadline("u", {}, 50, async () => null), null, "non-object response passes through");

    const AC = global.AbortController;
    global.AbortController = undefined;
    try {
      await assert.rejects(fetchWithDeadline("u", {}, 50, () => new Promise(() => {}), "Q"), /Q 50ms/, "QuickJS path still bounds headers");
    } finally {
      global.AbortController = AC;
    }
    console.log("✓ fetchWithDeadline: header/body stalls, timer cleared, unread body aborted, errors, no-AbortController");
  }

  // ---- makeSingleFlight
  {
    const flight = makeSingleFlight();
    let runs = 0;
    const job = async () => (runs++, await sleep(30), runs);
    const [a, b, c] = await Promise.all([flight("k", job), flight("k", job), flight("k", job)]);
    assert.strictEqual(runs, 1);
    assert.ok(a === b && b === c);
    await flight("k", job);
    assert.strictEqual(runs, 2, "entry dropped after settle");
    await Promise.all([flight("x", job), flight("y", job)]);
    assert.strictEqual(runs, 4, "different keys do not share");
    let fails = 0;
    const boom = async () => (fails++, await sleep(10), Promise.reject(new Error("boom")));
    const settled = await Promise.allSettled([flight("e", boom), flight("e", boom)]);
    assert.ok(settled.every((s) => s.status === "rejected") && fails === 1, "rejection shared once");
    await assert.rejects(flight("e", boom), /boom/);
    assert.strictEqual(fails, 2, "failed entry dropped, next call retries");
    console.log("✓ makeSingleFlight: shared, dropped after settle, per key, rejection shared once");
  }

  // ---- shared quality classes (used by FlyStream and SweetFox)
  {
    const table = [
      [3840, 2160, "4K"], [3840, 1600, "4K"], [2560, 1440, "1440p"], [2560, 1080, "1440p"],
      [1920, 1080, "1080p"], [1920, 800, "1080p"], [1280, 720, "720p"], [1280, 534, "720p"],
      [854, 480, "480p"], [854, 356, "480p"], [640, 360, "360p"], [640, 266, "360p"], [0, 0, null],
    ];
    for (const [w, h, q] of table) assert.strictEqual(qualityFromResolution(w, h), q, `${w}x${h}`);
    for (const [r, q] of [["640x266", "360p"], ["", "Auto"], ["4K", "Auto"], ["3840 x 1600", "4K"]]) {
      assert.strictEqual(sf.parseQualityFromResolution({ resolution: r }), q, r);
    }
    assert.strictEqual(sf.parseQualityFromResolution(null), "Auto");
    console.log("✓ quality classes: widescreen, 1440p, 360p floor, Auto fallback");
  }

  // ---- SweetFox / Punkflix
  {
    sf.resetSweetFoxState();
    let calls = 0;
    const slow = async () => (calls++, await sleep(50), res(200, PUNK));
    const { value: rows } = await quiet(() =>
      Promise.all([1, 2, 3].map(() => sf.getSweetFoxStreams("201", "movie", 1, 1, null, { fetchImpl: slow })))
    );
    assert.strictEqual(calls, 1, "3 concurrent identical lookups -> 1 request");
    assert.ok(rows.every((r) => r.length === 1));
    await quiet(() => sf.getSweetFoxStreams("201", "movie", 1, 1, null, { fetchImpl: slow }));
    assert.strictEqual(calls, 1, "then served from cache");
    await quiet(() =>
      Promise.all([1, 2].map(() => sf.getSweetFoxStreams("202", "movie", 1, 1, null, { fetchImpl: slow, bypassCache: true })))
    );
    assert.strictEqual(calls, 3, "bypassCache lookups do not share");
    console.log("✓ SweetFox: single-flight, cache hit, bypassCache isolated");

    // 429: one log line, Retry-After honoured, no requests for other titles, nothing cached.
    sf.resetSweetFoxState();
    calls = 0;
    const r429 = async () => (calls++, res(429, {}, { headers: { "retry-after": "1800" } }));
    let q = await quiet(async () => {
      await sf.getSweetFoxStreams("203", "movie", 1, 1, null, { fetchImpl: r429 });
      for (const id of ["204", "205", "206"]) await sf.getSweetFoxStreams(id, "tv", 1, 2, null, { fetchImpl: r429 });
    });
    assert.strictEqual(calls, 1, "cooldown: later titles make no request");
    assert.strictEqual(sf.isPunkflixRateLimited(), true);
    assert.strictEqual(q.warns.filter((w) => /HTTP 429/.test(w)).length, 1, "429 logged once");
    assert.ok(q.warns.some((w) => /no Punkflix lookups for 1800s/.test(w)), "Retry-After above the floor is used");
    sf.resetSweetFoxState();
    q = await quiet(() => sf.getSweetFoxStreams("203", "movie", 1, 1, null, { fetchImpl: async () => (calls++, res(200, PUNK)) }));
    assert.strictEqual(q.value.length, 1, "a rate-limited title was not cached as empty");
    console.log("✓ SweetFox 429: 1 request then cooldown, Retry-After 1800 s, logged once, not cached");

    // Body stall bounded by timeoutMs, then cached briefly (no immediate retry).
    sf.resetSweetFoxState();
    calls = 0;
    let t = Date.now();
    q = await quiet(() =>
      sf.getSweetFoxStreams("207", "movie", 1, 1, null, { timeoutMs: 100, fetchImpl: async () => (calls++, res(200, PUNK, { stallMs: 3000 })) })
    );
    assert.deepStrictEqual(q.value, []);
    assert.ok(Date.now() - t < 500, `body stall bounded, took ${Date.now() - t} ms`);
    assert.ok(q.warns.some((w) => /Punkflix lookup failed .*Punkflix 100ms/.test(w)));
    await quiet(() => sf.getSweetFoxStreams("207", "movie", 1, 1, null, { fetchImpl: async () => (calls++, res(200, PUNK)) }));
    assert.strictEqual(calls, 1, "error cached for ERR_TTL (30 s): no immediate re-request");
    console.log("✓ SweetFox: body stall cut at timeoutMs, short error cache");

    // Malformed JSON, 500, empty response.
    q = await quiet(() => sf.getSweetFoxStreams("208", "movie", 1, 1, null, { fetchImpl: async () => res(200, null, { throwJson: true }) }));
    assert.deepStrictEqual(q.value, []);
    assert.ok(q.warns.some((w) => /lookup failed .*JSON/.test(w)));
    q = await quiet(() => sf.getSweetFoxStreams("209", "movie", 1, 1, null, { fetchImpl: async () => res(500, {}) }));
    assert.ok(q.warns.some((w) => /Punkflix HTTP 500/.test(w)));
    q = await quiet(() => sf.getSweetFoxStreams("210", "movie", 1, 1, null, { fetchImpl: async () => null }));
    assert.ok(q.warns.some((w) => /empty response/.test(w)));
    console.log("✓ SweetFox: malformed JSON, HTTP 500, empty response -> [] with one warning each");

    // Payload edge cases (pure mapper).
    const base = { title: "M", quality: { resolution: "1920x800", hdr: "SDR" } };
    assert.strictEqual(sf.mapPunkflixStream({ ...base, stream: { hls: "", original: "https://m/x.mp4" } }, "movie").url, "https://m/x.mp4", "original fallback");
    assert.strictEqual(sf.mapPunkflixStream({ ...base, stream: { hls: "javascript:alert(1)" } }, "movie"), null, "non-http URL rejected");
    assert.strictEqual(sf.mapPunkflixStream({ ...base, stream: null }, "movie"), null);
    assert.strictEqual(sf.mapPunkflixStream("x", "movie"), null);
    const subs = sf.mapPunkflixStream(
      { ...base, stream: { hls: " https://m/a.m3u8 " }, subtitles: [{ url: "https://m/en.vtt", language: "eng" }, { url: "data:text/vtt,x" }, null, { title: "Fr", url: "http://m/fr.vtt" }] },
      "movie"
    );
    assert.strictEqual(subs.url, "https://m/a.m3u8", "URL trimmed");
    assert.deepStrictEqual(subs.subtitles.map((x) => x.name), ["eng", "Fr"], "non-http and null subtitles dropped");
    assert.strictEqual(subs.title, "M", "SDR adds no suffix");
    assert.strictEqual(sf.mapPunkflixStream({ quality: {}, stream: { hls: "https://m/a" } }, "tv", 0, 0).title, "TV S01E01");
    console.log("✓ SweetFox mapper: original fallback, scheme allowlist, trimmed URL, subtitle filter, titles");

    // Id / season / episode handling and URL encoding.
    const seen = [];
    const rec = async (u) => (seen.push(u), res(404, {}));
    await quiet(async () => {
      assert.deepStrictEqual(await sf.getSweetFoxStreams("", "movie"), []);
      assert.deepStrictEqual(await sf.getSweetFoxStreams("   ", "movie", 1, 1, null, { fetchImpl: rec }), []);
      await sf.getSweetFoxStreams("1396", "series", "abc", 0, null, { fetchImpl: rec, bypassCache: true });
      await sf.getSweetFoxStreams("1/../2", "movie", 1, 1, null, { fetchImpl: rec, bypassCache: true });
    });
    assert.deepStrictEqual(seen, ["https://punkflix.net/tv/1396/1/1.json", "https://punkflix.net/movie/1%2F..%2F2.json"]);
    console.log("✓ SweetFox ids: blank ids make no request, bad season/episode -> 1, id path-encoded");
  }

  // ---- NetPlayz
  {
    // Metadata body stall bounded by timeoutMs; HTTP error cached 30 s, 404 cached 5 min and quiet.
    let t = Date.now();
    let q = await quiet(() => np.fetchNicheMetadata("301", "movie", { timeoutMs: 100, fetchImpl: async () => res(200, { title: "X" }, { stallMs: 3000 }), bypassCache: true }));
    assert.ok(Date.now() - t < 500, "metadata body stall bounded");
    assert.ok(q.warns.some((w) => /metadata failed .*NetPlayz 100ms/.test(w)));

    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      let metaCalls = 0;
      const m500 = async () => (metaCalls++, res(502, {}));
      q = await quiet(async () => {
        await np.fetchNicheMetadata("302", "movie", { fetchImpl: m500 });
        await np.fetchNicheMetadata("302", "movie", { fetchImpl: m500 });
        clock += 31 * 1000;
        await np.fetchNicheMetadata("302", "movie", { fetchImpl: m500 });
      });
      assert.strictEqual(metaCalls, 2, "HTTP error cached 30 s, then retried");
      assert.ok(q.warns.some((w) => /metadata HTTP 502/.test(w)));
      metaCalls = 0;
      const m404 = async () => (metaCalls++, res(404, {}));
      q = await quiet(async () => {
        await np.fetchNicheMetadata("303", "movie", { fetchImpl: m404 });
        clock += 31 * 1000;
        await np.fetchNicheMetadata("303", "movie", { fetchImpl: m404 });
      });
      assert.strictEqual(metaCalls, 1, "404 is a miss cached for 5 min");
      assert.strictEqual(q.warns.length, 0, "404 stays quiet");
    } finally {
      Date.now = realNow;
    }
    console.log("✓ NetPlayz metadata: body stall bounded, HTTP error 30 s TTL, 404 quiet 5 min TTL");

    // Single-flight: two concurrent identical lookups walk the upstream once.
    let walk = 0;
    const stub = async (u) => {
      walk++;
      await sleep(20);
      if (u.includes("subject/search")) return res(200, { data: { items: [] } });
      return res(404, {});
    };
    await quiet(() =>
      Promise.all([1, 2].map(() => np.getNetPlayzStreams("304", "movie", 1, 1, { title: "Solo", originalLanguage: "en", year: 2020 }, { fetchImpl: stub })))
    );
    const shared = walk;
    walk = 0;
    await quiet(() => np.getNetPlayzStreams("305", "movie", 1, 1, { title: "Solo", originalLanguage: "en", year: 2020 }, { fetchImpl: stub }));
    assert.ok(shared > 0 && shared === walk, `2 concurrent lookups cost one walk (${shared} vs ${walk} requests)`);
    console.log(`✓ NetPlayz: 2 concurrent identical lookups -> ${shared} upstream request(s), same as one lookup`);
  }

  console.log("\n🎉 Niche politeness offline tests passed\n");
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
