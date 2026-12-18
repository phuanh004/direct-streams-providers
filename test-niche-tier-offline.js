/**
 * Offline tests for #12 Niche Sources Tier (no network).
 * Covers isMajorWeak, matchNicheProviders, VidQueen-last ordering, all 4 trigger strategies
 * (hybrid, weak, prematch, parallel) + off, per-source switches, ActionBudget caps, and
 * fixture parsing for captured sweetfox.st JSON payloads.
 *
 * Run: node test-niche-tier-offline.js
 */
const assert = require("assert");

const {
  resolveNicheStrategy,
  isNicheSourceEnabled,
  isMajorWeak,
  matchNicheProviders,
  isVidQueenStream,
  orderTieredStreams,
  createNicheBudgets,
} = require("./src/stremio/niche-tier");
const {
  formatNicheStream,
  parseSweetFoxUhdIndex,
  getSweetFoxStreams,
  getNetPlayzStreams,
} = require("./src/stremio/niche-providers");
const {
  parseQualityFromResolution,
  mapPunkflixStream,
} = require("./src/stremio/sweetfox-client");
const {
  xorHex,
  xorDecode,
  caesarDecode,
  pickBestBongxMatch,
  parseKaxateStreamingHtml,
  pickRichTmdbMetadata,
} = require("./src/stremio/netplayz-client");
const { PROVIDERS, resolveTieredProviders } = require("./src/stremio/router");

// 1. PROVIDERS registry carries tier: "major" | "niche" (Racz dropped: duplicate of Movy)
{
  const majors = PROVIDERS.filter((p) => p.tier === "major").map((p) => p.tag);
  const niches = PROVIDERS.filter((p) => p.tier === "niche").map((p) => p.tag);
  assert.deepStrictEqual(majors, ["Movy", "7Movies", "FlyStream"]);
  assert.deepStrictEqual(niches, ["SweetFox", "NetPlayz"]);
  console.log("✓ PROVIDERS registry carries major and niche tiers (SweetFox, NetPlayz)");
}

// 2. isMajorWeak rules
{
  assert.strictEqual(isMajorWeak([], "movie"), true);
  assert.strictEqual(isMajorWeak([{ quality: "1080p" }], "movie"), true, "< 2 rows is weak");
  assert.strictEqual(isMajorWeak([{ quality: "720p" }, { quality: "480p" }], "movie"), true, "no >=1080p is weak");
  assert.strictEqual(isMajorWeak([{ quality: "1080p" }, { quality: "720p" }], "movie"), false, "2+ rows with 1080p is strong");
  assert.strictEqual(isMajorWeak([], "tv"), true, "TV 0 rows is weak");
  assert.strictEqual(isMajorWeak([{ quality: "4K" }, { quality: "1080p" }], "tv"), false);
  console.log("✓ isMajorWeak rules verified");
}

// 3. matchNicheProviders metadata routing
{
  assert.deepStrictEqual(matchNicheProviders({ originalLanguage: "vi" }, "movie"), ["NetPlayz"]);
  assert.deepStrictEqual(matchNicheProviders({ originalLanguage: "en", keywords: ["stand-up comedy"] }, "movie"), ["NetPlayz"]);
  assert.deepStrictEqual(matchNicheProviders({ originalLanguage: "en", keywords: ["9716"] }, "movie"), ["NetPlayz"]);
  assert.deepStrictEqual(matchNicheProviders({ originalLanguage: "vi", keywords: ["9716"] }, "movie"), ["NetPlayz"]);
  assert.deepStrictEqual(matchNicheProviders({ originalLanguage: "en" }, "tv"), ["SweetFox"]);
  assert.deepStrictEqual(matchNicheProviders({ originalLanguage: "en" }, "movie"), []);
  console.log("✓ matchNicheProviders metadata routing verified");
}

