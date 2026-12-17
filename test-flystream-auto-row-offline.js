/**
 * Offline tests for FlyStream synthesized Auto row (Issue #11, no network).
 * Covers #EXTINF timeline hashing, grouping (aligned vs misaligned, single source, duplicate
 * qualities, >6 cap, separate audio, multi-variant master untouched), auto master rendering &
 * allowlist, and router/companion/Stremio HTTPS + LAN-only behavior.
 *
 * Run: node test-flystream-auto-row-offline.js
 */
const assert = require("assert");
const path = require("path");
const url = require("url");

process.env.STREMIO_HLS_HTTPS_PORT = "7443";
process.env.PROVIDER_DEADLINE_MS = "300";

const mkHash = (ch) => ch.repeat(32);
const INDEX = (ch, q = "cv=Tok_1") => `https://flystream.net/source-hls/${mkHash(ch)}/index.m3u8?${q}`;
const ASSET = (ch, tok) => `https://flystream.net/source-hls/${mkHash(ch)}/asset/${tok.repeat(12)}.ts`;
const BASE_HTTP = "http://172.16.0.5:7070";
const BASE_HTTPS = "https://172.16.0.5:7443";

const {
  AUTO_PATH,
  VARIANT_BASE_TOKEN,
  buildAutoUrl,
  resolveVariantUrl,
  renderAutoPlaylist,
} = require("./src/shared/hls-variant-playlist");
const { MEDIA_PATH, stremioRowUrl } = require("./src/shared/hls-stremio-proxy-safe-playlist");
const { expandHlsVariants, hashMediaTimeline } = require("./src/flystream/flystream-hls-variant-expansion");

function stremioRewrite(line) {
  const p = url.parse(line);
  return p.pathname + p.search;
}

function makeMediaPlaylist(durations, opts = {}) {
  const sep = opts.crlf ? "\r\n" : "\n";
  const lines = ["#EXTM3U", "#EXT-X-VERSION:6"];
  if (opts.separateAudio) {
    lines.push('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="https://flystream.net/a.m3u8"');
  }
  lines.push('#EXT-X-MAP:URI="https://flystream.net/source-hls/' + mkHash("a") + '/asset/init00000000.ts"');
  durations.forEach((d, i) => {
    lines.push(`#EXTINF:${d},`);
    lines.push(`https://cdn.example.org/seg-${i}.ts`);
  });
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join(sep);
}

function makeStream(bucket, qualityLabel, qualityNorm, streamUrl, opts = {}) {
  const headers = opts.headers || { "User-Agent": "UA", Referer: "https://flystream.net/", Cookie: "c=1" };
  const size = opts.size || "";
  const details = [qualityLabel, opts.codec || "H264", size].filter(Boolean).join(" · ");
  const s = {
    name: `FlyStream ${bucket} - ${qualityLabel}`,
    title: `FlyStream Godzilla x Kong · ${qualityLabel}\n${details}`,
    url: streamUrl,
    quality: qualityNorm,
    headers,
    behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } },
    subtitles: [],
  };
  if (size) s.size = size;
  return s;
}

// 1. hashMediaTimeline: formatting-insensitive for identical durations, sensitive to drift/count/master/audio.
{
  const m1 = makeMediaPlaylist(["6.006", "6.006", "5.964"]);
  const m2 = makeMediaPlaylist(["6.006000", "6.006", "5.9640"], { crlf: true });
  const mDiffDur = makeMediaPlaylist(["6.006", "6.006", "4.000"]);
  const mDiffCount = makeMediaPlaylist(["6.006", "6.006"]);
  const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n" + ASSET("a", "V") + "\n";
  const sepAudio = makeMediaPlaylist(["6.006", "6.006"], { separateAudio: true });

  const h1 = hashMediaTimeline(m1);
  const h2 = hashMediaTimeline(m2);
  assert.ok(h1 && h1.startsWith("3:"), "count prefix present");
  assert.strictEqual(h1, h2, "trailing zeros and CRLF hash identically");
  assert.notStrictEqual(h1, hashMediaTimeline(mDiffDur), "different segment duration -> different hash");
  assert.notStrictEqual(h1, hashMediaTimeline(mDiffCount), "different segment count -> different hash");
  assert.strictEqual(hashMediaTimeline(master), null, "master playlist returns null");
  assert.strictEqual(hashMediaTimeline(sepAudio), null, "separate-audio playlist returns null");
  assert.strictEqual(hashMediaTimeline("#EXTM3U\n#EXT-X-ENDLIST\n"), null, "no #EXTINF -> null");
  console.log("✓ hashMediaTimeline: aligned, misaligned, master, separate-audio, empty");
}

