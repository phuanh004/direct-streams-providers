/**
 * Single-variant HLS master playlists served by the add-on server.
 *
 * FlyStream names its variant playlists like MPEG-TS files (`.../asset/<token>.ts`). Players infer
 * the stream type from the URL, treat such a URL as a progressive TS file and fail
 * (ExoPlayer: UnrecognizedInputFormatException) before falling back to sniffing. So a variant row
 * points at a tiny master on this server instead:
 *
 *   GET /hls/flystream/variant.m3u8?u=<variant url>&b=<bandwidth>&r=<WxH>
 *   -> #EXTM3U / #EXT-X-STREAM-INF:BANDWIDTH=..,RESOLUTION=.. / <variant url>
 *
 * The player then loads the variant playlist and its segments straight from the site with the
 * stream's proxy headers. The server only echoes ~150 bytes and never fetches anything, and it
 * accepts exactly the observed FlyStream variant URL shape (endpoint allowlist, no CR/LF), so the
 * route cannot be pointed at other hosts or used to inject playlist lines.
 *
 * Variant rows are built with a base-URL placeholder (the provider does not know the host the
 * client used); the router swaps in its own base URL per response.
 */

const VARIANT_BASE_TOKEN = "dsp-variant-base:";
const VARIANT_PATH = "/hls/flystream/variant.m3u8";
const AUTO_PATH = "/hls/flystream/auto.m3u8";
const MAX_AUTO_VARIANTS = 6;
const FLYSTREAM_VARIANT_RE = /^https:\/\/flystream\.net\/source-hls\/[0-9a-f]{32}\/asset\/[A-Za-z0-9_-]{8,2048}\.ts$/;
// Master or media playlist as the FlyStream API returns it (`index.m3u8?cv=...`, `?dseg=1`).
const FLYSTREAM_INDEX_RE = /^https:\/\/flystream\.net\/source-hls\/[0-9a-f]{32}\/index\.m3u8\?[A-Za-z0-9_=&.-]{1,1024}$/;

// Estimated bandwidth & nominal resolution per quality class for synthesized Auto masters
// (FlyStream does not report bitrates for separate single-quality sources).
const QUALITY_PROFILES = {
  "4K": { bandwidth: 16000000, resolution: "3840x2160" },
  "1440p": { bandwidth: 9000000, resolution: "2560x1440" },
  "1080p": { bandwidth: 5000000, resolution: "1920x1080" },
  "720p": { bandwidth: 2500000, resolution: "1280x720" },
  "480p": { bandwidth: 1200000, resolution: "854x480" },
  "360p": { bandwidth: 700000, resolution: "640x360" },
};

function buildVariantUrl(variantUrl, bandwidth, width, height) {
  let qs = "u=" + encodeURIComponent(variantUrl) + "&b=" + (bandwidth > 0 ? Math.floor(bandwidth) : 1);
  if (width > 0 && height > 0) qs += "&r=" + width + "x" + height;
  return VARIANT_BASE_TOKEN + VARIANT_PATH + "?" + qs;
}

/**
 * Builds a placeholder URL for a synthesized multi-quality Auto master playlist.
 * Pure ECMAScript (QuickJS/Hermes safe).
 *
 * @param {Array<{url: string, quality?: string, bandwidth?: number, resolution?: string}>} entries
 * @returns {string|null} placeholder URL or null when fewer than 2 valid entries exist
 */
function buildAutoUrl(entries) {
  if (!Array.isArray(entries)) return null;
  const picked = [];
  const seen = new Set();
  for (let i = 0; i < entries.length && picked.length < MAX_AUTO_VARIANTS; i++) {
    const e = entries[i];
    if (!e || typeof e.url !== "string" || !FLYSTREAM_INDEX_RE.test(e.url) || seen.has(e.url)) continue;
    seen.add(e.url);
    const prof = e.quality && Object.prototype.hasOwnProperty.call(QUALITY_PROFILES, e.quality) ? QUALITY_PROFILES[e.quality] : null;
    const bw = e.bandwidth > 0 ? Math.floor(e.bandwidth) : prof ? prof.bandwidth : 1;
    const res = typeof e.resolution === "string" && /^\d{2,5}x\d{2,5}$/.test(e.resolution)
      ? e.resolution
      : prof ? prof.resolution : "";
    picked.push({ url: e.url, bandwidth: bw, resolution: res });
  }
  if (picked.length < 2) return null;
  const includeRes = picked.some((p) => !!p.resolution);
  const parts = [];
  for (let i = 0; i < picked.length; i++) {
    const p = picked[i];
    parts.push("v=" + encodeURIComponent(p.url));
    parts.push("b=" + p.bandwidth);
    if (includeRes) parts.push("r=" + p.resolution);
  }
  return VARIANT_BASE_TOKEN + AUTO_PATH + "?" + parts.join("&");
}

