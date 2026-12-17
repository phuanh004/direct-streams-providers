/**
 * FlyStream playlists rewritten so Stremio's built-in HLS proxy can play them.
 *
 * Stremio's streaming server (Android TV 1.10.4 `assets/server.js`) rewrites every absolute
 * playlist URI as `pathname + url.parse(line).search`. Legacy `url.parse` sets `search` to null
 * when a URI has no query, so a URI like `.../asset/<token>.ts` becomes `.../asset/<token>.tsnull`
 * and 404s. Every FlyStream URI (init map, segments, variant playlists) is absolute and
 * query-less. The same proxy fetches with an https-only agent, so it cannot reach an `http://`
 * origin at all (it does accept self-signed certificates).
 *
 * So Stremio-mode FlyStream rows point at this server's HTTPS listener:
 *
 *   GET https://<host>:<STREMIO_HLS_HTTPS_PORT>/hls/flystream/media.m3u8?u=<FlyStream playlist>
 *
 * The route fetches the allowlisted FlyStream playlist with the Cookie / Referer / User-Agent the
 * Stremio proxy forwards (from the row's proxyHeaders), and returns it with
 *   - media playlists: every absolute URI ending in "?" (FlyStream and its CDN ignore an empty
 *     query; verified 200/206 vs 404 for the "null" suffix),
 *   - master playlists: each allowlisted variant/rendition playlist pointed back at this route,
 *     so its segments are rewritten too.
 * Relative URIs are resolved against the upstream URL first (they would otherwise resolve
 * against this server). Only FlyStream URL shapes are accepted, so the route is not an open proxy.
 * Time and space O(n) in the playlist size.
 */

const {
  FLYSTREAM_VARIANT_RE,
  FLYSTREAM_INDEX_RE,
  VARIANT_BASE_TOKEN,
  VARIANT_PATH,
  AUTO_PATH,
  MAX_AUTO_VARIANTS,
} = require("./hls-variant-playlist");

const MEDIA_PATH = "/hls/flystream/media.m3u8";
const FORWARDED_HEADERS = ["cookie", "referer", "user-agent"];
const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;

function isAllowedPlaylistUrl(u) {
  return typeof u === "string" && (FLYSTREAM_INDEX_RE.test(u) || FLYSTREAM_VARIANT_RE.test(u));
}

function mediaUrl(httpsBase, playlistUrl) {
  return httpsBase + MEDIA_PATH + "?u=" + encodeURIComponent(playlistUrl);
}

/**
 * The https base Stremio-mode rows use: the hostname the client reached us on, with the HTTPS
 * port. null when no HTTPS listener is configured (rows are then left unchanged).
 */
function httpsBaseFrom(baseUrl, httpsPort) {
  const port = parseInt(httpsPort || "", 10);
  if (!(port > 0 && port < 65536) || !baseUrl) return null;
  try {
    const host = new URL(baseUrl).hostname;
    const h = host.indexOf(":") >= 0 ? "[" + host + "]" : host;
    return "https://" + h + ":" + port;
  } catch (_) {
    return null;
  }
}

/**
 * Row URL for Stremio mode. Takes the provider's URL (a FlyStream index.m3u8, or the
 * single-variant master placeholder wrapping a `.ts` variant playlist) and returns the media
 * route URL, or the input unchanged when it is not a FlyStream playlist.
 */
function stremioRowUrl(url, httpsBase) {
  if (!httpsBase || typeof url !== "string") return url;
  const autoPrefix = VARIANT_BASE_TOKEN + AUTO_PATH + "?";
  if (url.indexOf(autoPrefix) === 0) {
    const qs = url.slice(autoPrefix.length);
    const vs = new URLSearchParams(qs).getAll("v");
    if (vs.length >= 2 && vs.length <= MAX_AUTO_VARIANTS && vs.every((u) => FLYSTREAM_INDEX_RE.test(u))) {
      return httpsBase + AUTO_PATH + "?stremio=1&" + qs;
    }
    return url;
  }
  let target = url;
  if (url.indexOf(VARIANT_BASE_TOKEN + VARIANT_PATH + "?") === 0) {
    target = new URLSearchParams(url.slice(url.indexOf("?") + 1)).get("u") || "";
  }
  return isAllowedPlaylistUrl(target) ? mediaUrl(httpsBase, target) : url;
}

