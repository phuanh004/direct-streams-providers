/**
 * Offline NuvioTV QuickJS sandbox regression suite.
 *
 * Executes the BUILT bundles (providers/7movies.js, providers/movy.js, providers/flystream.js)
 * inside a stripped Node vm context matching NuvioTV's PluginRuntime.kt:
 *   - NO setTimeout / clearTimeout
 *   - NO AbortController
 *   - NO Buffer / TextDecoder
 *   - NO Promise.allSettled
 *   - Synchronous-style fetch()
 *
 * Run: node test-quickjs-sandbox-offline.js
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { keystream } = require("./src/movy/mvm1-byte-codecs");

function encryptMvm1(obj, seed, mediaId) {
  const plain = Buffer.concat([Buffer.from("mvm1"), Buffer.from(JSON.stringify(obj))]);
  const ks = keystream(seed, Number(mediaId), plain.length);
  return '"' + Buffer.from(plain.map((b, i) => b ^ ks[i])).toString("base64url") + '"';
}

function loadInQuickJsSandbox(relPath, fetchImpl) {
  const code = fs.readFileSync(path.join(__dirname, relPath), "utf8");
  const mod = { exports: {} };
  const logs = [];
  const sandbox = {
    module: mod,
    exports: mod.exports,
    fetch: fetchImpl,
    console: {
      log: (...a) => logs.push(["log", a.join(" ")]),
      warn: (...a) => logs.push(["warn", a.join(" ")]),
      error: (...a) => logs.push(["error", a.join(" ")]),
    },
    // Explicitly absent in NuvioTV QuickJS PluginRuntime.kt
    setTimeout: undefined,
    clearTimeout: undefined,
    AbortController: undefined,
    Buffer: undefined,
    TextDecoder: undefined,
  };
  const ctx = vm.createContext(sandbox);
  // Also strip Promise.allSettled inside the sandbox to verify fallback works on older Hermes/QuickJS
  vm.runInContext("Promise.allSettled = undefined;", ctx);
  vm.runInContext(code, ctx, { filename: relPath });
  return { exports: mod.exports, logs };
}

const okJson = (obj, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => obj,
  text: async () => (typeof obj === "string" ? obj : JSON.stringify(obj)),
});

async function run() {
  console.log("\n🧪 QuickJS / NuvioTV sandbox offline tests (built providers/*.js)\n");

  // --- 1. 7Movies in QuickJS: 429 retry without setTimeout must NOT throw ReferenceError
  let attempts429 = 0;
  const p7Retry = loadInQuickJsSandbox("providers/7movies.js", async (url) => {
    if (url.includes("enc-dec.app")) return okJson({ result: "HASH_RETRY" });
    attempts429++;
    if (attempts429 < 3) return okJson({}, 429);
    return okJson({
      stream: {
        qualities: { "1080": { url: "https://cdn.example/1080.mp4", type: "mp4" } },
        captions: [],
      },
    });
  });
  const retryStreams = await p7Retry.exports.getStreams("1001", "movie");
  assert.strictEqual(attempts429, 3, "429 must retry 2x even without setTimeout");
  assert.strictEqual(retryStreams.length, 1, "7Movies must recover after 429 in QuickJS");
  assert.strictEqual(
    p7Retry.logs.filter((l) => l[0] === "error" && l[1].includes("setTimeout")).length,
    0,
    "must never log setTimeout ReferenceError"
  );
  console.log("✓ 7Movies QuickJS: 429 retry works without setTimeout");

  // --- 2. 7Movies in QuickJS: mediaType='series' hits /tv/, VidLink null -> 7movies.ac/api/downloads fallback
  const seen7 = [];
  const p7Fb = loadInQuickJsSandbox("providers/7movies.js", async (url) => {
    seen7.push(url);
    if (url.includes("enc-dec.app")) return okJson({ result: "HASH_FB" });
    if (url.includes("vidlink.pro/api/b/movie/HASH_FB")) return okJson(null, 200); // Raya gap
    if (url.includes("vidlink.pro/api/b/tv/HASH_FB/1/2")) return okJson({}, 404);
    if (url.includes("7movies.ac/api/downloads?type=movie&id=527774")) {
      return okJson({
        rows: [
          { file: "Raya.2160p.Remux.mkv", quality: "2160p", size: "23.6 GB", bytes: 25e9, languages: ["English"], token: "t4k_big" },
          { file: "Raya.2160p.WebDL.mkv", quality: "2160p", size: "13.1 GB", bytes: 14e9, languages: ["Hindi", "English"], token: "t4k_ok" },
          { file: "Raya.1080p.HindiOnly.mkv", quality: "1080p", size: "1.2 GB", bytes: 1.2e9, languages: ["Hindi"], token: "t1080_hi" },
          { file: "Raya.1080p.BluRay.mkv", quality: "1080p", size: "1.76 GB", bytes: 1.88e9, languages: ["Hindi", "English"], token: "t1080_en" },
          { file: "Raya.720p.mp4", quality: "720p", size: "900 MB", bytes: 9e8, languages: ["English"], token: "t720" },
          { file: "Raya.480p.mp4", quality: "480p", size: "400 MB", bytes: 4e8, languages: ["English"], token: "t480" },
        ],
      });
    }
    if (url.includes("7movies.ac/api/downloads?type=tv&id=1396&season=1&episode=2")) {
      return okJson({
        rows: [
          { file: "Breaking.Bad.S01E02.1080p.mkv", quality: "1080p", size: "2.1 GB", bytes: 2.2e9, languages: ["English"], token: "tv_1080" },
        ],
      });
    }
    if (url.includes("7movies.ac/api/downloads/file?t=")) {
      const tok = url.split("t=")[1];
      return okJson({ url: "https://video-downloads.googleusercontent.com/" + tok });
    }
    throw new Error("unexpected 7movies url: " + url);
  });

  const raya = await p7Fb.exports.getStreams("527774", "movie");
  assert.strictEqual(raya.length, 3, "fallback caps at 3 distinct qualities");
  assert.deepStrictEqual(
    Array.from(raya, (s) => `${s.quality}:${s.url.split("/").pop()}`),
    ["4K:t4k_ok", "1080p:t1080_en", "720p:t720"],
    "prefers English-compatible and stream-friendly file sizes per tier"
  );
  assert.strictEqual(raya[0].behaviorHints.proxyHeaders.request["User-Agent"], "okhttp/4.12.0");

  const tvSeries = await p7Fb.exports.getStreams("1396", "series", 1, 2);
  assert.strictEqual(tvSeries.length, 1, "mediaType='series' resolves TV fallback");
  assert(tvSeries[0].title.startsWith("S01E02 - 1080p MKV"), tvSeries[0].title);
  assert(seen7.some((u) => u.includes("/tv/HASH_FB/1/2")), "series must query VidLink /tv/");
  console.log("✓ 7Movies QuickJS: mediaType='series' + VidLink gap -> 7movies.ac/api/downloads fallback (movie & TV)");

  // --- 3. 7Movies fallback 429 rate-limit stops cleanly and does not throw
  let fileCalls429 = 0;
  const p7Rl = loadInQuickJsSandbox("providers/7movies.js", async (url) => {
    if (url.includes("enc-dec.app")) return okJson({ result: "H_RL" });
    if (url.includes("vidlink.pro")) return okJson(null, 200);
    if (url.includes("/api/downloads?")) {
      return okJson({
        rows: [
          { file: "A.2160p.mkv", quality: "2160p", size: "10 GB", bytes: 1e10, languages: ["English"], token: "tok1" },
          { file: "A.1080p.mkv", quality: "1080p", size: "2 GB", bytes: 2e9, languages: ["English"], token: "tok2" },
        ],
      });
    }
    if (url.includes("/api/downloads/file")) {
      fileCalls429++;
      if (fileCalls429 === 1) return okJson({ url: "https://cdn.example/ok.mkv" });
      return okJson({ error: "rate limited" }, 429);
    }
    return okJson({}, 404);
  });
  const partial = await p7Rl.exports.getStreams("777001", "movie");
  assert.strictEqual(partial.length, 1, "returns already-resolved stream when later token hits 429");
  console.log("✓ 7Movies QuickJS: fallback stops on 429 and keeps resolved streams");

  // --- 4. Movy in QuickJS: Reno fallback hit without setTimeout must NOT throw or hang,
  //        mediaType='series' hits tv, metadata cached across episodes, subs skipped when payloadSubs present.
  const movyCalls = [];
  const pMovy = loadInQuickJsSandbox("providers/movy.js", async (url) => {
    movyCalls.push(url);
    if (url.includes("/seed?")) return okJson({ seed: "qjs-seed", ttlMs: 30000 });
    if (url.includes("db.wecollege.net/3/movie/1644912")) {
      return okJson({ title: "Fallback Movie", release_date: "2026-01-01", external_ids: { imdb_id: "tt1111111" } });
    }
    if (url.includes("db.wecollege.net/3/tv/1396")) {
      return okJson({ name: "Breaking Bad", first_air_date: "2008-01-20", number_of_seasons: 5, external_ids: { imdb_id: "tt0903747" } });
    }
    if (url.includes("/reno/sources?")) {
      const payload = encryptMvm1(
        {
          sources: [{ url: "https://cdn.example/reno/1080.m3u8", quality: "1080p" }],
          subtitles: [{ url: "https://sub.example/en.vtt", language: "en", display: "English" }],
        },
        "qjs-seed",
        "1644912"
      );
      return okJson(payload);
    }
    if (url.includes("/miami/sources?") && url.includes("mediaType=tv")) {
      const payload = encryptMvm1(
        {
          sources: [{ url: "https://cdn.example/miami/tv.m3u8", quality: "1080p" }],
          subtitles: [{ url: "https://sub.example/tv-en.vtt", language: "en", display: "English" }],
        },
        "qjs-seed",
        "1396"
      );
      return okJson(payload);
    }
    if (url.includes("/sources?")) return okJson("err", 500);
    if (url.includes("subtitles.vidy.st")) return okJson([]);
    throw new Error("unexpected movy url: " + url);
  });

  const renoOut = await pMovy.exports.getStreams("1644912", "movie");
  assert.strictEqual(renoOut.length, 1, "Reno fallback must resolve cleanly without setTimeout");
  assert.strictEqual(renoOut[0].name, "Movy Reno - 1080p");
  assert.strictEqual(
    movyCalls.filter((u) => u.includes("subtitles.vidy.st")).length,
    0,
    "sync-fetch QuickJS runtime must skip subtitles.vidy.st when payloadSubs is populated"
  );
  assert.strictEqual(
    pMovy.logs.filter((l) => l[0] === "error").length,
    0,
    "Movy QuickJS must log zero errors"
  );

  const movySeries1 = await pMovy.exports.getStreams("1396", "series", 1, 1);
  const movySeries2 = await pMovy.exports.getStreams("1396", "series", 1, 2);
  assert.strictEqual(movySeries1.length, 1, "Movy mediaType='series' resolves S01E01");
  assert.strictEqual(movySeries2.length, 1, "Movy mediaType='series' resolves S01E02");
  assert(movySeries1[0].title.startsWith("S01E01"), movySeries1[0].title);
  assert(movySeries2[0].title.startsWith("S01E02"), movySeries2[0].title);
  assert.strictEqual(
    movyCalls.filter((u) => u.includes("db.wecollege.net/3/tv/1396")).length,
    1,
    "Movy detailCache must reuse metadata across episodes of the same show"
  );
  console.log("✓ Movy QuickJS: Reno fallback (no setTimeout/allSettled), series normalization, detail cache, deferred subs");

  // --- 5. FlyStream in QuickJS: mediaType='series' hits type=tv cleanly
  const flyUrls = [];
  const pFly = loadInQuickJsSandbox("providers/flystream.js", async (url) => {
    flyUrls.push(url);
    if (url.includes("db.wecollege.net/3/tv/1396")) {
      return okJson({ name: "Breaking Bad", first_air_date: "2008-01-20", external_ids: { imdb_id: "tt0903747" } });
    }
    if (url.includes("flystream.net/api/streams?")) {
      return okJson({ streams: [{ url: "https://cdn.example/fly.m3u8", quality: "1080p" }] });
    }
    throw new Error("unexpected fly url: " + url);
  });
  const flyOut = await pFly.exports.getStreams("1396", "series", 1, 1);
  assert.strictEqual(flyOut.length, 1);
  assert(flyUrls.some((u) => u.includes("type=tv") && u.includes("season=1") && u.includes("episode=1")));
  console.log("✓ FlyStream QuickJS: mediaType='series' works without setTimeout/AbortController");

  console.log("\n🎉 QuickJS / NuvioTV sandbox tests passed\n");
}

run().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
