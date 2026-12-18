/**
 * Pure-HTTP NetPlayz extractor for the niche tier.
 *
 * Implements two non-Turnstile, browser-free backends extracted from netplayz.icu:
 *   1. Bongx (h5-api.aoneroom.com + hub.netplayz.top?route=bongx4): direct MP4 streams
 *      (up to 2160p/1080p) + multilingual captions for movies, TV shows, and stand-up specials.
 *   2. Blue VN (hub.netplayz.top?route=blue + freetube.com.mx -> moviking.ayama.fun ->
 *      cdn.kaxate.fun): direct HLS streams + subtitles for Vietnamese titles (originalLanguage === "vi"),
 *      completely independent of Movy's api.wecollege.net stack.
 *
 * Security / safety notes:
 *   - ZERO eval() / new Function() on remote HTML (uses pure regex + JSON.parse).
 *   - Strict title + year + TV season matching to avoid wrong-title / wrong-season hits.
 *   - Per-step deadlines that cover headers and body (fetchWithDeadline), TtlCache, and one shared
 *     in-flight lookup per title keep latency and upstream traffic minimal.
 */

const { sortByQuality, TtlCache, fetchWithDeadline, makeSingleFlight } = require("../shared/provider-utils");
const { NETPLAYZ_LOG } = require("./niche-log-messages");

const TMDB_PROXY = "https://db.wecollege.net/3";
const NETPLAYZ_ORIGIN = "https://netplayz.icu";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MEDIA_UA = "okhttp/4.12.0";

const BONGX_SEARCH_URL = "https://h5-api.aoneroom.com/wefeed-h5api-bff/subject/search";
const BONGX_CAPTION_URL = "https://h5-api.aoneroom.com/wefeed-h5api-bff/subject/caption";
const BONGX_SALT = "aNXTZl";
const BONGX_INDEXES = [11, 12, 13, 14, 15];
const HUB_HOSTS = [
  "https://hub.netplayz.top",
  "https://backup2.dagaj13766.workers.dev",
  "https://fda.roteb58874.workers.dev",
];
const WORKER_HOSTS = [
  "round2.tts46795",
  "scene.vpr08075",
  "dream.jacol84404",
  "fiora.esp41209",
];
const FORM_PROXY_HOSTS = [
  "https://tvserver2.skool2.workers.dev",
  "https://cors.erynith.workers.dev",
];
const BONGX_TOKENS = [
  "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOjgxNjM1MTY4Nzg4MjA5MDAxMDQsImF0cCI6MywiZXh0IjoiMTc5MzE5NTMzMyIsImV4cCI6MTgwMDk3MTMzMywiaWF0IjoxNzkzMTk1MDMzfQ.DSs-L1tx_NmS7AJr46GbZ-GNA04S3puwGPRcUrXfvaE",
  "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOjU5NjA0MTIyMzYxMDc2MzEzMjgsImF0cCI6MywiZXh0IjoiMTc5MzE5NTUzMSIsImV4cCI6MTgwMDk3MTUzMSwiaWF0IjoxNzkzMTk1MjMxfQ.a95yNRdP0INzNSo4PXhEQGj1TGzKAhbSJwzcNLpvCAE",
  "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOjM0NDE5ODUyNTA3MzIxNjM2NDAsImF0cCI6MywiZXh0IjoiMTc5MzE5NTYwMSIsImV4cCI6MTgwMDk3MTYwMSwiaWF0IjoxNzkzMTk1MzAxfQ.IjV_eT-IBfFYEUNNAm2cvd40ln_l1TKOnd5j34qFN5Q",
  "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOjgwOTY0NTU0NjU2MTk1ODYzMTIsImF0cCI6MywiZXh0IjoiMTc5MzE5NTYzMCIsImV4cCI6MTgwMDk3MTYzMCwiaWF0IjoxNzkzMTk1MzMwfQ.vSNzCOP8CY1btg2fXXK8KUDIerMb91bfCkBpjH2z9L8",
  "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOjUxODA5Mzc2NTY4NTE2NDY1ODQsImF0cCI6MywiZXh0IjoiMTc5MzE5NTY4OCIsImV4cCI6MTgwMDk3MTY4OCwiaWF0IjoxNzkzMTk1Mzg4fQ.fpj1UKSgdueh1pYBgXvrf46zvfUFHXBoq84MpjZOtjc",
  "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOjI3NjUxOTkwMTAxOTc1NTYyMTYsImF0cCI6MywiZXh0IjoiMTc5MzI3MjIyNSIsImV4cCI6MTgwMTA0ODIyNSwiaWF0IjoxNzkzMjcxOTI1fQ.klcntwmX5NMSa4UV2mR9_ZOVmL7Y7vQrQUUvn13nBNw",
  "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOjQxMDQwNTc0MzMxNDMyMTUyMCwiYXRwIjozLCJleHQiOiIxNzkzMjcyMzMyIiwiZXhwIjoxODAxMDQ4MzMyLCJpYXQiOjE3OTMyNzIwMzJ9.fAwzlNzcRop_8aGC-9q2rnPtiIw7ttlAEHHDqJ6qy2g",
];