function absolute(uri, upstreamUrl) {
  try {
    return new URL(uri, upstreamUrl).href;
  } catch (_) {
    return uri;
  }
}

// Media URI: absolute, with a query so Stremio's `pathname + search` never sees null.
function fixMediaUri(uri, upstreamUrl) {
  const abs = absolute(uri, upstreamUrl);
  return /^https?:\/\//i.test(abs) && abs.indexOf("?") < 0 ? abs + "?" : abs;
}

// Playlist URI inside a master: back through this route when allowlisted, else made query-safe.
function fixPlaylistUri(uri, upstreamUrl, httpsBase) {
  const abs = absolute(uri, upstreamUrl);
  return isAllowedPlaylistUrl(abs) ? mediaUrl(httpsBase, abs) : fixMediaUri(abs, upstreamUrl);
}

/**
 * @param {string} text upstream playlist
 * @param {string} upstreamUrl the URL it was fetched from (base for relative URIs)
 * @param {string} httpsBase this server's https base, for master playlist entries
 * @returns {string} rewritten playlist, "\n" line endings
 */
function rewritePlaylist(text, upstreamUrl, httpsBase) {
  const isMaster = /#EXT-X-STREAM-INF/.test(text);
  const fix = isMaster
    ? (u) => fixPlaylistUri(u, upstreamUrl, httpsBase)
    : (u) => fixMediaUri(u, upstreamUrl);
  const lines = String(text).split(/\r\n|\r|\n/);
  const out = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) out[i] = "";
    else if (line[0] !== "#") out[i] = fix(line);
    // EXT-X-MAP / EXT-X-KEY / EXT-X-MEDIA / EXT-X-I-FRAME-STREAM-INF carry URI="..."
    else out[i] = line.replace(/URI="([^"]+)"/g, (_, u) => 'URI="' + fix(u) + '"');
  }
  return out.join("\n");
}

/**
 * Serves one rewritten playlist.
 * @param {object} query parsed query ({ u })
 * @param {object} reqHeaders incoming request headers (lower-case keys)
 * @param {string} httpsBase this server's https base
 * @param {function} fetchImpl (url, init) => Promise<Response>, bounded by the caller
 * @param {function} [allowFetch] () => { ok, reason }: host budget, spent only for a valid request
 * @returns {Promise<{status: number, body: string}>}
 */
async function serveMediaPlaylist(query, reqHeaders, httpsBase, fetchImpl, allowFetch) {
  const u = typeof query.u === "string" ? query.u : "";
  if (!isAllowedPlaylistUrl(u)) return { status: 400, body: "#EXTM3U\n# invalid playlist url\n" };
  if (!httpsBase) return { status: 503, body: "#EXTM3U\n# https listener not configured\n" };
  if (typeof allowFetch === "function") {
    const spend = allowFetch();
    if (spend && spend.ok === false) return { status: 429, body: "#EXTM3U\n# budget: " + String(spend.reason).replace(/[\r\n]/g, " ") + "\n" };
  }
  const headers = {};
  for (const k of FORWARDED_HEADERS) {
    const v = reqHeaders && reqHeaders[k];
    if (typeof v === "string" && v && !/[\r\n]/.test(v)) headers[k] = v;
  }
  let res;
  try {
    res = await fetchImpl(u, { headers, redirect: "error" });
  } catch (err) {
    console.warn("[StremioHls] upstream fetch failed:", (err && err.message) || err);
    return { status: 502, body: "#EXTM3U\n# upstream fetch failed\n" };
  }
  if (!res || !res.ok) {
    console.warn("[StremioHls] upstream HTTP", res ? res.status : "?", "forwarded:", Object.keys(headers).join(",") || "none");
    return { status: 502, body: "#EXTM3U\n# upstream HTTP " + (res ? res.status : "?") + "\n" };
  }
  const text = (await res.text()).replace(/^\uFEFF/, "");
  if (text.length > MAX_PLAYLIST_BYTES || text.trimStart().indexOf("#EXTM3U") !== 0) {
    return { status: 502, body: "#EXTM3U\n# upstream response is not a playlist\n" };
  }
  return { status: 200, body: rewritePlaylist(text, u, httpsBase) };
}

module.exports = {
  MEDIA_PATH,
  FLYSTREAM_INDEX_RE,
  isAllowedPlaylistUrl,
  mediaUrl,
  httpsBaseFrom,
  stremioRowUrl,
  rewritePlaylist,
  serveMediaPlaylist,
};