// 2. renderAutoPlaylist: valid rendering, Stremio rewrite callback, and strict allowlist / validation.
{
  const u4k = INDEX("1", "cv=4k");
  const u1080 = INDEX("2", "cv=1080");
  const u720 = INDEX("3", "cv=720");

  const ok = renderAutoPlaylist({
    v: [u4k, u1080],
    b: ["16000000", "5000000"],
    r: ["3840x2160", "1920x1080"],
  });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(
    ok.body,
    [
      "#EXTM3U",
      "#EXT-X-VERSION:4",
      "#EXT-X-STREAM-INF:BANDWIDTH=16000000,RESOLUTION=3840x2160",
      u4k,
      "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080",
      u1080,
      "",
    ].join("\n")
  );

  // Without optional b/r -> defaults BANDWIDTH=1, no RESOLUTION
  const minimal = renderAutoPlaylist({ v: [u4k, u1080] });
  assert.strictEqual(minimal.status, 200);
  assert.ok(minimal.body.includes("#EXT-X-STREAM-INF:BANDWIDTH=1\n" + u4k));

  // With Stremio rewrite callback
  const rewritten = renderAutoPlaylist(
    { v: [u4k, u1080], b: ["16000000", "5000000"], r: ["3840x2160", "1920x1080"] },
    (u) => BASE_HTTPS + MEDIA_PATH + "?u=" + encodeURIComponent(u)
  );
  assert.strictEqual(rewritten.status, 200);
  assert.ok(rewritten.body.includes(BASE_HTTPS + MEDIA_PATH + "?u=" + encodeURIComponent(u4k)));

  // Rejections -> 400
  const seven = ["1", "2", "3", "4", "5", "6", "7"].map((c) => INDEX(c));
  const badCases = [
    {},
    { v: u4k }, // single string, not array
    { v: [u4k] }, // < 2
    { v: seven }, // > 6
    { v: [u4k, u4k] }, // duplicate URL
    { v: [u4k, "https://evil.example/source-hls/" + mkHash("2") + "/index.m3u8?cv=x"] },
    { v: [u4k, "http://flystream.net/source-hls/" + mkHash("2") + "/index.m3u8?cv=x"] },
    { v: [u4k, "https://flystream.net/source-hls/" + mkHash("2") + "/index.m3u8"] }, // missing query
    { v: [u4k, u1080 + "\r\n#EXT-X-INJECT"] },
    { v: [u4k, u1080], b: ["16000000"] }, // b length mismatch
    { v: [u4k, u1080], b: ["16000000", "5000\n#BAD"] }, // non-digit b
    { v: [u4k, u1080], r: ["3840x2160"] }, // r length mismatch
    { v: [u4k, u1080], r: ["3840x2160", "1920x1080,CODECS=\"bad\""] }, // malformed r
    { v: [u4k, u1080], b: "16000000" }, // b not array
    { v: [u4k, u1080, u720], r: "3840x2160" }, // r not array
  ];
  for (const q of badCases) {
    assert.strictEqual(renderAutoPlaylist(q).status, 400, "expected 400 for " + JSON.stringify(q));
  }
  console.log("✓ renderAutoPlaylist: valid rendering, rewrite callback, allowlist & injection guards");
}