const META_TTL_MS = 6 * 60 * 60 * 1000;
const META_MISS_TTL_MS = 5 * 60 * 1000;
const META_ERR_TTL_MS = 30 * 1000;
const STREAM_TTL_MS = 5 * 60 * 1000;
const STREAM_MISS_TTL_MS = 45 * 1000;

const metaCache = new TtlCache(200, META_TTL_MS);
const streamCache = new TtlCache(200, STREAM_TTL_MS);

function xorHex(salt, str) {
  const s = Array.from(String(salt || ""), (c) => c.charCodeAt(0));
  return Array.from(String(str || ""), (c) => {
    const v = s.reduce((acc, b) => acc ^ b, c.charCodeAt(0));
    return ("0" + (v & 0xff).toString(16)).slice(-2);
  }).join("");
}

function xorDecode(salt, hex) {
  if (typeof hex !== "string" || !hex) return "";
  const pairs = hex.match(/.{1,2}/g);
  if (!pairs) return "";
  const s = Array.from(String(salt || ""), (c) => c.charCodeAt(0));
  return pairs
    .map((h) => parseInt(h, 16))
    .map((v) => s.reduce((acc, b) => acc ^ b, v))
    .map((n) => String.fromCharCode(n))
    .join("");
}

function caesarDecode(str, shift = 13) {
  let out = "";
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    let o = s.charCodeAt(i);
    if (o >= 65 && o <= 90) o = ((o - 65 - shift + 26) % 26) + 65;
    else if (o >= 97 && o <= 122) o = ((o - 97 - shift + 26) % 26) + 97;
    else if (o >= 48 && o <= 57) o = ((o - 48 - 5 + 10) % 10) + 48;
    else if (o === 64) o = 58;
    else if (o === 92) o = 47;
    out += String.fromCharCode(o);
  }
  return out;
}