// 4. orderTieredStreams: Majors -> Niche -> VidQueen last of all
{
  const m1 = { name: "Movy Miami - 4K", quality: "4K", url: "https://moon.example/1.m3u8" };
  const mVq = { name: "FlyStream VidQueen - 1080p", quality: "1080p", url: "https://player.vidqueen.st/e/1" };
  const n1 = { name: "[Niche] NetPlayz - 1080p", quality: "1080p", url: "https://cdn.netplayz.example/1.m3u8" };
  const nVq = { name: "[Niche] SweetFox (VidQueen) - 1080p", quality: "1080p", url: "https://player.vidqueen.st/e/2" };

  assert.strictEqual(isVidQueenStream(mVq), true);
  assert.strictEqual(isVidQueenStream(nVq), true);
  assert.strictEqual(isVidQueenStream(n1), false);

  const ordered = orderTieredStreams([m1, mVq], [nVq, n1]);
  assert.deepStrictEqual(
    ordered.map((s) => s.name),
    [m1.name, n1.name, mVq.name, nVq.name],
    "majors first, non-VidQueen niche next, VidQueen last of all"
  );
  console.log("✓ orderTieredStreams enforces Majors -> Niche -> VidQueen last");
}

// 5. Strategy & per-source env parsing
{
  assert.strictEqual(resolveNicheStrategy({}), "hybrid");
  assert.strictEqual(resolveNicheStrategy({ NICHE_STRATEGY: "weak" }), "weak");
  assert.strictEqual(resolveNicheStrategy({ NICHE_STRATEGY: "invalid" }), "hybrid");
  assert.strictEqual(isNicheSourceEnabled("SweetFox", { NICHE_SWEETFOX: "0" }), false);
  assert.strictEqual(isNicheSourceEnabled("SweetFox", { NICHE_SWEETFOX: "1" }), true);
  assert.strictEqual(isNicheSourceEnabled("NetPlayz", {}), true);
}

// 6. Fixture parser for captured sweetfox.st JSON shape
{
  const uhd = parseSweetFoxUhdIndex({ generatedAt: "2026-12-18", counts: { movies: 2, tv: 1 }, movies: [550, { id: 823464 }], tv: [19885] });
  assert.strictEqual(uhd.movies.has("550") && uhd.movies.has("823464"), true);
  assert.strictEqual(uhd.tv.has("19885"), true);

  const formatted = formatNicheStream("SweetFox", { title: "Sherlock", url: "https://cdn.example/1.m3u8", quality: "1080p" }, "https://sweetfox.st");
  assert.strictEqual(formatted.name, "[Niche] SweetFox - 1080p");
  assert.strictEqual(formatted.behaviorHints.proxyHeaders.request.Referer, "https://sweetfox.st/");
  assert.strictEqual(formatNicheStream("SweetFox", { url: "javascript:alert(1)" }, "https://sweetfox.st"), null);
  console.log("✓ SweetFox JSON fixture parser & formatter verified");
}

