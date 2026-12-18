/**
 * Offline edge cases for FlyStream playlist expansion (no network): one fetch per source across the
 * soft deadline and late fill, 429 cooldown and Retry-After (seconds / HTTP-date / junk / short),
 * 429 mid-batch, concurrency cap, hard-cap abort, network errors, non-m3u8 rows,
 * hardTimeoutMs < timeoutMs, missing AbortController, and getStreams() end to end.
 *
 * Run: node test-flystream-expansion-politeness-offline.js
 */
const assert = require("assert");
const path = require("path");

const H = (c) => c.repeat(32);
const INDEX = (c) => `https://flystream.net/source-hls/${H(c)}/index.m3u8?cv=Tok_${c}`;
const media = (n) =>
  "#EXTM3U\n" + Array.from({ length: n }, (_, i) => `#EXTINF:6.006,\nhttps://cdn.example.org/s${i}.ts`).join("\n") + "\n#EXT-X-ENDLIST\n";
const TIMELINE = media(50);
const MASTER =
  '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x800,CODECS="avc1.640028,mp4a.40.2"\nhttps://flystream.net/v1.m3u8\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x534,CODECS="avc1.64001f,mp4a.40.2"\nhttps://flystream.net/v2.m3u8\n';
const QUALS = ["2160p", "1080p", "720p", "480p"];
const stream = (c, q, url) => ({
  name: `FlyStream ${c} - ${q}`,
  title: `FlyStream T · ${q}\n${q} · H264`,
  url: url || INDEX(c),
  quality: q,
  headers: {},
});

// Fetch stub: per-URL { status, text, ms, never, throws, retryAfter }; records calls + peak in-flight.
function stubFetch(table) {
  const stats = { calls: 0, urls: [], inflight: 0, peak: 0, aborted: 0 };
  global.fetch = (url, init) =>
    new Promise((resolve, reject) => {
      const spec = table(url) || { status: 404 };
      stats.calls++;
      stats.urls.push(url);
      stats.inflight++;
      stats.peak = Math.max(stats.peak, stats.inflight);
      let settled = false;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        stats.inflight--;
        fn();
      };
      if (init && init.signal) {
        init.signal.addEventListener("abort", () => finish(() => (stats.aborted++, reject(new Error("aborted")))));
      }
      if (spec.throws) return setTimeout(() => finish(() => reject(new TypeError("fetch failed"))), spec.ms || 1);
      if (spec.never) return;
      setTimeout(
        () =>
          finish(() =>
            resolve({
              ok: spec.status >= 200 && spec.status < 300,
              status: spec.status || 200,
              headers: { get: (k) => (k.toLowerCase() === "retry-after" ? spec.retryAfter || null : null) },
              text: async () => spec.text,
            })
          ),
        spec.ms || 1
      );
    });
  return stats;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const origFetch = global.fetch;
const mod = require("./src/flystream/flystream-hls-variant-expansion");
const { expandHlsVariants, isRateLimited, resetRateLimit, MAX_CONCURRENT_FETCHES } = mod;

