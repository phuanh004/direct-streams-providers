/**
 * Live pure-HTTP SweetFox niche adapter backed by Punkflix (#12 / #1045).
 *
 * Scope & safety (verified via live netlog/HAR 2026-12-18):
 *   - q.vidgold.vip (VidQueen/VidGold/VidMario) returns empty payloads without a
 *     Turnstile-backed browser session -> NEVER called here.
 *   - punkflix.net/{movie,tv}/...json is a separate, non-Turnstile pure-HTTP JSON API
 *     returning fMP4/CMAF HLS v7 masters (up to 4K 3840x1600) + VTT subtitles.
 *   - HTTP 403/404 responses fail fast and are cached without retrying; transient
 *     errors/timeouts are cached briefly (30s) and logged concisely.
 *   - ZERO eval(), ZERO browser, ZERO challenge/CAPTCHA bypass.
 */

const { TtlCache } = require("../shared/provider-utils");

const SWEETFOX_ORIGIN = "https://sweetfox.st";
const PUNKFLIX_BASE = "https://punkflix.net";
const PUNKFLIX_REFERER_ORIGIN = "https://player.vidqueen.st";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";
const MEDIA_UA = "okhttp/4.12.0";

const HIT_TTL_MS = 5 * 60 * 1000;
const MISS_TTL_MS = 5 * 60 * 1000;
const FORBIDDEN_TTL_MS = 10 * 60 * 1000;
const ERR_TTL_MS = 30 * 1000;
const REQUEST_TIMEOUT_MS = 4000;

const streamCache = new TtlCache(200, HIT_TTL_MS);

function parseQualityFromResolution(qualityObj) {
  const res = qualityObj && typeof qualityObj.resolution === "string" ? qualityObj.resolution : "";
  const m = /(\d{3,4})\s*x\s*(\d{3,4})/i.exec(res);
  if (!m) return "Auto";
  const w = parseInt(m[1], 10);
  const h = parseInt(m[2], 10);
  if (w >= 3200 || h >= 1800) return "4K";
  if (w >= 1800 || h >= 900) return "1080p";
  if (w >= 1200 || h >= 650) return "720p";
  if (w >= 800 || h >= 440) return "480p";
  return h ? `${h}p` : "Auto";
}

async function fetchTimed(url, init, timeoutMs, fetchImpl) {
  const fn = fetchImpl || fetch;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fn(url, Object.assign({}, init || {}, controller ? { signal: controller.signal } : {}));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function mapPunkflixStream(data, normType, season, episode) {
  if (!data || typeof data !== "object") return null;
  const streamObj = data.stream && typeof data.stream === "object" ? data.stream : {};
  const hlsUrl = typeof streamObj.hls === "string" ? streamObj.hls.trim() : "";
  const origUrl = typeof streamObj.original === "string" ? streamObj.original.trim() : "";
  const url = /^https?:\/\//i.test(hlsUrl) ? hlsUrl : /^https?:\/\//i.test(origUrl) ? origUrl : "";
  if (!url) return null;

  const quality = parseQualityFromResolution(data.quality);
  const hdr = data.quality && typeof data.quality.hdr === "string" && data.quality.hdr !== "SDR" ? ` ${data.quality.hdr}` : "";
  const baseTitle =
    normType === "tv"
      ? `${data.series || data.title || "TV"} S${String(season || 1).padStart(2, "0")}E${String(episode || 1).padStart(2, "0")}`
      : data.title || "SweetFox";
  const subtitles = (Array.isArray(data.subtitles) ? data.subtitles : [])
    .filter((sub) => sub && typeof sub.url === "string" && /^https?:\/\//i.test(sub.url))
    .map((sub) => ({
      url: sub.url,
      language: sub.language || sub.title || "Unknown",
      name: sub.title || sub.language || "Unknown",
    }));

  return {
    url,
    quality,
    embedHost: "Punkflix",
    title: `${baseTitle}${hdr}`,
    headers: {
      "User-Agent": MEDIA_UA,
      Referer: PUNKFLIX_REFERER_ORIGIN + "/",
      Origin: PUNKFLIX_REFERER_ORIGIN,
    },
    subtitles,
  };
}

async function getSweetFoxStreams(tmdbId, mediaType = "movie", season = 1, episode = 1, _meta = null, opts = {}) {
  if (!tmdbId) return [];
  const cleanId = String(tmdbId).trim();
  if (!cleanId) return [];
  const normType = mediaType === "series" || mediaType === "tv" ? "tv" : "movie";
  const s = normType === "tv" ? Math.max(1, parseInt(season, 10) || 1) : null;
  const e = normType === "tv" ? Math.max(1, parseInt(episode, 10) || 1) : null;
  const cacheKey = `${normType}:${cleanId}:${s}:${e}`;

  if (!opts.bypassCache) {
    const cached = streamCache.get(cacheKey);
    if (cached) return cached;
  }

  const endpoint =
    normType === "tv"
      ? `${PUNKFLIX_BASE}/tv/${encodeURIComponent(cleanId)}/${s}/${e}.json`
      : `${PUNKFLIX_BASE}/movie/${encodeURIComponent(cleanId)}.json`;

  try {
    const res = await fetchTimed(
      endpoint,
      {
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "application/json",
          Origin: PUNKFLIX_REFERER_ORIGIN,
          Referer: PUNKFLIX_REFERER_ORIGIN + "/",
        },
      },
      opts.timeoutMs || REQUEST_TIMEOUT_MS,
      opts.fetchImpl
    );

    if (!res) {
      if (!opts.bypassCache) streamCache.set(cacheKey, [], ERR_TTL_MS);
      console.warn(`[SweetFox] Punkflix empty response for ${cacheKey}`);
      return [];
    }
    if (res.status === 404) {
      if (!opts.bypassCache) streamCache.set(cacheKey, [], MISS_TTL_MS);
      return [];
    }
    if (res.status === 403) {
      if (!opts.bypassCache) streamCache.set(cacheKey, [], FORBIDDEN_TTL_MS);
      console.warn(`[SweetFox] Punkflix HTTP 403 (fail-fast, no retry) for ${cacheKey}`);
      return [];
    }
    if (!res.ok) {
      if (!opts.bypassCache) streamCache.set(cacheKey, [], ERR_TTL_MS);
      console.warn(`[SweetFox] Punkflix HTTP ${res.status} for ${cacheKey}`);
      return [];
    }

    const data = await res.json();
    const raw = mapPunkflixStream(data, normType, s, e);
    if (!raw) {
      if (!opts.bypassCache) streamCache.set(cacheKey, [], MISS_TTL_MS);
      return [];
    }

    const fmt = opts.formatStream;
    const formatted = typeof fmt === "function" ? fmt("SweetFox", raw, SWEETFOX_ORIGIN) : raw;
    const out = formatted ? [formatted] : [];
    if (!opts.bypassCache) {
      streamCache.set(cacheKey, out, out.length ? HIT_TTL_MS : MISS_TTL_MS);
    }
    if (out.length) {
      console.log(`[SweetFox] ${out.length} stream(s) for ${cacheKey} (${raw.quality})`);
    }
    return out;
  } catch (err) {
    if (!opts.bypassCache) streamCache.set(cacheKey, [], ERR_TTL_MS);
    console.warn(`[SweetFox] Punkflix lookup failed for ${cacheKey}: ${err && err.message ? err.message : err}`);
    return [];
  }
}

module.exports = {
  SWEETFOX_ORIGIN,
  parseQualityFromResolution,
  mapPunkflixStream,
  getSweetFoxStreams,
};