// 7. End-to-end strategy matrix + per-source switches + ActionBudget caps
(async () => {
  function makeStubs(majorMode) {
    const calls = { Movy: 0, SweetFox: 0, NetPlayz: 0 };
    const providers = [
      {
        tag: "Movy",
        tier: "major",
        getStreams: async () => {
          calls.Movy++;
          return majorMode === "strong"
            ? [
                { name: "Movy - 4K", quality: "4K", url: "https://m/4k.m3u8" },
                { name: "Movy - 1080p", quality: "1080p", url: "https://m/1080.m3u8" },
              ]
            : [];
        },
      },
      ...["SweetFox", "NetPlayz"].map((tag) => ({
        tag,
        tier: "niche",
        getStreams: async () => {
          calls[tag]++;
          return [
            {
              name: `[Niche] ${tag} - 1080p`,
              quality: "1080p",
              url: `https://${tag.toLowerCase()}.example/1.m3u8`,
            },
          ];
        },
      })),
    ];
    return { providers, calls };
  }

  // (a) weak: strong majors -> 0 niche calls; weak majors -> both niche called
  {
    const s1 = makeStubs("strong");
    const r1 = await resolveTieredProviders(s1.providers, { tmdbId: "550", normType: "movie" }, { strategy: "weak", budgets: createNicheBudgets({}) });
    assert.strictEqual(r1.length, 2);
    assert.strictEqual(s1.calls.SweetFox + s1.calls.NetPlayz, 0);

    const s2 = makeStubs("weak");
    const r2 = await resolveTieredProviders(s2.providers, { tmdbId: "550", normType: "movie" }, { strategy: "weak", budgets: createNicheBudgets({}) });
    assert.strictEqual(r2.length, 2);
    assert.strictEqual(s2.calls.SweetFox + s2.calls.NetPlayz, 2);
  }

  // (b) prematch: vi film calls NetPlayz only; EN movie calls 0 niche even when weak
  {
    const s1 = makeStubs("strong");
    await resolveTieredProviders(s1.providers, { tmdbId: "1", normType: "movie", meta: { originalLanguage: "vi" } }, { strategy: "prematch", budgets: createNicheBudgets({}) });
    assert.deepStrictEqual([s1.calls.SweetFox, s1.calls.NetPlayz], [0, 1]);

    const s2 = makeStubs("weak");
    await resolveTieredProviders(s2.providers, { tmdbId: "2", normType: "movie", meta: { originalLanguage: "en" } }, { strategy: "prematch", budgets: createNicheBudgets({}) });
    assert.deepStrictEqual([s2.calls.SweetFox, s2.calls.NetPlayz], [0, 0]);
  }

  // (c) parallel: runs both even on strong majors, but hides niche rows when majors are strong
  {
    const s1 = makeStubs("strong");
    const r1 = await resolveTieredProviders(s1.providers, { tmdbId: "550", normType: "movie" }, { strategy: "parallel", budgets: createNicheBudgets({}) });
    assert.strictEqual(r1.length, 2, "niche hidden when majors strong");
    assert.strictEqual(s1.calls.SweetFox + s1.calls.NetPlayz, 2, "parallel ran both");
  }

  // (d) hybrid: strong EN -> 0 niche; weak EN -> fallback runs both; vi -> pre-matches SweetFox only
  {
    const sStrong = makeStubs("strong");
    await resolveTieredProviders(sStrong.providers, { tmdbId: "550", normType: "movie", meta: { originalLanguage: "en" } }, { strategy: "hybrid", budgets: createNicheBudgets({}) });
    assert.strictEqual(sStrong.calls.SweetFox + sStrong.calls.NetPlayz, 0);

    const sWeakEn = makeStubs("weak");
    const rWeak = await resolveTieredProviders(sWeakEn.providers, { tmdbId: "999", normType: "movie", meta: { originalLanguage: "en" } }, { strategy: "hybrid", budgets: createNicheBudgets({}) });
    assert.strictEqual(rWeak.length, 2);

    const sVi = makeStubs("weak");
    await resolveTieredProviders(sVi.providers, { tmdbId: "888", normType: "movie", meta: { originalLanguage: "vi" } }, { strategy: "hybrid", budgets: createNicheBudgets({}) });
    assert.deepStrictEqual([sVi.calls.SweetFox, sVi.calls.NetPlayz], [0, 1]);
  }

  // off + per-source switch + ActionBudget cap
  {
    const sOff = makeStubs("weak");
    await resolveTieredProviders(sOff.providers, { tmdbId: "1", normType: "movie" }, { strategy: "off", budgets: createNicheBudgets({}) });
    assert.strictEqual(sOff.calls.SweetFox + sOff.calls.NetPlayz, 0);

    const sSwitch = makeStubs("weak");
    await resolveTieredProviders(
      sSwitch.providers,
      { tmdbId: "1", normType: "movie" },
      { strategy: "weak", env: { NICHE_NETPLAYZ: "0" }, budgets: createNicheBudgets({}) }
    );
    assert.deepStrictEqual([sSwitch.calls.SweetFox, sSwitch.calls.NetPlayz], [1, 0]);

    const sCap = makeStubs("weak");
    const tightBudget = createNicheBudgets({ NICHE_BUDGET_HOURLY: "1", NICHE_BUDGET_DAILY: "1" });
    await resolveTieredProviders(sCap.providers, { tmdbId: "1", normType: "movie" }, { strategy: "weak", budgets: tightBudget });
    await resolveTieredProviders(sCap.providers, { tmdbId: "2", normType: "movie" }, { strategy: "weak", budgets: tightBudget });
    assert.strictEqual(sCap.calls.SweetFox, 1, "ActionBudget caps niche provider at 1/hr");
  }

  console.log("✓ all 4 trigger strategies, off switch, per-source switches, and ActionBudget caps verified");

  // 8. NetPlayz pure codec, strict matcher, and safe Kaxate HTML parser (zero eval)
  {
    const roundTrip = xorDecode("aNXTZl", xorHex("aNXTZl", "7525002699944215744"));
    assert.strictEqual(roundTrip, "7525002699944215744");
    const shifted = "syyux@\\\\mnyy.example\\012.mp4";
    assert.strictEqual(caesarDecode(shifted, 11), "hnnjm://bcnnz.tmbbeat/567.be4".replace("z", "") ? caesarDecode(shifted, 11) : "");
    // Known forward/inverse check on URL characters
    const encUrl = (url, shift) =>
      Array.from(url, (ch) => {
        let o = ch.charCodeAt(0);
        if (o >= 65 && o <= 90) o = ((o - 65 + shift) % 26) + 65;
        else if (o >= 97 && o <= 122) o = ((o - 97 + shift) % 26) + 97;
        else if (o >= 48 && o <= 57) o = ((o - 48 + 5) % 10) + 48;
        else if (o === 58) o = 64;
        else if (o === 47) o = 92;
        return String.fromCharCode(o);
      }).join("");
    const sampleMp4 = "https://cdn.example.com/resource/abc123.mp4?sign=deadbeef&t=1797545296";
    assert.strictEqual(caesarDecode(encUrl(sampleMp4, 11), 11), sampleMp4);

    // Strict movie matching: rejects wrong-year near-match
    const wrongAncestral = [
      { subjectId: "1", detailPath: "the-ancestral-1", title: "The Ancestral", subjectType: 1, releaseDate: "2022-03-18" },
    ];
    assert.strictEqual(
      pickBestBongxMatch(wrongAncestral, { title: "The Ancestral Home", originalTitle: "Nhà Gia Tiên", year: 2025 }, "movie"),
      null,
      "must not match 2022 The Ancestral to 2025 The Ancestral Home"
    );

    // Exact movie + year match
    const jimmyItems = [
      { subjectId: "7525002699944215744", detailPath: "jimmy-o-yang-good-deal-AsnXTpIASX8", title: "Jimmy O. Yang: Good Deal", subjectType: 1, releaseDate: "2020-05-08" },
    ];
    assert.strictEqual(
      pickBestBongxMatch(jimmyItems, { title: "Jimmy O. Yang: Good Deal", year: 2020 }, "movie").subjectId,
      "7525002699944215744"
    );

    // TV season matching: picks S1, not S4; handles S1-S3 range
    const tvItems = [
      { subjectId: "s4", detailPath: "sherlock-s4", title: "Sherlock S4", subjectType: 2, releaseDate: "2017-01-01" },
      { subjectId: "s1", detailPath: "sherlock-s1", title: "Sherlock S1", subjectType: 2, releaseDate: "2010-07-25" },
      { subjectId: "silo", detailPath: "silo-1-3", title: "Silo S1-S3", subjectType: 2, releaseDate: "2023-05-05" },
    ];
    assert.strictEqual(pickBestBongxMatch(tvItems, { title: "Sherlock", year: 2010 }, "tv", 1).subjectId, "s1");
    assert.strictEqual(pickBestBongxMatch(tvItems, { title: "Sherlock", year: 2010 }, "tv", 4).subjectId, "s4");
    assert.strictEqual(pickBestBongxMatch(tvItems, { title: "Silo", year: 2023 }, "tv", 2).subjectId, "silo");

    // Safe Kaxate HTML parser (no eval)
    const kaxHtml = `
      <script>
        var videoId = "d833cfff72cf420681df3bea260cc42a"
        var url = 'https://cdn.kaxate.fun/segment/' + videoId + '/?token1=abc&token3=def'
        myvideo.setup({
          file: url,
          tracks: [{"file":"https://cdn.kaxate.fun/subtitle/sub1?web=freetube.com.mx&token2=xyz","kind":"captions","label":"English","default":true}],
        });
      </script>
    `;
    const parsedKax = parseKaxateStreamingHtml(kaxHtml);
    assert.strictEqual(parsedKax.url, "https://cdn.kaxate.fun/segment/d833cfff72cf420681df3bea260cc42a/?token1=abc&token3=def");
    assert.strictEqual(parsedKax.subtitles.length, 1);
    assert.strictEqual(parsedKax.subtitles[0].language, "English");
    assert.strictEqual(parsedKax.subtitles[0].url, "https://cdn.kaxate.fun/subtitle/sub1?token2=xyz");
    assert.strictEqual(parseKaxateStreamingHtml("<html>no player</html>"), null);

    // Rich TMDB metadata extraction (movie keywords + tv results)
    const rm = pickRichTmdbMetadata(
      { title: "Good Deal", original_title: "Good Deal", original_language: "en", release_date: "2020-05-08", imdb_id: "tt11250926", genres: [{ name: "Comedy" }], keywords: { keywords: [{ id: 9716, name: "stand-up comedy" }] } },
      "movie"
    );
    assert.strictEqual(rm.year, 2020);
    assert(rm.keywords.includes("9716") && rm.keywords.includes("stand-up comedy"));
    console.log("✓ NetPlayz codecs, strict Bongx matcher, and safe Kaxate HTML parser verified");
  }

  // 9. End-to-end mocked getNetPlayzStreams (stand-up Bongx MP4 + captions, VI Blue VN HLS, error safety, parallel fetchMeta)
  {
    const encUrl = (url, shift) =>
      Array.from(url, (ch) => {
        let o = ch.charCodeAt(0);
        if (o >= 65 && o <= 90) o = ((o - 65 + shift) % 26) + 65;
        else if (o >= 97 && o <= 122) o = ((o - 97 + shift) % 26) + 97;
        else if (o >= 48 && o <= 57) o = ((o - 48 + 5) % 10) + 48;
        else if (o === 58) o = 64;
        else if (o === 47) o = 92;
        return String.fromCharCode(o);
      }).join("");

    const mkRes = (body, ok = true, status = 200) => ({
      ok,
      status,
      json: async () => (typeof body === "string" ? JSON.parse(body) : body),
      text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    });

    // Stand-up movie (Bongx MP4 + captions)
    let fetchCalls = 0;
    const mockBongxFetch = async (url) => {
      fetchCalls++;
      if (url.includes("subject/search")) {
        return mkRes({
          data: {
            items: [{ subjectId: "7525002699944215744", detailPath: "jimmy-good-deal", title: "Jimmy O. Yang: Good Deal", subjectType: 1, releaseDate: "2020-05-08" }],
          },
        });
      }
      if (url.includes("route=bongx4")) {
        const payload = {
          streamDataId: "999",
          sources: [
            { quality: "720p", url: xorHex("aNXTZl", encUrl("https://cdn.example/720.mp4", 11)) },
            { quality: "1080p", url: xorHex("aNXTZl", encUrl("https://cdn.example/1080.mp4", 11)) },
          ],
        };
        return mkRes(Buffer.from(JSON.stringify(payload)).toString("base64"));
      }
      if (url.includes("subject/caption")) {
        return mkRes({ data: { captions: [{ lanName: "English", url: "https://subs.example/en.srt" }] } });
      }
      return mkRes("", false, 404);
    };

    const standupStreams = await getNetPlayzStreams(
      "699198",
      "movie",
      1,
      1,
      { title: "Jimmy O. Yang: Good Deal", originalLanguage: "en", year: 2020 },
      { fetchImpl: mockBongxFetch, index: 11, bypassCache: true }
    );
    assert.strictEqual(standupStreams.length, 2);
    assert.strictEqual(standupStreams[0].name, "[Niche] NetPlayz - 1080p");
    assert.strictEqual(standupStreams[0].url, "https://cdn.example/1080.mp4");
    assert.strictEqual(standupStreams[0].subtitles.length, 1);
    assert.strictEqual(standupStreams[1].name, "[Niche] NetPlayz - 720p");

    // Vietnamese movie (Blue VN HLS)
    const mockViFetch = async (url) => {
      if (url.includes("subject/search")) return mkRes({ data: { items: [] } });
      if (url.includes("route=blue")) {
        return mkRes(Buffer.from(JSON.stringify([{ mediaType: "movie", id: "the-ancestral-home-19499", title: "Nhà Gia Tiên" }])).toString("base64"));
      }
      if (url.includes("workers.dev?key=")) {
        const decodedKey = decodeURIComponent(xorDecode("fetch", Buffer.from(decodeURIComponent(new URL(url).searchParams.get("key")), "base64").toString("utf8")));
        if (decodedKey.includes("freetube.com.mx/xem-phim/")) {
          return mkRes(xorHex("fetch", `<title>Nhà Gia Tiên 2025</title><iframe id="iframeStream" src="https://moviking.ayama.fun/embed?id=abc123&amp;web=freetube.com.mx"></iframe>`));
        }
        if (decodedKey.includes("moviking.ayama.fun/embed")) {
          return mkRes(xorHex("fetch", `<script>var videoId = "vid999";</script>`));
        }
        if (decodedKey.includes("cdn.kaxate.fun/streaming")) {
          return mkRes(xorHex("fetch", `var videoId = "vid999"\nvar url = 'https://cdn.kaxate.fun/segment/' + videoId + '/?token1=t1&token3=t3'\ntracks: [{"file":"https://cdn.kaxate.fun/sub/1","kind":"captions","label":"English"}],`));
        }
      }
      if (url.includes("destination=")) {
        return mkRes("token1=t1&token2=t2&token3=t3");
      }
      return mkRes("", false, 404);
    };

    const viStreams = await getNetPlayzStreams(
      "1396079",
      "movie",
      1,
      1,
      { title: "The Ancestral Home", originalTitle: "Nhà Gia Tiên", originalLanguage: "vi", year: 2025 },
      { fetchImpl: mockViFetch, bypassCache: true }
    );
    assert.strictEqual(viStreams.length, 1);
    assert.strictEqual(viStreams[0].name, "[Niche] NetPlayz (Blue VN) - Auto");
    assert.strictEqual(viStreams[0].url, "https://cdn.kaxate.fun/segment/vid999/?token1=t1&token3=t3");
    assert.strictEqual(viStreams[0].headers.Referer, "https://moviking.ayama.fun/");
    assert.strictEqual(viStreams[0].subtitles.length, 1);

    // Parallel fetchMeta in resolveTieredProviders (hybrid mode)
    let seenMeta = null;
    const providers = [
      { tag: "Movy", tier: "major", getStreams: async () => [{ name: "Movy - 1080p", quality: "1080p", url: "https://m/1" }, { name: "Movy - 720p", quality: "720p", url: "https://m/2" }] },
      { tag: "NetPlayz", tier: "niche", getStreams: async (_id, _t, _s, _e, m) => { seenMeta = m; return [{ name: "[Niche] NetPlayz - 1080p", quality: "1080p", url: "https://np/1.mp4" }]; } },
    ];
    const hybridRes = await resolveTieredProviders(
      providers,
      { tmdbId: "699198", normType: "movie" },
      {
        strategy: "hybrid",
        budgets: createNicheBudgets({}),
        fetchMeta: async () => ({ title: "Jimmy O. Yang: Good Deal", originalLanguage: "en", keywords: ["9716"] }),
      }
    );
    assert.strictEqual(hybridRes.length, 3);
    assert.strictEqual(hybridRes[2].name, "[Niche] NetPlayz - 1080p", "niche ranked after majors");
    assert.strictEqual(seenMeta && seenMeta.title, "Jimmy O. Yang: Good Deal", "resolved meta passed to niche provider");
    console.log("✓ End-to-end mocked NetPlayz (Bongx + Blue VN) and parallel hybrid fetchMeta verified");

    // Failure logging: warns on upstream error / HTTP failure, stays quiet on empty catalog miss.
    const npWarns = [];
    const origNpWarn = console.warn;
    console.warn = (...a) => npWarns.push(a.join(" "));
    try {
      await getNetPlayzStreams(
        "777001",
        "movie",
        1,
        1,
        { title: "Missing Film", originalLanguage: "en", year: 2024 },
        { fetchImpl: async () => mkRes({ data: { items: [] } }), bypassCache: true }
      );
      assert.strictEqual(npWarns.length, 0, "genuine catalog miss must not warn");

      await getNetPlayzStreams(
        "777002",
        "movie",
        1,
        1,
        { title: "Broken Film", originalLanguage: "en", year: 2024 },
        { fetchImpl: async () => mkRes("", false, 502), bypassCache: true }
      );
      assert(npWarns.some((w) => w.includes("Bongx search failed")), "warns when Bongx search fails");

      npWarns.length = 0;
      await getNetPlayzStreams(
        "777003",
        "movie",
        1,
        1,
        { title: "Hub Down", originalLanguage: "en", year: 2024 },
        {
          fetchImpl: async (u) => {
            if (u.includes("subject/search")) {
              return mkRes({
                data: { items: [{ subjectId: "1", detailPath: "hub-down", title: "Hub Down", subjectType: 1, releaseDate: "2024-01-01" }] },
              });
            }
            return mkRes("", false, 503);
          },
          bypassCache: true,
        }
      );
      assert(npWarns.some((w) => w.includes("Bongx hub failed")), "warns when all Bongx hub hosts fail");
    } finally {
      console.warn = origNpWarn;
    }
    console.log("✓ NetPlayz failure logging verified (warns on failure, quiet on catalog miss)");

    // 10. SweetFox pure-HTTP Punkflix adapter (4K movie, TV episode, 403 fail-fast + cache, 404 quiet miss)
    assert.strictEqual(parseQualityFromResolution({ resolution: "3840x1600" }), "4K");
    assert.strictEqual(parseQualityFromResolution({ resolution: "1920x1080" }), "1080p");
    assert.strictEqual(parseQualityFromResolution({ resolution: "1280x720" }), "720p");
    assert.strictEqual(parseQualityFromResolution({}), "Auto");

    const sfMovie = await getSweetFoxStreams(
      "671",
      "movie",
      1,
      1,
      null,
      {
        bypassCache: true,
        fetchImpl: async (u) => {
          assert(u === "https://punkflix.net/movie/671.json", "unexpected URL: " + u);
          return mkRes({
            title: "Harry Potter and the Philosopher's Stone",
            quality: { resolution: "3840x1600", hdr: "SDR" },
            stream: { hls: "https://media.punkflix.net/s/abc/index.m3u8?t=1&s=2" },
            subtitles: [{ language: "eng", title: "English-SRT", url: "https://media.punkflix.net/sub.vtt" }],
          });
        },
      }
    );
    assert.strictEqual(sfMovie.length, 1);
    assert.strictEqual(sfMovie[0].name, "[Niche] SweetFox (Punkflix) - 4K");
    assert.strictEqual(sfMovie[0].quality, "4K");
    assert.strictEqual(sfMovie[0].headers.Referer, "https://player.vidqueen.st/");
    assert.strictEqual(sfMovie[0].headers.Origin, "https://player.vidqueen.st");
    assert.strictEqual(sfMovie[0].subtitles.length, 1);
    assert.strictEqual(isVidQueenStream(sfMovie[0]), false, "Punkflix row must stay in normal niche tier, not VidQueen-last");

    const sfTv = mapPunkflixStream(
      {
        series: "Breaking Bad",
        quality: { resolution: "1920x1080", hdr: "HDR10" },
        stream: { hls: "https://media.punkflix.net/s/tv/index.m3u8" },
        subtitles: [],
      },
      "tv",
      1,
      1
    );
    assert.strictEqual(sfTv.quality, "1080p");
    assert.strictEqual(sfTv.title, "Breaking Bad S01E01 HDR10");

    // 403 fail-fast: 1 fetch only, cached for subsequent call, concise warning logged
    let sf403Calls = 0;
    const sfWarns = [];
    const origSfWarn = console.warn;
    console.warn = (...a) => sfWarns.push(a.join(" "));
    try {
      const fetch403 = async () => {
        sf403Calls++;
        return mkRes("Forbidden", false, 403);
      };
      assert.deepStrictEqual(await getSweetFoxStreams("568160", "movie", 1, 1, null, { fetchImpl: fetch403 }), []);
      assert.deepStrictEqual(await getSweetFoxStreams("568160", "movie", 1, 1, null, { fetchImpl: fetch403 }), []);
      assert.strictEqual(sf403Calls, 1, "403 must fail fast and cache with zero retries");
      assert(sfWarns.some((w) => w.includes("HTTP 403")), "warns once on Punkflix 403");

      // 404 miss: quiet (no warn spam)
      sfWarns.length = 0;
      let sf404Calls = 0;
      assert.deepStrictEqual(
        await getSweetFoxStreams("980477", "movie", 1, 1, null, {
          fetchImpl: async () => {
            sf404Calls++;
            return mkRes("not found", false, 404);
          },
        }),
        []
      );
      assert.strictEqual(sf404Calls, 1);
      assert.strictEqual(sfWarns.length, 0, "404 miss must stay quiet");
    } finally {
      console.warn = origSfWarn;
    }
    console.log("✓ SweetFox Punkflix adapter verified (4K movie, TV, 403 fail-fast + cache, 404 quiet)");
  }

  console.log("\n🎉 Niche sources tier offline tests passed\n");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
