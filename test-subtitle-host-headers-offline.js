/**
 * Offline tests for subtitles whose host needs request headers (no network): the exact-host
 * allowlist, router routing through the proxy, the proxy adding only fixed headers for listed hosts
 * and refusing redirects for them, the WEBVTT / SRT content type, and the SweetFox row end to end.
 *
 * Run: node test-subtitle-host-headers-offline.js
 */
const assert = require("assert");

const { subtitleHeadersFor, SUBTITLE_HOST_HEADERS } = require("./src/stremio/subtitle-host-headers");
const { route, formatSubtitleUrl } = require("./src/stremio/router");
const { getSweetFoxStreams, resetSweetFoxState } = require("./src/stremio/sweetfox-client");

const PUNK_VTT = "https://media.punkflix.net/subs/abc/eng.vtt";
const VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n";
const SRT = "1\n00:00:01,000 --> 00:00:02,000\nHello\n";
const BASE = "http://h";
const origFetch = global.fetch;

// Fetch stub that behaves like media.punkflix.net: 403 HTML without the player's Origin/Referer.
function punkflixLikeFetch(seen) {
  return async (url, init) => {
    const h = (init && init.headers) || {};
    seen.push({ url, headers: Object.assign({}, h), redirect: init && init.redirect });
    const host = new URL(url).hostname;
    const authorised = h.Origin === "https://player.vidqueen.st" && h.Referer === "https://player.vidqueen.st/";
    if (host === "media.punkflix.net" && !authorised) {
      return { ok: false, status: 403, headers: { get: () => null }, text: async () => "<html>403</html>" };
    }
    const body = /\.srt$/.test(new URL(url).pathname) || /plain/.test(url) ? SRT : VTT;
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => body };
  };
}