// Swaps the placeholder for the server's base URL. O(1) per stream.
function resolveVariantUrl(url, baseUrl) {
  if (typeof url !== "string" || url.indexOf(VARIANT_BASE_TOKEN) !== 0) return url;
  return (baseUrl || "").replace(/\/+$/, "") + url.slice(VARIANT_BASE_TOKEN.length);
}

/**
 * @param {object} query parsed query string ({ u, b, r })
 * @returns {{status: number, body: string}} playlist, or 400 when anything is off
 */
function renderVariantPlaylist(query) {
  const u = typeof query.u === "string" ? query.u : "";
  const b = typeof query.b === "string" ? query.b : "";
  const r = typeof query.r === "string" ? query.r : "";
  if (!FLYSTREAM_VARIANT_RE.test(u) || !/^\d{1,10}$/.test(b) || (r && !/^\d{2,5}x\d{2,5}$/.test(r))) {
    return { status: 400, body: "#EXTM3U\n# invalid variant\n" };
  }
  const inf = "#EXT-X-STREAM-INF:BANDWIDTH=" + b + (r ? ",RESOLUTION=" + r : "");
  return { status: 200, body: "#EXTM3U\n#EXT-X-VERSION:4\n" + inf + "\n" + u + "\n" };
}

/**
 * Renders a synthesized adaptive HLS master playlist from 2..6 allowlisted FlyStream media
 * playlists. Makes zero upstream requests; strict allowlist and digits-only attributes prevent
 * open-proxy use and playlist injection.
 *
 * @param {object} query parsed query ({ v: string[], b?: string[], r?: string[] })
 * @param {function} [rewriteVariantUri] optional (url) => string (used by Stremio HTTPS mode)
 * @returns {{status: number, body: string}}
 */
function renderAutoPlaylist(query, rewriteVariantUri) {
  const bad = { status: 400, body: "#EXTM3U\n# invalid auto master\n" };
  const vs = query && Array.isArray(query.v) ? query.v : [];
  if (vs.length < 2 || vs.length > MAX_AUTO_VARIANTS) return bad;

  const seen = new Set();
  for (let i = 0; i < vs.length; i++) {
    const u = vs[i];
    if (typeof u !== "string" || !FLYSTREAM_INDEX_RE.test(u) || seen.has(u)) return bad;
    seen.add(u);
  }

  let bs = null;
  if (query.b !== undefined) {
    if (!Array.isArray(query.b) || query.b.length !== vs.length) return bad;
    for (let i = 0; i < query.b.length; i++) {
      if (typeof query.b[i] !== "string" || !/^\d{1,10}$/.test(query.b[i])) return bad;
    }
    bs = query.b;
  }

  let rs = null;
  if (query.r !== undefined) {
    if (!Array.isArray(query.r) || query.r.length !== vs.length) return bad;
    for (let i = 0; i < query.r.length; i++) {
      if (typeof query.r[i] !== "string" || (query.r[i] && !/^\d{2,5}x\d{2,5}$/.test(query.r[i]))) return bad;
    }
    rs = query.r;
  }

  const lines = ["#EXTM3U", "#EXT-X-VERSION:4"];
  for (let i = 0; i < vs.length; i++) {
    const bw = bs ? bs[i] : "1";
    const res = rs && rs[i] ? ",RESOLUTION=" + rs[i] : "";
    const outUri = typeof rewriteVariantUri === "function" ? rewriteVariantUri(vs[i]) : vs[i];
    lines.push("#EXT-X-STREAM-INF:BANDWIDTH=" + bw + res);
    lines.push(outUri);
  }
  return { status: 200, body: lines.join("\n") + "\n" };
}

module.exports = {
  VARIANT_BASE_TOKEN,
  VARIANT_PATH,
  AUTO_PATH,
  MAX_AUTO_VARIANTS,
  FLYSTREAM_VARIANT_RE,
  FLYSTREAM_INDEX_RE,
  QUALITY_PROFILES,
  buildVariantUrl,
  buildAutoUrl,
  resolveVariantUrl,
  renderVariantPlaylist,
  renderAutoPlaylist,
};