(async () => {
  try {
    // 1. Soft deadline + late fill reuse the SAME downloads: n sources -> exactly n fetches.
    resetRateLimit();
    let st = stubFetch(() => ({ status: 200, text: TIMELINE, ms: 120 }));
    const four = QUALS.map((q, i) => stream("abcd"[i], q));
    let info = { hardTimeoutMs: 2000 };
    let rows = await expandHlsVariants(four, 30, info);
    assert.strictEqual(rows.length, 4, "soft deadline: original rows");
    assert.strictEqual(info.hadTimeout, true);
    assert.ok(info.late, "late promise exposed");
    const late = await info.late;
    assert.ok(late.some((r) => r.quality === "Auto"), "late fill synthesizes Auto");
    assert.strictEqual(st.calls, 4, `one fetch per source across first + late pass, got ${st.calls}`);
    console.log("✓ soft deadline + late fill: 4 sources -> 4 fetches, Auto synthesized late");

    // 2. Everything in before the deadline: no late promise, no timeout flag.
    st = stubFetch(() => ({ status: 200, text: TIMELINE, ms: 5 }));
    info = { hardTimeoutMs: 2000 };
    rows = await expandHlsVariants(four, 500, info);
    assert.strictEqual(info.hadTimeout, false);
    assert.strictEqual(info.late, null);
    assert.ok(rows.some((r) => r.quality === "Auto"));
    assert.strictEqual(st.calls, 4);
    console.log("✓ fast bodies: Auto on first answer, no late pass");

    // 3. 429 -> cooldown: later calls make 0 upstream requests and return rows untouched.
    resetRateLimit();
    st = stubFetch(() => ({ status: 429 }));
    rows = await expandHlsVariants([stream("a", "1080p")], 200, {});
    assert.strictEqual(isRateLimited(), true, "429 starts cooldown");
    st = stubFetch(() => ({ status: 200, text: MASTER }));
    info = {};
    rows = await expandHlsVariants(four, 200, info);
    assert.strictEqual(st.calls, 0, "no fetch during cooldown");
    assert.strictEqual(info.rateLimited, true);
    assert.deepStrictEqual(rows.map((r) => r.url), four.map((r) => r.url));
    assert.notStrictEqual(rows, four, "returns a copy, caller's array not aliased");
    console.log("✓ 429 cooldown: 0 upstream requests, original rows returned");

    // 4. 429 mid-batch: queued downloads after the 429 are not sent; flag + one log line.
    resetRateLimit();
    const twelve = Array.from({ length: 12 }, (_, i) => stream("abcdefghijkl"[i], QUALS[i % 4]));
    st = stubFetch((u) => (u === twelve[0].url ? { status: 429, ms: 1 } : { status: 200, text: TIMELINE, ms: 40 }));
    const smallCap = twelve.concat(twelve.map((x, i) => stream("mnopqrstuvwx"[i], x.quality)));
    const info4 = {};
    const warn4 = console.warn;
    const warned = [];
    console.warn = (...a) => warned.push(a.join(" "));
    try {
      await expandHlsVariants(smallCap, 500, info4);
    } finally {
      console.warn = warn4;
    }
    assert.strictEqual(info4.rateLimited, true, "the batch that receives the 429 reports rateLimited");
    assert.strictEqual(warned.filter((w) => /got 429/.test(w)).length, 1, "first 429 logged exactly once");
    assert.ok(!warned.some((w) => /cv=|source-hls/.test(w)), "log line carries no playlist URL or token");
    assert.ok(st.calls <= MAX_CONCURRENT_FETCHES, `queue stops after 429: ${st.calls} <= ${MAX_CONCURRENT_FETCHES}`);
    console.log(`✓ 429 mid-batch: only the first wave went out (${st.calls}/24), rateLimited flagged, logged once`);

    // 5. Retry-After: seconds above the floor extend the cooldown; HTTP-date parsed; junk -> floor.
    const until = async (retryAfter) => {
      resetRateLimit();
      stubFetch(() => ({ status: 429, retryAfter }));
      const t0 = Date.now();
      await expandHlsVariants([stream("a", "1080p")], 200, {});
      const realNow = Date.now;
      let lo = 0;
      let hi = 48 * 3600 * 1000;
      while (hi - lo > 1000) {
        const mid = (lo + hi) / 2;
        Date.now = () => t0 + mid;
        if (isRateLimited()) lo = mid;
        else hi = mid;
      }
      Date.now = realNow;
      return lo;
    };
    const floor = await until(null);
    assert.ok(floor > 9.5 * 60e3 && floor < 10.5 * 60e3, `default cooldown ~10 min, got ${floor}`);
    const secs = await until("3600");
    assert.ok(secs > 59 * 60e3 && secs < 61 * 60e3, `Retry-After 3600 s honoured, got ${secs}`);
    const date = await until(new Date(Date.now() + 2 * 3600e3).toUTCString());
    assert.ok(date > 1.9 * 3600e3 && date < 2.1 * 3600e3, `Retry-After HTTP-date honoured, got ${date}`);
    const junk = await until("soon-ish");
    assert.ok(junk > 9.5 * 60e3 && junk < 10.5 * 60e3, "unparseable Retry-After -> 10 min floor");
    const short = await until("5");
    assert.ok(short > 9.5 * 60e3, "short Retry-After never undercuts the floor");
    console.log("✓ Retry-After: seconds, HTTP-date, junk and short values handled");

    // 6. Concurrency cap: 30 sources never exceed MAX_CONCURRENT_FETCHES in flight.
    resetRateLimit();
    const many = Array.from({ length: 30 }, (_, i) => stream("c" + i, QUALS[i % 4], INDEX(String.fromCharCode(65 + i))));
    st = stubFetch(() => ({ status: 200, text: TIMELINE, ms: 30 }));
    await expandHlsVariants(many, 2000, {});
    assert.strictEqual(st.calls, 30);
    assert.ok(st.peak <= MAX_CONCURRENT_FETCHES, `peak ${st.peak} <= ${MAX_CONCURRENT_FETCHES}`);
    console.log(`✓ concurrency cap: peak ${st.peak} in flight for 30 sources`);

    // 7. Hard cap: a body that never arrives is aborted at hardTimeoutMs; late settles, no hang.
    st = stubFetch((u) => (u === four[0].url ? { never: true } : { status: 200, text: TIMELINE, ms: 5 }));
    info = { hardTimeoutMs: 150 };
    rows = await expandHlsVariants(four, 40, info);
    assert.strictEqual(info.hadTimeout, true);
    const t7 = Date.now();
    const lateRows = await info.late;
    assert.ok(Date.now() - t7 < 400, "late settles near the hard cap");
    assert.strictEqual(st.aborted, 1, "stuck download aborted");
    assert.ok(lateRows.some((r) => r.quality === "Auto"), "the 3 aligned sources still make Auto");
    console.log("✓ hard cap: stuck download aborted, late fill settles with the rest");

    // 8. Network errors and non-2xx: original rows, no unhandled rejection, no cooldown.
    st = stubFetch((u) => (u === four[0].url ? { throws: true } : { status: 503 }));
    rows = await expandHlsVariants(four, 200, {});
    assert.strictEqual(rows.length, 4);
    assert.strictEqual(isRateLimited(), false, "503 / network error do not start the 429 cooldown");
    console.log("✓ network error / 503: rows unchanged, no cooldown");

    // 9. Non-m3u8 rows never fetch; empty input is a no-op.
    st = stubFetch(() => ({ status: 200, text: MASTER }));
    rows = await expandHlsVariants([stream("a", "1080p", "https://cdn.example.org/movie.mp4")], 200, {});
    assert.strictEqual(st.calls, 0);
    assert.deepStrictEqual(await expandHlsVariants([], 200, {}), []);
    console.log("✓ mp4 rows and empty input: 0 fetches");

    // 10. hardTimeoutMs below the soft deadline is clamped: no dangling late promise.
    st = stubFetch(() => ({ status: 200, text: TIMELINE, ms: 200 }));
    info = { hardTimeoutMs: 10 };
    await expandHlsVariants(four, 50, info);
    assert.strictEqual(info.late, null, "no late pass when hard <= soft");
    console.log("✓ hardTimeoutMs < timeoutMs clamped, no late pass");

    // 11. No AbortController (QuickJS-like): still bounded, still one fetch per source.
    const AC = global.AbortController;
    global.AbortController = undefined;
    try {
      st = stubFetch(() => ({ status: 200, text: TIMELINE, ms: 5 }));
      rows = await expandHlsVariants(four, 300, { hardTimeoutMs: 600 });
      assert.ok(rows.some((r) => r.quality === "Auto"));
      assert.strictEqual(st.calls, 4);
    } finally {
      global.AbortController = AC;
    }
    console.log("✓ without AbortController: works, 4 fetches");

    // 12. getStreams() end to end: slow single-quality bodies -> n fetches total, late Auto cached.
    resetRateLimit();
    const apiPath = path.resolve("src/flystream/flystream-api-streams.js");
    require.cache[apiPath] = {
      id: apiPath,
      filename: apiPath,
      loaded: true,
      exports: { fetchApiStreams: async () => ({ ok: true, streams: four.map((s) => Object.assign({}, s)) }) },
    };
    st = stubFetch((u) => (/source-hls/.test(u) ? { status: 200, text: TIMELINE, ms: 5000 } : { status: 404 }));
    const log = console.log;
    const warn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    let first;
    let second;
    try {
      const fs = require("./src/flystream/index.js");
      first = await fs.getStreams(823464, "movie", 1, 1, { splitVariants: true, meta: { title: "T", year: 2024 } });
      await sleep(5200);
      second = await fs.getStreams(823464, "movie", 1, 1, { splitVariants: true, meta: { title: "T", year: 2024 } });
    } finally {
      console.log = log;
      console.warn = warn;
    }
    const hls = st.urls.filter((u) => /source-hls/.test(u)).length;
    assert.strictEqual(hls, 4, `getStreams: 4 playlist fetches total (first answer + late fill), got ${hls}`);
    assert.ok(!first.some((r) => r.quality === "Auto"), "first answer before bodies land");
    assert.ok(second.some((r) => r.quality === "Auto"), "second answer from late-filled cache");
    console.log("✓ getStreams: 4 upstream playlist fetches, Auto served from cache on the next request");

    console.log("\n🎉 FlyStream expansion politeness offline tests passed\n");
    process.exit(0);
  } finally {
    global.fetch = origFetch;
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
