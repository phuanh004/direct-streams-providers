/**
 * Offline tests for the Stremio-safe FlyStream playlist route (no network).
 * Covers the URI rewrite (media + master), the URL allowlist, header forwarding, the row URL
 * mapping and the router's /stremio mode + LAN gate. Run: node test-stremio-hls-offline.js
 */
const assert = require("assert");
const path = require("path");
const url = require("url");

process.env.STREMIO_HLS_HTTPS_PORT = "7443";
process.env.PROVIDER_DEADLINE_MS = "300";

const H = "ab".repeat(16);
const INDEX = `https://flystream.net/source-hls/${H}/index.m3u8?cv=Tok_en-123`;
const ASSET = (t) => `https://flystream.net/source-hls/${H}/asset/${t.repeat(12)}.ts`;
const CDN = (t) => `https://cdn.example.org/source-hls/${H}/asset/${t.repeat(12)}.ts`;
const BASE = "https://172.16.0.5:7443";

const m = require("./src/shared/hls-stremio-proxy-safe-playlist");
const { buildVariantUrl } = require("./src/shared/hls-variant-playlist");

// Stremio's rewriter does `pathname + url.parse(line).search`; this replays it on our output.
function stremioRewrite(line) {
  const p = url.parse(line);
  return p.pathname + p.search;
}
const uris = (text) =>
  text.split("\n").filter((l) => l && l[0] !== "#").concat(Array.from(text.matchAll(/URI="([^"]+)"/g), (x) => x[1]));

// 1. Media playlist: every absolute query-less URI gets "?", count preserved, relative resolved.
{
  const media = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    `#EXT-X-MAP:URI="${ASSET("I")}"`,
    "#EXTINF:6.006,",
    CDN("A"),
    "#EXTINF:6.006,",
    CDN("B") + "?keep=1",
    "#EXTINF:6.006,",
    "rel/seg3.ts",
    "#EXT-X-ENDLIST",
    "",
  ].join("\r\n");
  const out = m.rewritePlaylist(media, ASSET("V"), BASE);
  const u = uris(out);
  assert.strictEqual(u.length, 4);
  assert.ok(u.every((x) => /^https:\/\//.test(x) && x.includes("?")), out);
  assert.ok(u.every((x) => !stremioRewrite(x).endsWith("null")), "no url.parse null suffix");
  assert.ok(out.includes(CDN("B") + "?keep=1\n"), "existing query untouched");
  assert.ok(out.includes(`https://flystream.net/source-hls/${H}/asset/rel/seg3.ts?`), "relative resolved upstream");
  assert.ok(!/\r/.test(out));
}

// 2. Master playlist: allowlisted variants go back through the media route; others made query-safe.
{
  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=3840x2160",
    ASSET("V"),
    "#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360",
    CDN("W"),
    "",
  ].join("\n");
  const out = m.rewritePlaylist(master, INDEX, BASE);
  assert.ok(out.includes(BASE + m.MEDIA_PATH + "?u=" + encodeURIComponent(ASSET("V"))));
  assert.ok(out.includes(CDN("W") + "?"));
}

// 3. Allowlist: only FlyStream playlist shapes, no CR/LF, no other hosts.
for (const bad of [
  "https://evil.example/source-hls/" + H + "/index.m3u8?cv=x",
  INDEX + "\r\n#EXT",
  "http://flystream.net/source-hls/" + H + "/index.m3u8?cv=x",
  "https://flystream.net/source-hls/" + H + "/index.m3u8",
  CDN("A"),
])
  assert.strictEqual(m.isAllowedPlaylistUrl(bad), false, bad);
assert.ok(m.isAllowedPlaylistUrl(INDEX) && m.isAllowedPlaylistUrl(ASSET("V")));

// 4. Row URLs: direct index and variant placeholder map to the media route; others unchanged.
assert.strictEqual(m.httpsBaseFrom("http://172.16.0.5:7070", "7443"), BASE);
assert.strictEqual(m.httpsBaseFrom("http://172.16.0.5:7070", ""), null);
assert.strictEqual(m.stremioRowUrl(INDEX, BASE), BASE + m.MEDIA_PATH + "?u=" + encodeURIComponent(INDEX));
assert.strictEqual(
  m.stremioRowUrl(buildVariantUrl(ASSET("V"), 5e6, 1920, 1080), BASE),
  BASE + m.MEDIA_PATH + "?u=" + encodeURIComponent(ASSET("V"))
);
assert.strictEqual(m.stremioRowUrl("https://other/x.mp4", BASE), "https://other/x.mp4");
assert.strictEqual(m.stremioRowUrl(INDEX, null), INDEX);

(async () => {
  // 5. serveMediaPlaylist: forwards only cookie/referer/user-agent, maps failures to 4xx/5xx.
  let seen = null;
  const okFetch = async (u, init) => {
    seen = { u, init };
    return { ok: true, status: 200, text: async () => "﻿#EXTM3U\n#EXTINF:6,\n" + CDN("A") + "\n" };
  };
  const hdrs = { cookie: "c=1", referer: "https://flystream.net/", "user-agent": "UA", authorization: "x", host: "h" };
  let r = await m.serveMediaPlaylist({ u: INDEX }, hdrs, BASE, okFetch);
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.includes(CDN("A") + "?"));
  assert.deepStrictEqual(Object.keys(seen.init.headers).sort(), ["cookie", "referer", "user-agent"]);
  assert.strictEqual((await m.serveMediaPlaylist({ u: CDN("A") }, hdrs, BASE, okFetch)).status, 400);
  assert.strictEqual((await m.serveMediaPlaylist({ u: INDEX }, hdrs, null, okFetch)).status, 503);
  r = await m.serveMediaPlaylist({ u: INDEX }, {}, BASE, async () => ({ ok: false, status: 403 }));
  assert.strictEqual(r.status, 502);
  r = await m.serveMediaPlaylist({ u: INDEX }, {}, BASE, async () => ({ ok: true, status: 200, text: async () => "<html>" }));
  assert.strictEqual(r.status, 502);
  r = await m.serveMediaPlaylist({ u: INDEX }, {}, BASE, async () => {
    throw new Error("down");
  });
  assert.strictEqual(r.status, 502);

  // 6. Router: /stremio mode rewrites only FlyStream rows; root rows stay as before; route is LAN-only.
  const stub = (rel, exp) => {
    const p = require.resolve(path.join(__dirname, rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports: exp };
  };
  stub("src/movy/index.js", { getStreams: async () => [{ name: "movy", url: CDN("M"), subtitles: [] }], fetchSubtitles: async () => [] });
  stub("src/7movies/index.js", { getStreams: async () => [] });
  stub("src/flystream/index.js", {
    getStreamResult: async () => ({
      streams: [
        { name: "fly", url: INDEX, headers: { Cookie: "c" } },
        { name: "fly-v", url: buildVariantUrl(ASSET("V"), 5e6, 1920, 1080), headers: {} },
      ],
    }),
  });
  stub("src/stremio/id-resolver.js", { resolveTmdbId: async () => "823464" });
  const { route } = require("./src/stremio/router");
  const base = "http://172.16.0.5:7070";

  const man = JSON.parse((await route("/stremio/manifest.json", {}, base)).body);
  assert.strictEqual(man.id, "community.directstreamsproviders.stremio");

  const st = JSON.parse((await route("/stremio/stream/movie/tt14539740.json", {}, base)).body).streams;
  assert.strictEqual(st[0].url, CDN("M"), "non-FlyStream row untouched");
  assert.strictEqual(st[1].url, BASE + m.MEDIA_PATH + "?u=" + encodeURIComponent(INDEX));
  assert.strictEqual(st[2].url, BASE + m.MEDIA_PATH + "?u=" + encodeURIComponent(ASSET("V")));
  assert.ok(st[1].behaviorHints.notWebReady && st[1].behaviorHints.proxyHeaders.request.Cookie === "c");

  const root = JSON.parse((await route("/stream/movie/tt14539740.json", {}, base)).body).streams;
  assert.strictEqual(root[1].url, INDEX, "root mode unchanged");
  assert.ok(root[2].url.startsWith(base + "/hls/flystream/variant.m3u8?"), "root variant row unchanged");

  const lan = await route(m.MEDIA_PATH, { u: "x" }, "https://172.16.0.5:7443", { clientAddress: "203.0.113.9" });
  assert.strictEqual(lan.status, 403, "media route refuses non-LAN clients");
  const bad = await route(m.MEDIA_PATH, { u: "x" }, "https://172.16.0.5:7443", { clientAddress: "172.16.0.9", headers: {} });
  assert.strictEqual(bad.status, 400);

  console.log("stremio-hls offline: all passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