(async () => {
  try {
    // 1. Allowlist: exact host, https only, subtitle extensions only, no userinfo.
    assert.deepStrictEqual(subtitleHeadersFor(PUNK_VTT), SUBTITLE_HOST_HEADERS["media.punkflix.net"]);
    assert.ok(subtitleHeadersFor("https://MEDIA.PUNKFLIX.NET/a/b.SRT"), "host and extension are case-insensitive");
    assert.ok(subtitleHeadersFor("https://media.punkflix.net:443/a.vtt?token=1"), "query string and default port are fine");
    for (const bad of [
      "http://media.punkflix.net/a.vtt",
      "https://evil.media.punkflix.net/a.vtt",
      "https://media.punkflix.net.evil.com/a.vtt",
      "https://punkflix.net/a.vtt",
      "https://media.punkflix.net/s/index.m3u8",
      "https://media.punkflix.net/seg.ts",
      "https://media.punkflix.net/a.vtt.exe",
      "https://user:pw@media.punkflix.net/a.vtt",
      "not a url",
      "",
      null,
    ]) {
      assert.strictEqual(subtitleHeadersFor(bad), null, String(bad));
    }
    assert.ok(Object.isFrozen(SUBTITLE_HOST_HEADERS) && Object.isFrozen(SUBTITLE_HOST_HEADERS["media.punkflix.net"]), "allowlist is immutable");
    console.log("✓ allowlist: exact host, https, .vtt/.srt only, no userinfo, immutable");

    // 2. Router: a listed host goes through the proxy (as file.vtt); others are unchanged.
    assert.strictEqual(formatSubtitleUrl(PUNK_VTT, BASE), `${BASE}/subtitles/file.vtt?url=${encodeURIComponent(PUNK_VTT)}`);
    const punkSrt = "https://media.punkflix.net/s/eng.srt";
    assert.strictEqual(formatSubtitleUrl(punkSrt, BASE), `${BASE}/subtitles/file.srt?url=${encodeURIComponent(punkSrt)}`);
    assert.strictEqual(formatSubtitleUrl("https://subs.example.org/en.vtt", BASE), "https://subs.example.org/en.vtt", "other .vtt stays direct");
    assert.strictEqual(formatSubtitleUrl("https://s/en", BASE), `${BASE}/subtitles/file.srt?url=${encodeURIComponent("https://s/en")}`, "extensionless unchanged");
    assert.strictEqual(formatSubtitleUrl(PUNK_VTT, ""), PUNK_VTT, "no base URL: nothing to proxy through");
    assert.strictEqual(formatSubtitleUrl("", BASE), "");
    console.log("✓ router: listed host -> /subtitles/file.vtt proxy; other URLs unchanged");

    // 3. Before vs after: the player-facing URL fetched the way a player does (no extra headers).
    const seen = [];
    global.fetch = punkflixLikeFetch(seen);
    const direct = await global.fetch(PUNK_VTT, { headers: { "User-Agent": "okhttp/4.12.0" } });
    assert.strictEqual(direct.status, 403, "direct URL without headers is refused (the bug)");
    const proxied = await route("/subtitles/file.vtt", { url: PUNK_VTT }, BASE);
    assert.strictEqual(proxied.status, 200, "proxied URL loads");
    assert.strictEqual(proxied.headers["Content-Type"], "text/vtt; charset=utf-8", "WEBVTT body served as text/vtt");
    assert.ok(proxied.body.startsWith("WEBVTT"));
    const upstream = seen[seen.length - 1];
    assert.strictEqual(upstream.headers.Origin, "https://player.vidqueen.st");
    assert.strictEqual(upstream.headers.Referer, "https://player.vidqueen.st/");
    assert.strictEqual(upstream.redirect, "error", "header-bearing requests refuse redirects");
    console.log("✓ Punkflix VTT: direct 403 -> proxied 200 text/vtt, fixed headers, redirects refused");

    // 4. Other hosts never get the headers, and keep default redirect handling.
    seen.length = 0;
    const other = await route("/subtitles/file.srt", { url: "https://subs.example.org/plain/en" }, BASE);
    assert.strictEqual(other.status, 200);
    assert.strictEqual(other.headers["Content-Type"], "application/x-subrip; charset=utf-8", "SRT body stays SRT");
    assert.strictEqual(seen[0].headers.Origin, undefined);
    assert.strictEqual(seen[0].headers.Referer, undefined);
    assert.strictEqual(seen[0].redirect, undefined);
    // Look-alike hosts and non-subtitle paths on the listed host get no headers either.
    for (const u of ["https://media.punkflix.net.evil.com/x.vtt", "https://media.punkflix.net/s/index.m3u8"]) {
      seen.length = 0;
      await route("/subtitles/file.srt", { url: u }, BASE);
      assert.ok(!seen.length || seen[0].headers.Origin === undefined, "no headers for " + u);
    }
    console.log("✓ other hosts, look-alikes and non-subtitle paths: no injected headers");

    // 5. Nothing in the request can set or change headers.
    seen.length = 0;
    await route(
      "/subtitles/file.vtt",
      { url: PUNK_VTT.replace("abc", "q1"), headers: "Origin: https://evil.example", Origin: "https://evil.example", Referer: "x" },
      BASE,
      { headers: { origin: "https://evil.example", referer: "https://evil.example/" } }
    );
    assert.strictEqual(seen[0].headers.Origin, "https://player.vidqueen.st", "query/request values are ignored");
    assert.strictEqual(seen[0].headers.Referer, "https://player.vidqueen.st/");
    assert.deepStrictEqual(Object.keys(seen[0].headers).sort(), ["Origin", "Referer", "User-Agent"]);
    console.log("✓ request query and headers cannot set or change upstream headers");

    // 6. A redirect on a header-bearing request fails cleanly (502), it is not followed.
    global.fetch = async (url, init) => {
      if (init && init.redirect === "error") throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => VTT };
    };
    const redir = await route("/subtitles/file.vtt", { url: PUNK_VTT.replace("abc", "redir") }, BASE);
    assert.strictEqual(redir.status, 502);
    console.log("✓ redirect on a header-bearing subtitle request -> 502, never followed");

    // 7. Cache hits keep the right content type.
    global.fetch = punkflixLikeFetch([]);
    const k = PUNK_VTT.replace("abc", "cache");
    const first = await route("/subtitles/file.vtt", { url: k }, BASE);
    global.fetch = async () => {
      throw new Error("must be served from cache");
    };
    const second = await route("/subtitles/file.vtt", { url: k }, BASE);
    assert.strictEqual(second.status, 200);
    assert.strictEqual(second.headers["Content-Type"], first.headers["Content-Type"]);
    console.log("✓ cache hit: no upstream request, same text/vtt content type");

    // 8. End to end: a SweetFox row's subtitle points at the proxy, and that URL loads.
    resetSweetFoxState();
    const rows = await (async () => {
      const log = console.log;
      console.log = () => {};
      try {
        return await getSweetFoxStreams("671", "movie", 1, 1, null, {
          bypassCache: true,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({
              title: "M",
              quality: { resolution: "3840x1600" },
              stream: { hls: "https://media.punkflix.net/s/a/index.m3u8" },
              subtitles: [{ language: "eng", title: "English", url: PUNK_VTT }],
            }),
          }),
        });
      } finally {
        console.log = log;
      }
    })();
    const playerUrl = formatSubtitleUrl(rows[0].subtitles[0].url, BASE);
    const parsed = new URL(playerUrl);
    global.fetch = punkflixLikeFetch([]);
    const loaded = await route(parsed.pathname, { url: parsed.searchParams.get("url") }, BASE);
    assert.strictEqual(loaded.status, 200);
    assert.strictEqual(loaded.headers["Content-Type"], "text/vtt; charset=utf-8");
    console.log("✓ SweetFox row subtitle -> proxy URL -> 200 WEBVTT");

    console.log("\n🎉 Subtitle host headers offline tests passed\n");
  } finally {
    global.fetch = origFetch;
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