function normalizeTitle(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function parseYear(val) {
  const m = /^(\d{4})/.exec(String(val || "").trim());
  return m ? parseInt(m[1], 10) : undefined;
}

// Deadline covers the headers and the body read (see fetchWithDeadline).
function fetchTimed(url, init, timeoutMs, fetchImpl) {
  return fetchWithDeadline(url, init, timeoutMs, fetchImpl, "NetPlayz");
}

function pickRichTmdbMetadata(data, normType) {
  if (!data || typeof data !== "object") return {};
  const isTv = normType === "tv";
  const title = (isTv ? data.name || data.original_name : data.title || data.original_title) || undefined;
  const originalTitle = (isTv ? data.original_name : data.original_title) || undefined;
  const originalLanguage = data.original_language ? String(data.original_language).toLowerCase() : undefined;
  const year = parseYear(isTv ? data.first_air_date : data.release_date);
  const imdb = (data.external_ids && data.external_ids.imdb_id) || data.imdb_id || undefined;
  const genres = Array.isArray(data.genres) ? data.genres.map((g) => g && g.name).filter(Boolean) : [];
  const rawKw = (data.keywords && (data.keywords.keywords || data.keywords.results)) || [];
  const keywords = [];
  if (Array.isArray(rawKw)) {
    for (const k of rawKw) {
      if (!k) continue;
      if (k.id != null) keywords.push(String(k.id));
      if (k.name) keywords.push(String(k.name));
    }
  }
  return {
    title: title ? String(title) : undefined,
    originalTitle: originalTitle ? String(originalTitle) : undefined,
    originalLanguage,
    year,
    imdbId: imdb && /^tt\d+$/.test(imdb) ? imdb : undefined,
    genres,
    keywords,
    totalSeasons: isTv && data.number_of_seasons ? Number(data.number_of_seasons) : undefined,
  };
}

async function fetchNicheMetadata(tmdbId, normType, opts = {}) {
  if (!tmdbId) return {};
  const type = normType === "series" || normType === "tv" ? "tv" : "movie";
  const key = `${type}:${tmdbId}`;
  if (!opts.bypassCache) {
    const hit = metaCache.get(key);
    if (hit) return hit;
  }
  let meta = {};
  let errored = false;
  try {
    const url = `${TMDB_PROXY}/${type}/${encodeURIComponent(tmdbId)}?append_to_response=external_ids,keywords`;
    const res = await fetchTimed(
      url,
      { headers: { "User-Agent": BROWSER_UA, Accept: "application/json" } },
      opts.timeoutMs || 2500,
      opts.fetchImpl
    );
    if (res && res.ok) {
      meta = pickRichTmdbMetadata(await res.json(), type);
    } else if (res && res.status !== 404) {
      errored = true;
      console.warn(NETPLAYZ_LOG.metadataHttp(res.status, key));
    }
  } catch (err) {
    errored = true;
    console.warn(NETPLAYZ_LOG.metadataFailed(key, err));
  }
  if (!opts.bypassCache) {
    const ttl = meta.title ? META_TTL_MS : errored ? META_ERR_TTL_MS : META_MISS_TTL_MS;
    metaCache.set(key, meta, ttl);
  }
  return meta;
}

/**
 * Strictly picks the matching Bongx catalog item for a TMDB title/year/season.
 * Prevents wrong-year near-matches (e.g. "The Ancestral" 2022 vs "The Ancestral Home" 2025)
 * and wrong-season TV entries (e.g. "Sherlock S4" when requesting S1).
 */
function pickBestBongxMatch(items, meta, normType, season) {
  if (!Array.isArray(items) || !items.length || !meta) return null;
  const wantType = normType === "tv" ? 2 : 1;
  const targets = [normalizeTitle(meta.title), normalizeTitle(meta.originalTitle)].filter(Boolean);
  if (!targets.length) return null;

  const candidates = items.filter((it) => it && it.subjectId && it.detailPath && it.subjectType === wantType);
  if (!candidates.length) return null;

  const targetYear = meta.year ? Number(meta.year) : undefined;
  const targetSeason = Number(season || 1);

  if (normType !== "tv") {
    const exactSameYear = [];
    const exactNearYear = [];
    const exactNoYear = [];
    for (const it of candidates) {
      const nt = normalizeTitle(it.title);
      if (!targets.includes(nt)) continue;
      const iy = parseYear(it.releaseDate);
      if (targetYear && iy) {
        if (iy === targetYear) exactSameYear.push(it);
        else if (Math.abs(iy - targetYear) <= 1) exactNearYear.push(it);
      } else {
        exactNoYear.push(it);
      }
    }
    return exactSameYear[0] || exactNearYear[0] || exactNoYear[0] || null;
  }

  // TV: match multi-season ranges ("Title S1-S4"), single-season ("Title S1"), or plain "Title".
  const rangeHits = [];
  const singleHits = [];
  const plainHits = [];

  for (const it of candidates) {
    const rawTitle = String(it.title || "").trim();
    const rangeM = /^(.+?)\s+S(\d+)\s*-\s*S?(\d+)$/i.exec(rawTitle);
    if (rangeM) {
      const base = normalizeTitle(rangeM[1]);
      const s1 = parseInt(rangeM[2], 10);
      const s2 = parseInt(rangeM[3], 10);
      if (targets.includes(base) && targetSeason >= s1 && targetSeason <= s2) {
        rangeHits.push(it);
      }
      continue;
    }
    const singleM = /^(.+?)\s+S(\d+)$/i.exec(rawTitle);
    if (singleM) {
      const base = normalizeTitle(singleM[1]);
      const sn = parseInt(singleM[2], 10);
      if (targets.includes(base) && sn === targetSeason) {
        singleHits.push(it);
      }
      continue;
    }
    const nt = normalizeTitle(rawTitle);
    if (targets.includes(nt)) {
      plainHits.push(it);
    }
  }

  if (singleHits.length) return singleHits[0];
  if (rangeHits.length) return rangeHits[0];
  if (plainHits.length) {
    if (targetYear && targetSeason === 1) {
      const byYear = plainHits.find((it) => {
        const iy = parseYear(it.releaseDate);
        return iy && Math.abs(iy - targetYear) <= 1;
      });
      if (byYear) return byYear;
    }
    return plainHits[0];
  }
  return null;
}

async function fetchNetPlayzBongx(meta, normType, season, episode, opts = {}) {
  const keyword = (meta && (meta.title || meta.originalTitle) || "").trim();
  if (!keyword) return [];

  const fetchImpl = opts.fetchImpl;
  const startTok = Math.floor(Math.random() * BONGX_TOKENS.length);
  let searchItems = null;
  let searchErr = "";

  for (let attempt = 0; attempt < 2; attempt++) {
    const auth = BONGX_TOKENS[(startTok + attempt) % BONGX_TOKENS.length];
    try {
      const res = await fetchTimed(
        BONGX_SEARCH_URL,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: auth,
            "User-Agent": BROWSER_UA,
          },
          body: JSON.stringify({ keyword: keyword.toLowerCase(), page: 1, perPage: 0, subjectType: 0 }),
        },
        opts.searchTimeoutMs || 3500,
        fetchImpl
      );
      if (res && res.ok) {
        const j = await res.json();
        searchItems = j && j.data && Array.isArray(j.data.items) ? j.data.items : [];
        searchErr = "";
        break;
      }
      searchErr = res ? `HTTP ${res.status}` : "empty response";
      if (!res || (res.status !== 401 && res.status !== 403)) break;
    } catch (err) {
      searchErr = err && err.message ? err.message : String(err);
      break;
    }
  }

  if (searchItems === null) {
    console.warn(NETPLAYZ_LOG.bongxSearchFailed(keyword, searchErr));
    return [];
  }

  const match = pickBestBongxMatch(searchItems, meta, normType, season);
  if (!match) return [];

  const idx = opts.index || BONGX_INDEXES[Math.floor(Math.random() * BONGX_INDEXES.length)];
  const encId = encodeURIComponent(Buffer.from(xorHex(BONGX_SALT, match.subjectId)).toString("base64"));
  const encUrl = encodeURIComponent(Buffer.from(xorHex(BONGX_SALT, match.detailPath)).toString("base64"));
  const s = normType === "tv" ? Number(season || 1) : 1;
  const e = normType === "tv" ? Number(episode || 1) : 1;
  const qs = `/?route=bongx4&id=${encId}&index=${idx}&s=${s}&e=${e}&mediaType=${normType}&url=${encUrl}&b=3`;

  let decoded = null;
  let hubErr = "";
  for (const host of opts.hubHosts || HUB_HOSTS) {
    try {
      const res = await fetchTimed(
        host + qs,
        {
          headers: {
            "User-Agent": BROWSER_UA,
            Referer: NETPLAYZ_ORIGIN + "/",
            Origin: NETPLAYZ_ORIGIN,
          },
        },
        opts.hubTimeoutMs || 4000,
        fetchImpl
      );
      if (!res || !res.ok) {
        hubErr = res ? `${host} HTTP ${res.status}` : `${host} empty`;
        continue;
      }
      const txt = (await res.text()).trim();
      if (!txt || txt.startsWith("<") || txt.startsWith('"')) {
        hubErr = `${host} non-payload`;
        continue;
      }
      const parsed = JSON.parse(Buffer.from(txt, "base64").toString("utf8"));
      if (parsed && Array.isArray(parsed.sources) && parsed.sources.length) {
        decoded = parsed;
        break;
      }
      hubErr = `${host} empty sources`;
    } catch (err) {
      hubErr = `${host} ${err && err.message ? err.message : err}`;
    }
  }

  if (!decoded) {
    console.warn(NETPLAYZ_LOG.bongxHubFailed(keyword, match.subjectId, hubErr));
    return [];
  }

  let subtitles = [];
  if (decoded.streamDataId) {
    try {
      const auth = BONGX_TOKENS[startTok % BONGX_TOKENS.length];
      const cr = await fetchTimed(
        `${BONGX_CAPTION_URL}?format=MP4&id=${encodeURIComponent(decoded.streamDataId)}&subjectId=${encodeURIComponent(match.subjectId)}`,
        {
          headers: {
            Accept: "application/json",
            Authorization: auth,
            "User-Agent": BROWSER_UA,
          },
        },
        opts.captionTimeoutMs || 2000,
        fetchImpl
      );
      if (cr && cr.ok) {
        const cj = await cr.json();
        const caps = cj && cj.data && Array.isArray(cj.data.captions) ? cj.data.captions : [];
        subtitles = caps
          .filter((c) => c && typeof c.url === "string" && /^https?:\/\//i.test(c.url))
          .map((c) => ({
            url: c.url,
            language: c.lanName || c.lan || "Unknown",
            name: c.lanName || c.lan || "Unknown",
          }));
      }
    } catch (err) {
      subtitles = [];
    }
  }

  const out = [];
  for (const src of decoded.sources) {
    if (!src || !src.url) continue;
    const realUrl = caesarDecode(xorDecode(BONGX_SALT, src.url), idx);
    if (!/^https?:\/\//i.test(realUrl)) continue;
    const rawQ = String(src.quality || "Auto").trim();
    const quality = /^2160p?$/i.test(rawQ) ? "4K" : rawQ;
    out.push({
      url: realUrl,
      quality,
      title: match.title || meta.title || "NetPlayz",
      omitOriginHeaders: true,
      headers: { "User-Agent": MEDIA_UA },
      subtitles,
    });
  }
  return out;
}

/**
 * Safely parses cdn.kaxate.fun/streaming HTML without eval() or new Function().
 */
function parseKaxateStreamingHtml(html) {
  if (typeof html !== "string" || !html) return null;
  const vidM = /var\s+videoId\s*=\s*["']([^"']+)["']/.exec(html);
  const videoId = vidM ? vidM[1] : "";

  let url = "";
  const concatM = /var\s+url\s*=\s*['"](https?:\/\/[^'"]+)['"]\s*\+\s*videoId\s*\+\s*['"]([^'"]+)['"]/.exec(html);
  if (concatM && videoId) {
    url = concatM[1] + videoId + concatM[2];
  } else {
    const directM = /var\s+url\s*=\s*['"](https?:\/\/[^'"]+)['"]/.exec(html);
    if (directM) url = directM[1];
  }
  if (!/^https?:\/\//i.test(url)) return null;

  let subtitles = [];
  const tracksM = /tracks\s*:\s*(\[[\s\S]*?\])\s*,/.exec(html);
  if (tracksM) {
    try {
      const tracks = JSON.parse(tracksM[1]);
      if (Array.isArray(tracks)) {
        subtitles = tracks
          .filter((t) => t && t.kind === "captions" && t.label !== "Upload captions" && typeof t.file === "string")
          .map((t) => {
            let subUrl = t.file;
            try {
              const u = new URL(subUrl);
              u.searchParams.delete("web");
              subUrl = u.toString();
            } catch (err) {
              // Keep original URL if URL parser rejects.
            }
            return {
              url: subUrl,
              language: t.label || "Unknown",
              name: t.label || "Unknown",
            };
          })
          .filter((t) => /^https?:\/\//i.test(t.url));
      }
    } catch (err) {
      subtitles = [];
    }
  }

  return { url, subtitles };
}

async function workerProxiedGet(targetUrl, origin, opts = {}) {
  const fetchImpl = opts.fetchImpl;
  const hosts = opts.workerHosts || WORKER_HOSTS;
  const encKey = encodeURIComponent(Buffer.from(xorHex("fetch", encodeURIComponent(targetUrl))).toString("base64"));
  const headers = {
    ["z-" + xorHex("fetch", "origin")]: xorHex("fetch", origin),
    ["z-" + xorHex("fetch", "referer")]: xorHex("fetch", origin),
    Referer: NETPLAYZ_ORIGIN + "/",
    Origin: NETPLAYZ_ORIGIN,
    "User-Agent": BROWSER_UA,
  };
  for (const w of hosts) {
    try {
      const res = await fetchTimed(
        `https://${w}.workers.dev?key=${encKey}`,
        { headers },
        opts.workerTimeoutMs || 3500,
        fetchImpl
      );
      if (res && res.ok) {
        const body = await res.text();
        return xorDecode("fetch", body);
      }
    } catch (err) {
      // Try next worker host.
    }
  }
  return "";
}

async function fetchNetPlayzBlueVn(meta, normType, season, episode, opts = {}) {
  if (!meta || meta.originalLanguage !== "vi") return [];
  const searchTitle = (meta.originalTitle || meta.title || "").trim();
  if (!searchTitle) return [];

  const fetchImpl = opts.fetchImpl;
  let items = null;
  let blueHubErr = "";
  for (const host of opts.hubHosts || HUB_HOSTS) {
    try {
      const res = await fetchTimed(
        `${host}/?route=blue&title=${encodeURIComponent(searchTitle)}`,
        {
          headers: {
            "User-Agent": BROWSER_UA,
            Referer: NETPLAYZ_ORIGIN + "/",
            Origin: NETPLAYZ_ORIGIN,
          },
        },
        opts.hubTimeoutMs || 3000,
        fetchImpl
      );
      if (!res || !res.ok) {
        blueHubErr = res ? `${host} HTTP ${res.status}` : `${host} empty`;
        continue;
      }
      const txt = (await res.text()).trim();
      if (!txt || txt.startsWith("<") || txt.startsWith('"')) {
        blueHubErr = `${host} non-payload`;
        continue;
      }
      const parsed = JSON.parse(Buffer.from(txt, "base64").toString("utf8"));
      if (Array.isArray(parsed)) {
        items = parsed;
        break;
      }
      blueHubErr = `${host} invalid json`;
    } catch (err) {
      blueHubErr = `${host} ${err && err.message ? err.message : err}`;
    }
  }

  if (items === null) {
    console.warn(NETPLAYZ_LOG.blueHubFailed(searchTitle, blueHubErr));
    return [];
  }
  if (!items.length) return [];
  const targets = [normalizeTitle(meta.originalTitle), normalizeTitle(meta.title)].filter(Boolean);
  const hit = items.find(
    (it) =>
      it &&
      it.id &&
      it.mediaType === normType &&
      targets.includes(normalizeTitle(it.title)) &&
      (normType !== "tv" || !it.season || Number(it.season) === Number(season || 1))
  );
  if (!hit) return [];

  let pageUrl = `https://freetube.com.mx/xem-phim/${hit.id}`;
  let pageHtml = await workerProxiedGet(pageUrl, "https://freetube.com.mx", opts);
  if (!pageHtml) {
    console.warn(NETPLAYZ_LOG.blueStageFailed("page fetch", searchTitle, `(${hit.id})`));
    return [];
  }

  if (normType === "tv") {
    const epNum = Number(episode || 1);
    const epLinks = Array.from(pageHtml.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([^<]+)<\/a>/gi));
    const epHit = epLinks.find((m) => {
      const label = m[2].trim();
      const num = parseInt(label.replace(/[^0-9]/g, ""), 10);
      return m[1].includes("/xem-phim/") && num === epNum;
    });
    if (!epHit) return [];
    pageUrl = epHit[1].startsWith("http") ? epHit[1] : `https://freetube.com.mx${epHit[1]}`;
    pageHtml = await workerProxiedGet(pageUrl, "https://freetube.com.mx", opts);
    if (!pageHtml) {
      console.warn(NETPLAYZ_LOG.blueStageFailed("episode page fetch", searchTitle, `ep ${epNum}`));
      return [];
    }
  } else if (meta.year) {
    const titleM = /<title>([^<]+)<\/title>/i.exec(pageHtml);
    const pageYear = titleM && /\b(19\d{2}|20\d{2})\b/.exec(titleM[1]);
    if (pageYear && Math.abs(parseInt(pageYear[1], 10) - Number(meta.year)) > 1) return [];
  }

  const iframeM =
    /id=["']iframeStream["'][^>]*src=["']([^"']+)["']/i.exec(pageHtml) ||
    /src=["']([^"']+)["'][^>]*id=["']iframeStream["']/i.exec(pageHtml);
  if (!iframeM) {
    console.warn(NETPLAYZ_LOG.blueStageFailed("iframe lookup", searchTitle, `(${hit.id})`));
    return [];
  }
  const embedUrl = iframeM[1].replace(/&amp;/g, "&");
  if (!embedUrl || embedUrl.includes("embed3rd")) return [];

  let embedId = "";
  try {
    embedId = new URL(embedUrl).searchParams.get("id") || "";
  } catch (err) {
    return [];
  }
  if (!embedId) return [];

  const embHtml = await workerProxiedGet(embedUrl, embedUrl, opts);
  const vidM = /var\s+videoId\s*=\s*["']([^"']+)["']/.exec(embHtml);
  const videoId = vidM ? vidM[1] : "";
  if (!videoId) {
    console.warn(NETPLAYZ_LOG.blueStageFailed("embed videoId", searchTitle, `(${hit.id})`));
    return [];
  }

  let tokens = "";
  let formErr = "";
  for (const proxy of opts.formProxyHosts || FORM_PROXY_HOSTS) {
    try {
      const fd = new FormData();
      fd.set("renderer", "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0)");
      fd.set("id", embedId);
      fd.set("videoId", videoId);
      fd.set("domain", "https://moviking.ayama.fun");
      const res = await fetchTimed(
        `${proxy}?destination=${encodeURIComponent("https://moviking.ayama.fun/geturl")}`,
        {
          method: "POST",
          body: fd,
          headers: { Referer: NETPLAYZ_ORIGIN + "/", Origin: NETPLAYZ_ORIGIN, "User-Agent": BROWSER_UA },
        },
        opts.workerTimeoutMs || 3500,
        fetchImpl
      );
      if (res && res.ok) {
        tokens = (await res.text()).trim();
        if (tokens.includes("token1=")) break;
        formErr = `${proxy} missing token1`;
      } else {
        formErr = res ? `${proxy} HTTP ${res.status}` : `${proxy} empty`;
      }
    } catch (err) {
      formErr = `${proxy} ${err && err.message ? err.message : err}`;
    }
  }
  if (!tokens || !tokens.includes("token1=")) {
    console.warn(NETPLAYZ_LOG.blueTokensFailed(searchTitle, formErr));
    return [];
  }

  const streamHtml = await workerProxiedGet(
    `https://cdn.kaxate.fun/streaming?id=${encodeURIComponent(videoId)}&subId=&web=freetube.com.mx&${tokens}&cdn=https://cdn.kaxate.fun&lang=en`,
    "https://moviking.ayama.fun",
    opts
  );
  const parsed = parseKaxateStreamingHtml(streamHtml);
  if (!parsed) {
    console.warn(NETPLAYZ_LOG.blueStageFailed("kaxate stream parse", searchTitle, `(${hit.id})`));
    return [];
  }

  return [
    {
      url: parsed.url,
      quality: "Auto",
      embedHost: "Blue VN",
      title: `${meta.originalTitle || meta.title} (Blue VN)`,
      headers: {
        "User-Agent": MEDIA_UA,
        Referer: "https://moviking.ayama.fun/",
        Origin: "https://moviking.ayama.fun",
      },
      subtitles: parsed.subtitles,
    },
  ];
}

const netplayzFlight = makeSingleFlight();

/**
 * Concurrent identical lookups (e.g. /stream and /stremio/stream for one title) share one
 * upstream walk. bypassCache callers always run their own lookup.
 */
function getNetPlayzStreams(tmdbId, mediaType = "movie", season = 1, episode = 1, meta = null, opts = {}) {
  const o = opts || {};
  if (!tmdbId || o.bypassCache) return lookupNetPlayzStreams(tmdbId, mediaType, season, episode, meta, o);
  const normType = mediaType === "series" || mediaType === "tv" ? "tv" : "movie";
  const s = normType === "tv" ? Number(season || 1) : null;
  const e = normType === "tv" ? Number(episode || 1) : null;
  return netplayzFlight(`${normType}:${tmdbId}:${s}:${e}`, () =>
    lookupNetPlayzStreams(tmdbId, mediaType, season, episode, meta, o)
  );
}

async function lookupNetPlayzStreams(tmdbId, mediaType = "movie", season = 1, episode = 1, meta = null, opts = {}) {
  if (!tmdbId) return [];
  const normType = mediaType === "series" || mediaType === "tv" ? "tv" : "movie";
  const s = normType === "tv" ? Number(season || 1) : null;
  const e = normType === "tv" ? Number(episode || 1) : null;
  const cacheKey = `${normType}:${tmdbId}:${s}:${e}`;

  if (!opts.bypassCache) {
    const cached = streamCache.get(cacheKey);
    if (cached) return cached;
  }

  try {
    let resolvedMeta = meta && (meta.title || meta.originalTitle) ? meta : null;
    if (!resolvedMeta) {
      resolvedMeta = await fetchNicheMetadata(tmdbId, normType, opts);
    }
    if (!resolvedMeta || (!resolvedMeta.title && !resolvedMeta.originalTitle)) {
      if (!opts.bypassCache) streamCache.set(cacheKey, [], STREAM_MISS_TTL_MS);
      return [];
    }

    const tasks = [fetchNetPlayzBongx(resolvedMeta, normType, s, e, opts)];
    if (resolvedMeta.originalLanguage === "vi") {
      tasks.push(fetchNetPlayzBlueVn(resolvedMeta, normType, s, e, opts));
    }

    const results = await Promise.all(tasks.map((p) => p.catch(() => [])));
    const rawStreams = [].concat(...results);

    const fmt = opts.formatStream;
    const formatted = rawStreams
      .map((raw) => (typeof fmt === "function" ? fmt("NetPlayz", raw, NETPLAYZ_ORIGIN) : raw))
      .filter(Boolean);

    const sorted = sortByQuality(formatted);
    if (!opts.bypassCache) {
      streamCache.set(cacheKey, sorted, sorted.length ? STREAM_TTL_MS : STREAM_MISS_TTL_MS);
    }
    if (sorted.length) {
      console.log(NETPLAYZ_LOG.streamsFound(sorted.length, cacheKey));
    }
    return sorted;
  } catch (err) {
    console.warn(NETPLAYZ_LOG.lookupFailed(cacheKey, err));
    return [];
  }
}

module.exports = {
  xorHex,
  xorDecode,
  caesarDecode,
  normalizeTitle,
  pickRichTmdbMetadata,
  fetchNicheMetadata,
  pickBestBongxMatch,
  parseKaxateStreamingHtml,
  fetchNetPlayzBongx,
  fetchNetPlayzBlueVn,
  getNetPlayzStreams,
};
