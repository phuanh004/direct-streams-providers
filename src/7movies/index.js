/**
 * 7Movies provider for Nuvio.
 *
 * 7movies.ac is a TMDB-keyed front end: /movie/{tmdbId}/watch and
 * /tv/{tmdbId}/watch. Its watch page offers several embed players;
 * this provider resolves the VidLink upstream (one of the site's own
 * player sources) through VidLink's JSON API, which returns direct
 * mp4/HLS links plus captions — exactly what Nuvio plays.
 *
 * Flow: enc-dec.app encrypts the TMDB id -> vidlink.pro/api/b/...
 * No search step is needed because Nuvio hands us the TMDB id.
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";
const MEDIA_UA = "okhttp/4.12.0";

const {
  sortByQuality,
  fetchWithTimeout,
  TtlCache,
  normalizeMediaType,
  safeSleep,
  qualityRank,
  allSettled,
} = require("../shared/provider-utils");
const { parseMasterPlaylist } = require("../shared/hls-master-playlist-parser");
const { parseRetryAfterMs } = require("../shared/upstream-rate-limit");

const VIDLINK_API = "https://vidlink.pro/api/b";
const ENC_API = "https://enc-dec.app/api/enc-vidlink";
const SEVENMOVIES_ORIGIN = "https://7movies.ac";
const DOWNLOAD_FALLBACK_MAX = 3;
const DOWNLOAD_TIMEOUT_MS = 5000;
const MIN_STREAM_BYTES = 150 * 1024 * 1024;

const VIDLINK_HEADERS = {
  "User-Agent": UA,
  Referer: "https://vidlink.pro/",
  Origin: "https://vidlink.pro",
};

const LANG_CODES = {
  english: "en",
  spanish: "es",
  french: "fr",
  german: "de",
  italian: "it",
  portuguese: "pt",
  russian: "ru",
  japanese: "ja",
  korean: "ko",
  chinese: "zh",
  hindi: "hi",
  arabic: "ar",
  vietnamese: "vi",
  indonesian: "id",
  filipino: "tl",
  turkish: "tr",
  polish: "pl",
  dutch: "nl",
  swedish: "sv",
  thai: "th",
};

// Bounded LRU caches with TTL: a repeat lookup costs O(1) instead of 2-3 network round trips.
const MAX_CACHE_SIZE = 100;
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes (well inside CDN signature window)
// A title with no sources is remembered briefly so a retrying client does not re-run the chain.
const EMPTY_TTL_MS = 2 * 60 * 1000;
const UNCERTAIN_EMPTY_TTL_MS = 30 * 1000;
const REQUEST_TIMEOUT_MS = 4000;
const encCache = new TtlCache(MAX_CACHE_SIZE, 6 * 60 * 60 * 1000);
const streamCache = new TtlCache(MAX_CACHE_SIZE, CACHE_TTL_MS);

function sleep(ms) {
  return safeSleep(ms);
}

const RETRYABLE_STATUS = { 429: true, 492: true, 503: true };

// Resilient HTTP fetcher with exponential backoff & jitter for 429/492/503 and network errors.
// Any other HTTP status (404 for a missing title, 400, 403) fails at once: the old loop threw
// inside its own try and so retried every 404 twice, adding ~1.8 s of sleeps to each miss.
async function fetchWithRetry(url, headers, retries = 2, baseDelay = 600) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    try {
      res = await fetchWithTimeout(url, { headers: headers || {} }, REQUEST_TIMEOUT_MS, "7Movies fetch");
    } catch (err) {
      if (attempt >= retries) throw err;
      await sleep(baseDelay * Math.pow(2, attempt) + Math.random() * 200);
      continue;
    }
    if (res.ok) return res;

    // Handle HTTP 429, 492 (Too Many Requests / CDN rate limit), or 503
    if (RETRYABLE_STATUS[res.status] && attempt < retries) {
      const retryAfter = res.headers && typeof res.headers.get === "function"
        ? res.headers.get("retry-after")
        : null;
      const delayMs = retryAfter
        ? Math.min(parseRetryAfterMs(retryAfter) || baseDelay, 4000)
        : baseDelay * Math.pow(2, attempt) + Math.random() * 200;
      await sleep(delayMs);
      continue;
    }
    throw new Error("HTTP " + res.status + " for " + url);
  }
}

async function fetchJson(url, headers) {
  const res = await fetchWithRetry(url, headers);
  return await res.json();
}

async function fetchText(url, headers) {
  const res = await fetchWithRetry(url, headers);
  return await res.text();
}

function qualityLabel(key) {
  const n = parseInt(key, 10);
  if (!isNaN(n)) {
    if (n >= 2160) return "4K";
    if (n >= 1440) return "1440p";
    if (n >= 1080) return "1080p";
    if (n >= 720) return "720p";
    if (n >= 480) return "480p";
    if (n >= 360) return "360p";
    return n + "p";
  }
  const s = String(key || "").toLowerCase();
  if (s.includes("2160") || s.includes("4k")) return "4K";
  if (s.includes("1080")) return "1080p";
  if (s.includes("720")) return "720p";
  if (s.includes("480")) return "480p";
  if (s.includes("360")) return "360p";
  return "Unknown";
}

function mapSubtitles(captions) {
  if (!Array.isArray(captions)) return [];
  const out = [];
  const seenUrls = new Set();

  for (const c of captions) {
    if (!c || !c.url || seenUrls.has(c.url)) continue;
    seenUrls.add(c.url);

    const name = c.language || c.label || c.name || "Unknown";
    const code =
      LANG_CODES[String(name).trim().toLowerCase()] ||
      (String(name).length === 2 ? String(name).toLowerCase() : "und");

    out.push({
      url: c.url,
      language: code,
      name: String(name),
      headers: { "User-Agent": MEDIA_UA },
    });
  }
  return out;
}

function playbackHeaders(qualityData, streamData) {
  const src = Object.assign(
    {},
    (streamData && streamData.headers) || {},
    (qualityData && qualityData.headers) || {}
  );
  // Default to native media client User-Agent. Nuvio TV's default OkHttpDataSource
  // sets a browser Mozilla/5.0 UA, which triggers HTTP 428 Precondition Required
  // on Tengine/Nginx CDNs (bcdn.hakunaymatata.com) due to missing browser bot cookies.
  const h = {
    "User-Agent": MEDIA_UA,
  };
  for (const k of Object.keys(src)) {
    const val = src[k];
    if (val) {
      if (k.toLowerCase() === "referer") h["Referer"] = val;
      else if (k.toLowerCase() === "origin") h["Origin"] = val;
      else if (k.toLowerCase() === "user-agent") {
        h["User-Agent"] = val.includes("Mozilla") ? MEDIA_UA : val;
      }
      else h[k] = val;
    }
  }
  return h;
}

// Expands an HLS master playlist into one stream per variant (parser: shared/hls-master-playlist-parser.js).
async function expandPlaylist(playlistUrl, headers, subtitles, title) {
  try {
    const text = await fetchText(playlistUrl, headers);
    const parsed = parseMasterPlaylist(text, playlistUrl);
    const variants = [];

    for (let i = 0; i < parsed.length; i++) {
      const resolvedUrl = parsed[i].url;
      const q = parsed[i].height ? qualityLabel(String(parsed[i].height)) : "Auto";

      variants.push({
        name: "7Movies - " + q,
        title: title,
        url: resolvedUrl,
        quality: q,
        headers: headers,
        behaviorHints: {
          notWebReady: true,
          proxyHeaders: {
            request: headers,
          },
        },
        subtitles: subtitles,
      });
    }

    if (!variants.length) throw new Error("no variants");
    return variants;
  } catch (e) {
    return [
      {
        name: "7Movies - Auto",
        title: title,
        url: playlistUrl,
        quality: "Auto",
        headers: headers,
        behaviorHints: {
          notWebReady: true,
          proxyHeaders: {
            request: headers,
          },
        },
        subtitles: subtitles,
      },
    ];
  }
}

// Pure: picks up to `maxCount` distinct-quality rows from 7movies.ac /api/downloads,
// preferring English-compatible audio and stream-friendly file sizes per quality tier.
function selectDownloadRows(rows, maxCount) {
  const limit = maxCount || DOWNLOAD_FALLBACK_MAX;
  if (!Array.isArray(rows) || !rows.length) return [];
  const valid = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r !== "object") continue;
    if (typeof r.token !== "string" || !r.token.trim() || !r.quality) continue;
    valid.push(r);
  }
  if (!valid.length) return [];

  const isEnglishFriendly = (r) => {
    if (!Array.isArray(r.languages) || !r.languages.length) return true;
    for (let i = 0; i < r.languages.length; i++) {
      const l = String(r.languages[i] || "").trim().toLowerCase();
      if (l === "en" || l.includes("english")) return true;
    }
    return false;
  };
  const enRows = valid.filter(isEnglishFriendly);
  const pool = enRows.length ? enRows : valid;

  const byQuality = new Map();
  const betterForStream = (candidate, current) => {
    const cb = Number(candidate.bytes) || 0;
    const kb = Number(current.bytes) || 0;
    const cOk = cb >= MIN_STREAM_BYTES;
    const kOk = kb >= MIN_STREAM_BYTES;
    if (cOk !== kOk) return cOk;
    if (cb > 0 && kb > 0) return cb < kb;
    return cb > 0 && kb <= 0;
  };

  for (let i = 0; i < pool.length; i++) {
    const r = pool[i];
    const q = qualityLabel(r.quality);
    const prev = byQuality.get(q);
    if (!prev || betterForStream(r, prev)) byQuality.set(q, r);
  }

  return Array.from(byQuality.entries())
    .sort((a, b) => qualityRank(b[0]) - qualityRank(a[0]))
    .slice(0, limit)
    .map((entry) => ({ quality: entry[0], row: entry[1] }));
}

function fileContainerLabel(filename) {
  const s = String(filename || "").toLowerCase();
  if (/\.mp4(\?|$)/.test(s)) return "MP4";
  if (/\.mkv(\?|$)/.test(s)) return "MKV";
  return "Direct";
}

// Fallback for titles missing on VidLink (issue #4, e.g. Raya TMDB 527774).
// Uses 7movies.ac's open JSON downloads API (pure fetch, QuickJS/Hermes safe).
async function fetch7MoviesDownloadsFallback(cleanId, normType, season, episode) {
  const referer = SEVENMOVIES_ORIGIN + "/" + normType + "/" + cleanId + "/watch";
  const headers = {
    "User-Agent": UA,
    Referer: referer,
    Accept: "application/json",
  };
  let qs = "type=" + normType + "&id=" + encodeURIComponent(cleanId);
  if (normType === "tv") {
    qs += "&season=" + (season || 1) + "&episode=" + (episode || 1);
  }

  let listRes;
  try {
    listRes = await fetchWithTimeout(
      SEVENMOVIES_ORIGIN + "/api/downloads?" + qs,
      { headers: headers },
      DOWNLOAD_TIMEOUT_MS,
      "7Movies downloads"
    );
  } catch (_) {
    return { streams: [], uncertain: true };
  }
  if (listRes.status === 429 || listRes.status >= 500) {
    return { streams: [], uncertain: true };
  }
  if (!listRes.ok) {
    return { streams: [], uncertain: false };
  }

  let listJson;
  try {
    listJson = await listRes.json();
  } catch (_) {
    return { streams: [], uncertain: true };
  }

  const picks = selectDownloadRows(listJson && listJson.rows, DOWNLOAD_FALLBACK_MAX);
  if (!picks.length) return { streams: [], uncertain: false };

  const titlePrefix =
    normType === "tv"
      ? "S" + String(season || 1).padStart(2, "0") + "E" + String(episode || 1).padStart(2, "0")
      : "Movie";
  const streams = [];
  let uncertain = false;

  const resolveOnePick = async (pick) => {
    const q = pick.quality;
    const row = pick.row;
    let fileRes;
    try {
      fileRes = await fetchWithTimeout(
        SEVENMOVIES_ORIGIN + "/api/downloads/file?t=" + encodeURIComponent(row.token),
        { headers: headers },
        DOWNLOAD_TIMEOUT_MS,
        "7Movies download file"
      );
    } catch (_) {
      return { uncertain: true };
    }
    if (fileRes.status === 429) {
      return { uncertain: true, rateLimited: true };
    }
    if (!fileRes.ok) return {};

    let fileJson;
    try {
      fileJson = await fileRes.json();
    } catch (_) {
      return {};
    }
    const resolvedUrl = fileJson && typeof fileJson.url === "string" ? fileJson.url.trim() : "";
    if (!/^https?:\/\//i.test(resolvedUrl)) return {};

    const ext = fileContainerLabel(row.file);
    const streamObj = {
      name: "7Movies Direct - " + q,
      title: titlePrefix + " - " + q + " " + ext + (row.size ? " (" + row.size + ")" : ""),
      url: resolvedUrl,
      quality: q,
      headers: { "User-Agent": MEDIA_UA },
      behaviorHints: {
        notWebReady: true,
        proxyHeaders: {
          request: { "User-Agent": MEDIA_UA },
        },
      },
      subtitles: [],
    };
    if (row.size) streamObj.size = row.size;
    return { stream: streamObj };
  };

  // On async runtimes (Node / Workers), resolve the <=3 picked download tokens concurrently so
  // worst-case latency is 1x DOWNLOAD_TIMEOUT_MS instead of 3x (which pushed past the 9 s router
  // deadline). On sync QuickJS (no setTimeout), keep sequential so a 429 stops immediately.
  if (typeof setTimeout === "function") {
    const settled = await allSettled(picks.map(resolveOnePick));
    for (let i = 0; i < settled.length; i++) {
      const r = settled[i].status === "fulfilled" && settled[i].value ? settled[i].value : { uncertain: true };
      if (r.uncertain) uncertain = true;
      if (r.stream) streams.push(r.stream);
    }
  } else {
    for (let i = 0; i < picks.length; i++) {
      const r = await resolveOnePick(picks[i]);
      if (r.uncertain) uncertain = true;
      if (r.rateLimited) break;
      if (r.stream) streams.push(r.stream);
    }
  }

  return { streams: streams, uncertain: uncertain };
}

async function getStreams(tmdbId, mediaType, season, episode) {
  try {
    if (!tmdbId) return [];
    const cleanId = String(tmdbId).trim();
    if (!cleanId) return [];

    const normType = normalizeMediaType(mediaType);
    const s = normType === "tv" ? Math.max(1, parseInt(season, 10) || 1) : null;
    const ep = normType === "tv" ? Math.max(1, parseInt(episode, 10) || 1) : null;
    const cacheKey = normType === "tv" ? `${cleanId}:${s}:${ep}` : cleanId;

    // Fast-path: check in-memory cache O(1) (an empty array is a remembered miss)
    const cached = streamCache.get(cacheKey);
    if (cached) return cached;

    // Step 1: Encrypt TMDB id with O(1) caching
    let encHash = encCache.get(cleanId);
    if (!encHash) {
      const enc = await fetchJson(ENC_API + "?text=" + encodeURIComponent(cleanId), {
        "User-Agent": UA,
      });
      if (!enc || !enc.result) return [];
      encHash = enc.result;
      encCache.set(cleanId, encHash);
    }

    // Step 2: Query upstream VidLink JSON API
    const apiUrl = normType === "tv"
      ? `${VIDLINK_API}/tv/${encHash}/${s}/${ep}`
      : `${VIDLINK_API}/movie/${encHash}`;

    let data = null;
    let vidlinkMissing = false;
    try {
      data = await fetchJson(apiUrl, VIDLINK_HEADERS);
    } catch (e) {
      if (/^HTTP 404\b/.test(e.message || "")) {
        vidlinkMissing = true;
      } else {
        // A definitive non-404 HTTP answer (e.g. 400/403) is remembered briefly;
        // timeouts and network errors are not, so the next request tries again.
        if (/^HTTP \d+/.test(e.message || "")) streamCache.set(cacheKey, [], EMPTY_TTL_MS);
        throw e;
      }
    }
    if (vidlinkMissing || !data || !data.stream) {
      const fb = await fetch7MoviesDownloadsFallback(cleanId, normType, s, ep);
      if (fb.streams.length) {
        sortByQuality(fb.streams);
        streamCache.set(cacheKey, fb.streams, CACHE_TTL_MS);
        return fb.streams;
      }
      if (fb.uncertain) {
        console.warn("[7Movies] downloads fallback returned 0 streams (uncertain) for " + cacheKey);
      }
      streamCache.set(cacheKey, [], fb.uncertain ? UNCERTAIN_EMPTY_TTL_MS : EMPTY_TTL_MS);
      return [];
    }

    const stream = data.stream;
    const subtitles = mapSubtitles(stream.captions || data.captions);
    const title = normType === "tv"
      ? "S" + String(s).padStart(2, "0") + "E" + String(ep).padStart(2, "0")
      : "Movie";

    const streams = [];

    // Step 3: Extract direct MP4 qualities
    if (stream.qualities) {
      const keys = Object.keys(stream.qualities);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const qd = stream.qualities[key];
        if (!qd || !qd.url) continue;
        const q = qualityLabel(key);
        const headers = playbackHeaders(qd, stream);

        streams.push({
          name: "7Movies - " + q,
          title: title + " - " + q + (qd.type ? " " + String(qd.type).toUpperCase() : ""),
          url: qd.url,
          quality: q,
          headers: headers,
          behaviorHints: {
            notWebReady: true,
            proxyHeaders: {
              request: headers,
            },
          },
          subtitles: subtitles,
        });
      }
    }

    // Step 4: Expand HLS master playlist if available
    if (stream.playlist) {
      const plHeaders = playbackHeaders(null, stream);
      const expanded = await expandPlaylist(
        stream.playlist,
        plHeaders || VIDLINK_HEADERS,
        subtitles,
        title
      );
      for (let i = 0; i < expanded.length; i++) {
        streams.push(expanded[i]);
      }
    }

    // Step 5: Sort by quality descending
    sortByQuality(streams);

    // Cache the result for 10 minutes (a miss for 2)
    streamCache.set(cacheKey, streams, streams.length ? CACHE_TTL_MS : EMPTY_TTL_MS);

    return streams;
  } catch (e) {
    console.error("[7Movies] " + (e && e.message ? e.message : e));
    return [];
  }
}

module.exports = { getStreams, selectDownloadRows, fetch7MoviesDownloadsFallback };

