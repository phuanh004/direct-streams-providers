/**
 * SweetFox niche adapter over the Punkflix JSON API (`punkflix.net/{movie,tv}/...json`): one
 * request per title returns one HLS master (fMP4/CMAF, up to 4K) plus VTT subtitles. Pure HTTP;
 * the Turnstile-gated players (q.vidgold.vip, Vidora, VidUp, Cinezo/VidCine) are never called.
 *
 * Upstream politeness: concurrent identical lookups share one request; 403 and 404 are cached and
 * never retried; a 429 pauses every Punkflix lookup for max(10 min, Retry-After); the deadline
 * covers the headers and the JSON body.
 */

const { TtlCache, fetchWithDeadline, makeSingleFlight, qualityFromResolution } = require("../shared/provider-utils");
const { UpstreamCooldown } = require("../shared/upstream-rate-limit");
const { SWEETFOX_LOG } = require("./niche-log-messages");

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
const singleFlight = makeSingleFlight();
const punkflixCooldown = new UpstreamCooldown({ name: "Punkflix", floorMs: 10 * 60 * 1000 });

// "3840x1600" -> "4K" via the shared quality classes; "Auto" when the resolution is missing.
function parseQualityFromResolution(qualityObj) {
  const res = qualityObj && typeof qualityObj.resolution === "string" ? qualityObj.resolution : "";
  const m = /(\d{3,4})\s*x\s*(\d{3,4})/i.exec(res);
  if (!m) return "Auto";
  return qualityFromResolution(parseInt(m[1], 10), parseInt(m[2], 10)) || "Auto";
}

// Pure: Punkflix JSON -> raw stream (prefers `stream.hls`, falls back to `stream.original`).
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

function punkflixEndpoint(normType, id, s, e) {
  return normType === "tv"
    ? `${PUNKFLIX_BASE}/tv/${encodeURIComponent(id)}/${s}/${e}.json`
    : `${PUNKFLIX_BASE}/movie/${encodeURIComponent(id)}.json`;
}

// One upstream lookup. Returns { streams, ttl }; ttl null means "do not cache".
async function lookupPunkflix(cacheKey, endpoint, normType, s, e, opts) {
  if (punkflixCooldown.isActive()) return { streams: [], ttl: null };
  try {
    const res = await fetchWithDeadline(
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
      opts.fetchImpl,
      "Punkflix"
    );

    if (!res) {
      console.warn(SWEETFOX_LOG.emptyResponse(cacheKey));
      return { streams: [], ttl: ERR_TTL_MS };
    }
    if (res.status === 404) return { streams: [], ttl: MISS_TTL_MS };
    if (res.status === 403) {
      console.warn(SWEETFOX_LOG.forbidden(cacheKey));
      return { streams: [], ttl: FORBIDDEN_TTL_MS };
    }
    const wasCooling = punkflixCooldown.isActive();
    if (punkflixCooldown.observe(res)) {
      if (!wasCooling) {
        const retryAfter = res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
        console.warn(SWEETFOX_LOG.rateLimited(retryAfter, punkflixCooldown.remainingMs()));
      }
      return { streams: [], ttl: null };
    }
    if (!res.ok) {
      console.warn(SWEETFOX_LOG.httpError(res.status, cacheKey));
      return { streams: [], ttl: ERR_TTL_MS };
    }

    const raw = mapPunkflixStream(await res.json(), normType, s, e);
    if (!raw) return { streams: [], ttl: MISS_TTL_MS };

    const fmt = opts.formatStream;
    const formatted = typeof fmt === "function" ? fmt("SweetFox", raw, SWEETFOX_ORIGIN) : raw;
    const streams = formatted ? [formatted] : [];
    if (streams.length) console.log(SWEETFOX_LOG.streamsFound(streams.length, cacheKey, raw.quality));
    return { streams, ttl: streams.length ? HIT_TTL_MS : MISS_TTL_MS };
  } catch (err) {
    console.warn(SWEETFOX_LOG.lookupFailed(cacheKey, err));
    return { streams: [], ttl: ERR_TTL_MS };
  }
}

/**
 * @returns {Promise<Array>} at most one formatted row; [] on miss, error, cooldown or bad id.
 * opts: { fetchImpl, timeoutMs, formatStream, bypassCache } (bypassCache also skips sharing).
 */
async function getSweetFoxStreams(tmdbId, mediaType = "movie", season = 1, episode = 1, _meta = null, opts = {}) {
  if (!tmdbId) return [];
  const cleanId = String(tmdbId).trim();
  if (!cleanId) return [];
  const o = opts || {};
  const normType = mediaType === "series" || mediaType === "tv" ? "tv" : "movie";
  const s = normType === "tv" ? Math.max(1, parseInt(season, 10) || 1) : null;
  const e = normType === "tv" ? Math.max(1, parseInt(episode, 10) || 1) : null;
  const cacheKey = `${normType}:${cleanId}:${s}:${e}`;
  const endpoint = punkflixEndpoint(normType, cleanId, s, e);

  if (o.bypassCache) return (await lookupPunkflix(cacheKey, endpoint, normType, s, e, o)).streams;

  const cached = streamCache.get(cacheKey);
  if (cached) return cached;
  return singleFlight(cacheKey, async () => {
    const { streams, ttl } = await lookupPunkflix(cacheKey, endpoint, normType, s, e, o);
    if (ttl !== null) streamCache.set(cacheKey, streams, ttl);
    return streams;
  });
}

// Clears cache and cooldown (tests).
function resetSweetFoxState() {
  streamCache.deleteWhere(() => true);
  punkflixCooldown.reset();
}

module.exports = {
  SWEETFOX_ORIGIN,
  PUNKFLIX_REFERER_ORIGIN,
  parseQualityFromResolution,
  mapPunkflixStream,
  getSweetFoxStreams,
  isPunkflixRateLimited: () => punkflixCooldown.isActive(),
  resetSweetFoxState,
};
