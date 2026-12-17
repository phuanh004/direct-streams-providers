/**
 * Offline tests for #1045 / #12 Niche Sources Tier (no network).
 * Covers isMajorWeak, matchNicheProviders, VidQueen-last ordering, all 4 trigger strategies
 * (hybrid, weak, prematch, parallel) + off, per-source switches, ActionBudget caps, and
 * fixture parsing for captured sweetfox.st and racz.to JSON payloads.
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
  parseRaczNextData,
} = require("./src/stremio/niche-providers");
const { PROVIDERS, resolveTieredProviders } = require("./src/stremio/router");

// 1. PROVIDERS registry carries tier: "major" | "niche"
{
  const majors = PROVIDERS.filter((p) => p.tier === "major").map((p) => p.tag);
  const niches = PROVIDERS.filter((p) => p.tier === "niche").map((p) => p.tag);
  assert.deepStrictEqual(majors, ["Movy", "7Movies", "FlyStream"]);
  assert.deepStrictEqual(niches, ["SweetFox", "Racz", "NetPlayz"]);
  console.log("✓ PROVIDERS registry carries major and niche tiers");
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
  assert.deepStrictEqual(matchNicheProviders({ originalLanguage: "vi" }, "movie"), ["SweetFox", "Racz"]);
  assert.deepStrictEqual(matchNicheProviders({ originalLanguage: "en", keywords: ["stand-up comedy"] }, "movie"), ["NetPlayz"]);
  assert.deepStrictEqual(matchNicheProviders({ originalLanguage: "en", keywords: ["9716"] }, "movie"), ["NetPlayz"]);
  assert.deepStrictEqual(matchNicheProviders({ originalLanguage: "en" }, "tv"), ["SweetFox"]);
  assert.deepStrictEqual(matchNicheProviders({ originalLanguage: "en" }, "movie"), []);
  console.log("✓ matchNicheProviders metadata routing verified");
}

// 4. orderTieredStreams: Majors -> Niche -> VidQueen last of all
{
  const m1 = { name: "Movy Miami - 4K", quality: "4K", url: "https://moon.example/1.m3u8" };
  const mVq = { name: "FlyStream VidQueen - 1080p", quality: "1080p", url: "https://player.vidqueen.st/e/1" };
  const n1 = { name: "[Niche] Racz - 1080p", quality: "1080p", url: "https://cdn.racz.example/1.m3u8" };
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
  assert.strictEqual(isNicheSourceEnabled("Racz", {}), true);
}

// 6. Fixture parsers for captured sweetfox.st & racz.to JSON shapes
{
  const uhd = parseSweetFoxUhdIndex({ generatedAt: "2026-12-18", counts: { movies: 2, tv: 1 }, movies: [550, { id: 823464 }], tv: [19885] });
  assert.strictEqual(uhd.movies.has("550") && uhd.movies.has("823464"), true);
  assert.strictEqual(uhd.tv.has("19885"), true);

  const racz = parseRaczNextData({
    pageProps: {
      movie: { title: "Nha Gia Tien" },
      streams: [{ url: "https://cdn.racz.to/hls/1/index.m3u8", quality: "1080p" }],
    },
  });
  assert.strictEqual(racz.title, "Nha Gia Tien");
  assert.strictEqual(racz.streams.length, 1);
  assert.strictEqual(racz.streams[0].name, "[Niche] Racz - 1080p");
  assert.strictEqual(racz.streams[0].behaviorHints.proxyHeaders.request.Referer, "https://www.racz.to/");
  assert.strictEqual(formatNicheStream("SweetFox", { url: "javascript:alert(1)" }, "https://sweetfox.st"), null);
  console.log("✓ SweetFox & Racz JSON fixture parsers verified");
}

// 7. End-to-end strategy matrix + per-source switches + ActionBudget caps
(async () => {
  function makeStubs(majorMode) {
    const calls = { Movy: 0, SweetFox: 0, Racz: 0, NetPlayz: 0 };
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
      ...["SweetFox", "Racz", "NetPlayz"].map((tag) => ({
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

  // (a) weak: strong majors -> 0 niche calls; weak majors -> all 3 niche called
  {
    const s1 = makeStubs("strong");
    const r1 = await resolveTieredProviders(s1.providers, { tmdbId: "550", normType: "movie" }, { strategy: "weak", budgets: createNicheBudgets({}) });
    assert.strictEqual(r1.length, 2);
    assert.strictEqual(s1.calls.SweetFox + s1.calls.Racz + s1.calls.NetPlayz, 0);

    const s2 = makeStubs("weak");
    const r2 = await resolveTieredProviders(s2.providers, { tmdbId: "550", normType: "movie" }, { strategy: "weak", budgets: createNicheBudgets({}) });
    assert.strictEqual(r2.length, 3);
    assert.strictEqual(s2.calls.SweetFox + s2.calls.Racz + s2.calls.NetPlayz, 3);
  }

  // (b) prematch: vi film calls SweetFox + Racz only; EN movie calls 0 niche even when weak
  {
    const s1 = makeStubs("strong");
    await resolveTieredProviders(s1.providers, { tmdbId: "1", normType: "movie", meta: { originalLanguage: "vi" } }, { strategy: "prematch", budgets: createNicheBudgets({}) });
    assert.deepStrictEqual([s1.calls.SweetFox, s1.calls.Racz, s1.calls.NetPlayz], [1, 1, 0]);

    const s2 = makeStubs("weak");
    await resolveTieredProviders(s2.providers, { tmdbId: "2", normType: "movie", meta: { originalLanguage: "en" } }, { strategy: "prematch", budgets: createNicheBudgets({}) });
    assert.deepStrictEqual([s2.calls.SweetFox, s2.calls.Racz, s2.calls.NetPlayz], [0, 0, 0]);
  }

  // (c) parallel: runs all 3 even on strong majors, but hides niche rows when majors are strong
  {
    const s1 = makeStubs("strong");
    const r1 = await resolveTieredProviders(s1.providers, { tmdbId: "550", normType: "movie" }, { strategy: "parallel", budgets: createNicheBudgets({}) });
    assert.strictEqual(r1.length, 2, "niche hidden when majors strong");
    assert.strictEqual(s1.calls.SweetFox + s1.calls.Racz + s1.calls.NetPlayz, 3, "parallel ran all 3");
  }

  // (d) hybrid: strong EN -> 0 niche; weak EN -> fallback runs all 3; vi -> pre-matches SweetFox + Racz only
  {
    const sStrong = makeStubs("strong");
    await resolveTieredProviders(sStrong.providers, { tmdbId: "550", normType: "movie", meta: { originalLanguage: "en" } }, { strategy: "hybrid", budgets: createNicheBudgets({}) });
    assert.strictEqual(sStrong.calls.SweetFox + sStrong.calls.Racz + sStrong.calls.NetPlayz, 0);

    const sWeakEn = makeStubs("weak");
    const rWeak = await resolveTieredProviders(sWeakEn.providers, { tmdbId: "999", normType: "movie", meta: { originalLanguage: "en" } }, { strategy: "hybrid", budgets: createNicheBudgets({}) });
    assert.strictEqual(rWeak.length, 3);

    const sVi = makeStubs("weak");
    await resolveTieredProviders(sVi.providers, { tmdbId: "888", normType: "movie", meta: { originalLanguage: "vi" } }, { strategy: "hybrid", budgets: createNicheBudgets({}) });
    assert.deepStrictEqual([sVi.calls.SweetFox, sVi.calls.Racz, sVi.calls.NetPlayz], [1, 1, 0]);
  }

  // off + per-source switch + ActionBudget cap
  {
    const sOff = makeStubs("weak");
    await resolveTieredProviders(sOff.providers, { tmdbId: "1", normType: "movie" }, { strategy: "off", budgets: createNicheBudgets({}) });
    assert.strictEqual(sOff.calls.SweetFox + sOff.calls.Racz + sOff.calls.NetPlayz, 0);

    const sSwitch = makeStubs("weak");
    await resolveTieredProviders(
      sSwitch.providers,
      { tmdbId: "1", normType: "movie" },
      { strategy: "weak", env: { NICHE_NETPLAYZ: "0" }, budgets: createNicheBudgets({}) }
    );
    assert.deepStrictEqual([sSwitch.calls.SweetFox, sSwitch.calls.Racz, sSwitch.calls.NetPlayz], [1, 1, 0]);

    const sCap = makeStubs("weak");
    const tightBudget = createNicheBudgets({ NICHE_BUDGET_HOURLY: "1", NICHE_BUDGET_DAILY: "1" });
    await resolveTieredProviders(sCap.providers, { tmdbId: "1", normType: "movie" }, { strategy: "weak", budgets: tightBudget });
    await resolveTieredProviders(sCap.providers, { tmdbId: "2", normType: "movie" }, { strategy: "weak", budgets: tightBudget });
    assert.strictEqual(sCap.calls.SweetFox, 1, "ActionBudget caps niche provider at 1/hr");
  }

  console.log("✓ all 4 trigger strategies, off switch, per-source switches, and ActionBudget caps verified");
  console.log("\n🎉 Niche sources tier offline tests passed\n");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