(async () => {
  const origFetch = global.fetch;
  let fetchMap = {};
  let fetchHits = 0;
  global.fetch = async (u) => {
    fetchHits++;
    const body = fetchMap[u];
    if (body == null) return { ok: false, status: 404, text: async () => "" };
    return { ok: true, status: 200, text: async () => body };
  };

  try {
    // 3. Godzilla x Kong shape: 4 aligned single-quality sources -> 4 originals + 1 Auto row, 4 fetches total.
    const timeline = makeMediaPlaylist(["6.006", "6.006", "6.006", "3.200"]);
    const s1 = makeStream("S1", "2160p", "4K", INDEX("1", "cv=a1"), { size: "12.4 GB" });
    const s2 = makeStream("S2", "1080p", "1080p", INDEX("2", "cv=a2"), { size: "4.1 GB" });
    const s3 = makeStream("S3", "720p", "720p", INDEX("3", "cv=a3"), { size: "1.9 GB" });
    const s4 = makeStream("S4", "480p", "480p", INDEX("4", "cv=a4"), { size: "0.9 GB" });
    fetchMap = { [s1.url]: timeline, [s2.url]: timeline, [s3.url]: timeline, [s4.url]: timeline };
    fetchHits = 0;

    const expanded = await expandHlsVariants([s1, s2, s3, s4], 2000);
    assert.strictEqual(fetchHits, 4, "no extra upstream requests");
    assert.strictEqual(expanded.length, 5, "4 single rows + 1 Auto row");
    const auto = expanded.find((r) => r.quality === "Auto");
    assert.ok(auto, "Auto row added");
    assert.strictEqual(auto.name, "FlyStream - Auto");
    assert.strictEqual(auto.title, "FlyStream Godzilla x Kong\nAuto (up to 4K) · H264");
    assert.strictEqual(auto.size, undefined, "per-source size stripped from Auto row");
    assert.strictEqual(auto.headers, s1.headers, "playback headers preserved");
    assert.strictEqual(auto.behaviorHints, s1.behaviorHints, "behaviorHints preserved");
    assert.ok(auto.url.startsWith(VARIANT_BASE_TOKEN + AUTO_PATH + "?"), "uses auto placeholder URL");
    const qs = new URLSearchParams(auto.url.slice(auto.url.indexOf("?") + 1));
    assert.deepStrictEqual(qs.getAll("v"), [s1.url, s2.url, s3.url, s4.url]);
    assert.deepStrictEqual(qs.getAll("b"), ["16000000", "5000000", "2500000", "1200000"]);
    assert.deepStrictEqual(qs.getAll("r"), ["3840x2160", "1920x1080", "1280x720", "854x480"]);
    console.log("✓ expandHlsVariants: 4 aligned single-quality sources -> 1 Auto row (0 extra fetches)");

    // 4. Misaligned timelines -> no Auto row.
    fetchMap = {
      [s1.url]: makeMediaPlaylist(["6.006", "6.006"]),
      [s2.url]: makeMediaPlaylist(["6.006", "5.000"]),
    };
    const misaligned = await expandHlsVariants([s1, s2], 2000);
    assert.strictEqual(misaligned.length, 2);
    assert.strictEqual(misaligned.some((r) => r.quality === "Auto"), false, "misaligned -> no Auto");

    // 5. Single source -> no Auto row.
    fetchMap = { [s1.url]: timeline };
    const single = await expandHlsVariants([s1], 2000);
    assert.strictEqual(single.length, 1);
    assert.strictEqual(single.some((r) => r.quality === "Auto"), false, "single source -> no Auto");

    // 6. Duplicate qualities only -> no Auto row; duplicate + distinct -> deduplicated Auto row.
    const dupA = makeStream("S1", "1080p", "1080p", INDEX("a", "cv=1"));
    const dupB = makeStream("S2", "1080p", "1080p", INDEX("b", "cv=2"));
    const low = makeStream("S3", "720p", "720p", INDEX("c", "cv=3"));
    fetchMap = { [dupA.url]: timeline, [dupB.url]: timeline, [low.url]: timeline };

    const dupOnly = await expandHlsVariants([dupA, dupB], 2000);
    assert.strictEqual(dupOnly.length, 2);
    assert.strictEqual(dupOnly.some((r) => r.quality === "Auto"), false, "duplicate quality only -> no Auto");

    const dupPlusDistinct = await expandHlsVariants([dupA, dupB, low], 2000);
    assert.strictEqual(dupPlusDistinct.length, 4);
    const dupAuto = dupPlusDistinct.find((r) => r.quality === "Auto");
    assert.ok(dupAuto);
    assert.strictEqual(dupAuto.title, "FlyStream Godzilla x Kong\nAuto (up to 1080p) · H264");
    const dupVs = new URLSearchParams(dupAuto.url.slice(dupAuto.url.indexOf("?") + 1)).getAll("v");
    assert.deepStrictEqual(dupVs, [dupA.url, low.url], "first stream per distinct quality kept");
    console.log("✓ expandHlsVariants: misaligned, single-source, and duplicate-quality rules");

    // 7. Separate audio and non-allowlisted URL excluded; multi-variant master (The Matrix) unchanged.
    const sepStream = makeStream("S1", "1080p", "1080p", INDEX("d", "cv=1"));
    const nonAllow = makeStream("S2", "720p", "720p", "https://other.cdn/movie/index.m3u8?cv=2");
    fetchMap = {
      [sepStream.url]: makeMediaPlaylist(["6.006", "6.006"], { separateAudio: true }),
      [s2.url]: timeline,
      [nonAllow.url]: timeline,
    };
    const excluded = await expandHlsVariants([sepStream, s2, nonAllow], 2000);
    assert.strictEqual(excluded.some((r) => r.quality === "Auto"), false, "separate-audio & non-allowlisted excluded");

    const matrixMaster = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=16000000,RESOLUTION=3840x2160",
      ASSET("e", "A"),
      "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080",
      ASSET("e", "B"),
      "",
    ].join("\n");
    const matrixStream = makeStream("S1", "2160p", "4K", INDEX("e", "dseg=1"));
    fetchMap = { [matrixStream.url]: matrixMaster };
    const matrixRows = await expandHlsVariants([matrixStream], 2000);
    assert.strictEqual(matrixRows.length, 3, "master splits to 4K + 1080p + S1 Auto only");
    assert.strictEqual(matrixRows.filter((r) => r.quality === "Auto").length, 1);
    assert.strictEqual(matrixRows.find((r) => r.quality === "Auto").url, matrixStream.url, "existing master Auto untouched");
    console.log("✓ expandHlsVariants: separate-audio/non-allowlisted excluded; multi-variant master untouched");

    // 8. buildAutoUrl caps at 6 variants.
    const sevenEntries = ["1", "2", "3", "4", "5", "6", "7"].map((c) => ({ url: INDEX(c), quality: "1080p" }));
    const cappedUrl = buildAutoUrl(sevenEntries);
    const cappedVs = new URLSearchParams(cappedUrl.slice(cappedUrl.indexOf("?") + 1)).getAll("v");
    assert.strictEqual(cappedVs.length, 6, "buildAutoUrl caps at 6 variants");
    assert.strictEqual(buildAutoUrl([{ url: INDEX("1"), quality: "1080p" }]), null, "< 2 -> null");

    // 9. Router + parseQueryParams + /companion + /stremio HTTPS + LAN-only gate.
    const stub = (rel, exp) => {
      const p = require.resolve(path.join(__dirname, rel));
      require.cache[p] = { id: p, filename: p, loaded: true, exports: exp };
    };
    stub("src/movy/index.js", { getStreams: async () => [], fetchSubtitles: async () => [] });
    stub("src/7movies/index.js", { getStreams: async () => [] });
    stub("src/flystream/index.js", {
      getStreamResult: async () => ({ streams: [s1, s2, auto] }),
    });
    stub("src/stremio/id-resolver.js", { resolveTmdbId: async () => "823464" });

    const { route, parseQueryParams } = require("./src/stremio/router");

    // parseQueryParams preserves repeated keys as arrays and single keys as strings
    const parsed = parseQueryParams(new URLSearchParams("v=a&v=b&single=1"));
    assert.deepStrictEqual(parsed, { v: ["a", "b"], single: "1" });

    // Root /stream resolves Auto row to HTTP /hls/flystream/auto.m3u8
    const rootStreams = JSON.parse((await route("/stream/movie/tt14539740.json", {}, BASE_HTTP)).body).streams;
    const rootAuto = rootStreams[2];
    assert.ok(rootAuto.url.startsWith(BASE_HTTP + AUTO_PATH + "?"), "root resolves auto placeholder to HTTP");
    assert.strictEqual(resolveVariantUrl(auto.url, BASE_HTTP), rootAuto.url);

    // Fetching HTTP /hls/flystream/auto.m3u8 from LAN returns direct FlyStream master with 0 upstream fetches
    fetchHits = 0;
    const httpAutoUrl = new URL(rootAuto.url);
    const httpAutoRes = await route(httpAutoUrl.pathname, parseQueryParams(httpAutoUrl.searchParams), BASE_HTTP, {
      clientAddress: "172.16.0.9",
    });
    assert.strictEqual(httpAutoRes.status, 200);
    assert.strictEqual(fetchHits, 0, "auto route makes zero upstream requests");
    assert.ok(httpAutoRes.body.includes(s1.url + "\n") && httpAutoRes.body.includes(s4.url + "\n"));

    // /companion/flystream resolves Auto row to HTTP /hls/flystream/auto.m3u8
    const compRes = await route("/companion/flystream", { tmdbId: "823464", type: "movie" }, BASE_HTTP, {
      clientAddress: "172.16.0.9",
    });
    assert.strictEqual(compRes.status, 200);
    const compStreams = JSON.parse(compRes.body).streams;
    assert.strictEqual(compStreams[2].url, rootAuto.url, "companion resolves auto placeholder to HTTP");

    // /stremio/stream rewrites Auto row to HTTPS /hls/flystream/auto.m3u8?stremio=1&...
    assert.ok(stremioRowUrl(auto.url, BASE_HTTPS).startsWith(BASE_HTTPS + AUTO_PATH + "?stremio=1&"));
    const stremioStreams = JSON.parse((await route("/stremio/stream/movie/tt14539740.json", {}, BASE_HTTP)).body).streams;
    const stremioAuto = stremioStreams[2];
    assert.ok(stremioAuto.url.startsWith(BASE_HTTPS + AUTO_PATH + "?stremio=1&"), "Stremio mode points Auto row at HTTPS route");

    // Fetching HTTPS /hls/flystream/auto.m3u8?stremio=1 from LAN returns master whose entries go through /media.m3u8
    const httpsAutoUrl = new URL(stremioAuto.url);
    const httpsAutoRes = await route(httpsAutoUrl.pathname, parseQueryParams(httpsAutoUrl.searchParams), BASE_HTTPS, {
      clientAddress: "172.16.0.9",
    });
    assert.strictEqual(httpsAutoRes.status, 200);
    assert.strictEqual(fetchHits, 0, "Stremio auto route makes zero upstream requests");
    const variantLines = httpsAutoRes.body.split("\n").filter((l) => l && l[0] !== "#");
    assert.strictEqual(variantLines.length, 4);
    for (const line of variantLines) {
      assert.ok(line.startsWith(BASE_HTTPS + MEDIA_PATH + "?u="), "variant goes through HTTPS media route");
      assert.ok(!stremioRewrite(line).endsWith("null"), "Stremio url.parse search is non-null");
    }

    // Non-LAN client is refused (403)
    const wanRes = await route(httpAutoUrl.pathname, parseQueryParams(httpAutoUrl.searchParams), BASE_HTTP, {
      clientAddress: "203.0.113.9",
    });
    assert.strictEqual(wanRes.status, 403, "auto route is LAN-only");

    // Invalid query from LAN returns 400
    const badRes = await route(AUTO_PATH, { v: [s1.url] }, BASE_HTTP, { clientAddress: "172.16.0.9" });
    assert.strictEqual(badRes.status, 400);

    // Stremio mode (?stremio=1) returns 503 when HTTPS port is not configured
    delete process.env.STREMIO_HLS_HTTPS_PORT;
    delete require.cache[require.resolve("./src/stremio/router")];
    const { route: routeNoHttps } = require("./src/stremio/router");
    const noHttpsRes = await routeNoHttps(httpsAutoUrl.pathname, parseQueryParams(httpsAutoUrl.searchParams), BASE_HTTP, {
      clientAddress: "172.16.0.9",
    });
    assert.strictEqual(noHttpsRes.status, 503, "stremio=1 without HTTPS port returns 503");

    console.log("✓ router: HTTP /stream, /companion, /stremio HTTPS rewrite, LAN-only gate, 503 without HTTPS");

    // 10. Slow playlist body download aborts cleanly at timeoutMs and sets info.hadTimeout.
    const slowBodyFetch = async (u, init) => {
      return {
        ok: true,
        status: 200,
        text: () =>
          new Promise((resolve, reject) => {
            const t = setTimeout(() => resolve(timeline), 400);
            if (init && init.signal) {
              init.signal.addEventListener("abort", () => {
                clearTimeout(t);
                reject(new Error("aborted"));
              });
            }
          }),
      };
    };
    global.fetch = slowBodyFetch;
    const info = {};
    const tSlow = Date.now();
    const timedOutRows = await expandHlsVariants([s1, s2], 80, info);
    const dtSlow = Date.now() - tSlow;
    assert.strictEqual(timedOutRows.length, 2, "timed-out bodies fall back to original rows");
    assert.strictEqual(info.hadTimeout, true, "hadTimeout flagged for late-fill");
    assert.strictEqual(info.synthesizedAuto, false);
    assert(dtSlow < 250, `body read must abort near 80ms, took ${dtSlow}ms`);
    console.log(`✓ expandHlsVariants: slow playlist body aborted cleanly in ${dtSlow}ms (hadTimeout=true)`);

    console.log("\n🎉 FlyStream Auto-row offline tests passed\n");
  } finally {
    global.fetch = origFetch;
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
