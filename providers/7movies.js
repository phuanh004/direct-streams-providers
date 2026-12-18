/**
 * 7movies - Built from src/7movies/
 */
var __getOwnPropNames = Object.getOwnPropertyNames;
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var __async = (__this, __arguments, generator) => {
  return new Promise((resolve, reject) => {
    var fulfilled = (value) => {
      try {
        step(generator.next(value));
      } catch (e) {
        reject(e);
      }
    };
    var rejected = (value) => {
      try {
        step(generator.throw(value));
      } catch (e) {
        reject(e);
      }
    };
    var step = (x) => x.done ? resolve(x.value) : Promise.resolve(x.value).then(fulfilled, rejected);
    step((generator = generator.apply(__this, __arguments)).next());
  });
};

// src/shared/provider-utils.js
var require_provider_utils = __commonJS({
  "src/shared/provider-utils.js"(exports2, module2) {
    var QUALITY_ORDER = {
      "4K": 6,
      "1440p": 5,
      "1080p": 4,
      "720p": 3,
      "480p": 2,
      "360p": 1,
      Auto: 0,
      Unknown: -1
    };
    var HEIGHT_STEPS = [
      [360, 1],
      [480, 2],
      [720, 3],
      [1080, 4],
      [1440, 5],
      [2160, 6]
    ];
    function qualityRank2(quality) {
      if (Object.prototype.hasOwnProperty.call(QUALITY_ORDER, quality))
        return QUALITY_ORDER[quality];
      const m = /^(\d{3,4})p$/.exec(String(quality));
      if (m) {
        const h = parseInt(m[1], 10);
        for (let i = 1; i < HEIGHT_STEPS.length; i++) {
          const [h0, r0] = HEIGHT_STEPS[i - 1];
          const [h1, r1] = HEIGHT_STEPS[i];
          if (h > h0 && h < h1)
            return r0 + (h - h0) / (h1 - h0) * (r1 - r0);
        }
      }
      return -2;
    }
    function qualityFromResolution(width, height) {
      const byHeight = (h) => h >= 2e3 ? 2160 : h >= 1300 ? 1440 : h >= 1e3 ? 1080 : h >= 700 ? 720 : h >= 460 ? 480 : h ? 360 : 0;
      const byWidth = (w) => w >= 3200 ? 2160 : w >= 2400 ? 1440 : w >= 1700 ? 1080 : w >= 1100 ? 720 : w >= 800 ? 480 : w ? 360 : 0;
      const p = Math.max(byHeight(height || 0), byWidth(width || 0));
      if (!p)
        return null;
      return p === 2160 ? "4K" : p + "p";
    }
    function sortByQuality2(streams) {
      return streams.sort((a, b) => qualityRank2(b.quality) - qualityRank2(a.quality));
    }
    function withTimeout(promise, ms, label) {
      if (typeof setTimeout !== "function")
        return promise;
      let timer;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error((label || "Timeout") + " " + ms + "ms")), ms);
      });
      return Promise.race([promise, timeoutPromise]).then(
        (value) => {
          if (typeof clearTimeout === "function")
            clearTimeout(timer);
          return value;
        },
        (err) => {
          if (typeof clearTimeout === "function")
            clearTimeout(timer);
          throw err;
        }
      );
    }
    function normalizeMediaType2(mediaType) {
      const s = String(mediaType || "").trim().toLowerCase();
      return s === "tv" || s === "series" || s === "show" ? "tv" : "movie";
    }
    function safeSleep2(ms) {
      if (typeof setTimeout !== "function" || !(ms > 0))
        return Promise.resolve();
      return new Promise((resolve) => setTimeout(resolve, ms));
    }
    function allSettled2(promises) {
      if (typeof Promise.allSettled === "function")
        return Promise.allSettled(promises);
      return Promise.all(
        promises.map(
          (p) => Promise.resolve(p).then(
            (value) => ({ status: "fulfilled", value }),
            (reason) => ({ status: "rejected", reason })
          )
        )
      );
    }
    function fetchWithTimeout2(url, init, ms, label, externalSignal) {
      if (typeof AbortController !== "function" || typeof setTimeout !== "function") {
        return withTimeout(fetch(url, init), ms, label);
      }
      if (externalSignal && externalSignal.aborted) {
        return Promise.reject(new Error((label || "Fetch") + " aborted"));
      }
      const controller = new AbortController();
      let onExternalAbort = null;
      if (externalSignal && typeof externalSignal.addEventListener === "function") {
        onExternalAbort = () => controller.abort();
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const cleanup = () => {
        if (externalSignal && onExternalAbort && typeof externalSignal.removeEventListener === "function") {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
      };
      const opts = Object.assign({}, init || {}, { signal: controller.signal });
      return withTimeout(fetch(url, opts), ms, label).then(
        (res) => {
          cleanup();
          return res;
        },
        (err) => {
          cleanup();
          controller.abort();
          throw err;
        }
      );
    }
    var TtlCache2 = class {
      constructor(limit, defaultTtlMs) {
        this.limit = limit;
        this.defaultTtlMs = defaultTtlMs;
        this.map = /* @__PURE__ */ new Map();
      }
      get(key) {
        const entry = this.map.get(key);
        if (!entry)
          return void 0;
        if (entry.expiresAt <= Date.now()) {
          this.map.delete(key);
          return void 0;
        }
        this.map.delete(key);
        this.map.set(key, entry);
        return entry.value;
      }
      has(key) {
        return this.get(key) !== void 0;
      }
      set(key, value, ttlMs) {
        if (this.map.has(key))
          this.map.delete(key);
        else if (this.map.size >= this.limit)
          this.map.delete(this.map.keys().next().value);
        this.map.set(key, { value, expiresAt: Date.now() + (ttlMs || this.defaultTtlMs) });
      }
      delete(key) {
        this.map.delete(key);
      }
      // Drops every entry whose value matches `pred`. O(n).
      deleteWhere(pred) {
        for (const [key, entry] of this.map)
          if (pred(entry.value))
            this.map.delete(key);
      }
      get size() {
        return this.map.size;
      }
    };
    function makeSingleFlight() {
      const inflight = /* @__PURE__ */ new Map();
      return function singleFlight(key, run) {
        const pending = inflight.get(key);
        if (pending)
          return pending;
        const work = Promise.resolve().then(run).finally(() => inflight.delete(key));
        inflight.set(key, work);
        return work;
      };
    }
    var BODY_READERS = ["text", "json", "arrayBuffer"];
    function fetchWithDeadline(url, init, ms, fetchImpl, label) {
      const fn = fetchImpl || fetch;
      const name = label || "Fetch";
      if (typeof AbortController !== "function" || typeof setTimeout !== "function") {
        return withTimeout(fn(url, init), ms, name);
      }
      const controller = new AbortController();
      let timer = null;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timer = null;
          controller.abort();
          reject(new Error(name + " " + ms + "ms"));
        }, ms);
      });
      deadline.catch(() => {
      });
      const stop = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
      const opts = Object.assign({}, init || {}, { signal: controller.signal });
      return Promise.race([Promise.resolve().then(() => fn(url, opts)), deadline]).then(
        (res) => {
          if (!res || typeof res !== "object") {
            stop();
            return res;
          }
          for (const key of BODY_READERS) {
            if (typeof res[key] !== "function")
              continue;
            const read = res[key].bind(res);
            res[key] = () => Promise.race([read(), deadline]).then(
              (v) => (stop(), v),
              (err) => {
                stop();
                throw err;
              }
            );
          }
          return res;
        },
        (err) => {
          stop();
          throw err;
        }
      );
    }
    module2.exports = {
      QUALITY_ORDER,
      qualityRank: qualityRank2,
      qualityFromResolution,
      sortByQuality: sortByQuality2,
      withTimeout,
      fetchWithTimeout: fetchWithTimeout2,
      fetchWithDeadline,
      makeSingleFlight,
      TtlCache: TtlCache2,
      normalizeMediaType: normalizeMediaType2,
      safeSleep: safeSleep2,
      allSettled: allSettled2
    };
  }
});

// src/shared/hls-master-playlist-parser.js
var require_hls_master_playlist_parser = __commonJS({
  "src/shared/hls-master-playlist-parser.js"(exports2, module2) {
    var STREAM_INF_RE = /#EXT-X-STREAM-INF:([^\r\n]*)\r?\n\s*([^\s#][^\r\n]*)/g;
    var RESOLUTION_RE = /(?:^|,)RESOLUTION=(\d+)x(\d+)/;
    var BANDWIDTH_RE = /(?:^|,)BANDWIDTH=(\d+)/;
    function resolveAgainst(url, base) {
      if (!url || url.startsWith("http"))
        return url;
      try {
        return new URL(url, base).toString();
      } catch (e) {
        return url;
      }
    }
    function parseMasterPlaylist2(text, playlistUrl) {
      const variants = [];
      STREAM_INF_RE.lastIndex = 0;
      let match;
      while ((match = STREAM_INF_RE.exec(text)) !== null) {
        const res = RESOLUTION_RE.exec(match[1]);
        const bw = BANDWIDTH_RE.exec(match[1]);
        variants.push({
          url: resolveAgainst(match[2].trim(), playlistUrl),
          width: res ? parseInt(res[1], 10) : null,
          height: res ? parseInt(res[2], 10) : null,
          bandwidth: bw ? parseInt(bw[1], 10) : null
        });
      }
      return variants;
    }
    module2.exports = { parseMasterPlaylist: parseMasterPlaylist2, resolveAgainst };
  }
});

// src/shared/upstream-rate-limit.js
var require_upstream_rate_limit = __commonJS({
  "src/shared/upstream-rate-limit.js"(exports2, module2) {
    function readHeader(res, name) {
      return res && res.headers && typeof res.headers.get === "function" ? res.headers.get(name) : null;
    }
    function parseRetryAfterMs2(value, nowMs) {
      if (value == null || value === "")
        return 0;
      const raw = String(value).trim();
      if (/^\d+(?:\.\d+)?$/.test(raw))
        return Math.max(0, Number(raw) * 1e3);
      const at = Date.parse(raw);
      if (!isFinite(at))
        return 0;
      return Math.max(0, at - (nowMs == null ? Date.now() : nowMs));
    }
    var UpstreamCooldown = class {
      /** @param {{ name?: string, floorMs?: number }} [opts] */
      constructor(opts) {
        const o = opts || {};
        this.name = o.name || "upstream";
        this.floorMs = o.floorMs == null ? 10 * 60 * 1e3 : o.floorMs;
        this.until = 0;
      }
      now() {
        return Date.now();
      }
      /** Statuses that mean "slow down". Subclasses may add e.g. 492 or 503. */
      isBackoffStatus(status) {
        return status === 429;
      }
      /** Cooldown for one back-off answer: never shorter than floorMs. */
      cooldownMsFor(res) {
        return Math.max(this.floorMs, parseRetryAfterMs2(readHeader(res, "retry-after"), this.now()));
      }
      isActive() {
        return this.now() < this.until;
      }
      remainingMs() {
        return Math.max(0, this.until - this.now());
      }
      /**
       * Feed every upstream response through here.
       * @returns {boolean} true when the response was a back-off answer (cooldown started/extended)
       */
      observe(res) {
        if (!res || !this.isBackoffStatus(res.status))
          return false;
        const until = this.now() + this.cooldownMsFor(res);
        if (until > this.until)
          this.until = until;
        return true;
      }
      reset() {
        this.until = 0;
      }
    };
    function makeConcurrencyLimiter(k) {
      const max = Math.max(1, k | 0);
      let active = 0;
      let head = 0;
      let queue = [];
      const pump = () => {
        while (active < max && head < queue.length) {
          const job = queue[head];
          queue[head++] = null;
          if (head === queue.length) {
            queue = [];
            head = 0;
          }
          active++;
          Promise.resolve().then(job.fn).then(job.resolve, job.reject).then(() => {
            active--;
            pump();
          });
        }
      };
      return (fn) => new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        pump();
      });
    }
    module2.exports = { parseRetryAfterMs: parseRetryAfterMs2, UpstreamCooldown, makeConcurrencyLimiter };
  }
});

// src/7movies/index.js
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";
var MEDIA_UA = "okhttp/4.12.0";
var {
  sortByQuality,
  fetchWithTimeout,
  TtlCache,
  normalizeMediaType,
  safeSleep,
  qualityRank,
  allSettled
} = require_provider_utils();
var { parseMasterPlaylist } = require_hls_master_playlist_parser();
var { parseRetryAfterMs } = require_upstream_rate_limit();
var VIDLINK_API = "https://vidlink.pro/api/b";
var ENC_API = "https://enc-dec.app/api/enc-vidlink";
var SEVENMOVIES_ORIGIN = "https://7movies.ac";
var DOWNLOAD_FALLBACK_MAX = 3;
var DOWNLOAD_TIMEOUT_MS = 5e3;
var MIN_STREAM_BYTES = 150 * 1024 * 1024;
var VIDLINK_HEADERS = {
  "User-Agent": UA,
  Referer: "https://vidlink.pro/",
  Origin: "https://vidlink.pro"
};
var LANG_CODES = {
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
  thai: "th"
};
var MAX_CACHE_SIZE = 100;
var CACHE_TTL_MS = 10 * 60 * 1e3;
var EMPTY_TTL_MS = 2 * 60 * 1e3;
var UNCERTAIN_EMPTY_TTL_MS = 30 * 1e3;
var REQUEST_TIMEOUT_MS = 4e3;
var encCache = new TtlCache(MAX_CACHE_SIZE, 6 * 60 * 60 * 1e3);
var streamCache = new TtlCache(MAX_CACHE_SIZE, CACHE_TTL_MS);
function sleep(ms) {
  return safeSleep(ms);
}
var RETRYABLE_STATUS = { 429: true, 492: true, 503: true };
function fetchWithRetry(url, headers, retries = 2, baseDelay = 600) {
  return __async(this, null, function* () {
    for (let attempt = 0; attempt <= retries; attempt++) {
      let res;
      try {
        res = yield fetchWithTimeout(url, { headers: headers || {} }, REQUEST_TIMEOUT_MS, "7Movies fetch");
      } catch (err) {
        if (attempt >= retries)
          throw err;
        yield sleep(baseDelay * Math.pow(2, attempt) + Math.random() * 200);
        continue;
      }
      if (res.ok)
        return res;
      if (RETRYABLE_STATUS[res.status] && attempt < retries) {
        const retryAfter = res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
        const delayMs = retryAfter ? Math.min(parseRetryAfterMs(retryAfter) || baseDelay, 4e3) : baseDelay * Math.pow(2, attempt) + Math.random() * 200;
        yield sleep(delayMs);
        continue;
      }
      throw new Error("HTTP " + res.status + " for " + url);
    }
  });
}
function fetchJson(url, headers) {
  return __async(this, null, function* () {
    const res = yield fetchWithRetry(url, headers);
    return yield res.json();
  });
}
function fetchText(url, headers) {
  return __async(this, null, function* () {
    const res = yield fetchWithRetry(url, headers);
    return yield res.text();
  });
}
function qualityLabel(key) {
  const n = parseInt(key, 10);
  if (!isNaN(n)) {
    if (n >= 2160)
      return "4K";
    if (n >= 1440)
      return "1440p";
    if (n >= 1080)
      return "1080p";
    if (n >= 720)
      return "720p";
    if (n >= 480)
      return "480p";
    if (n >= 360)
      return "360p";
    return n + "p";
  }
  const s = String(key || "").toLowerCase();
  if (s.includes("2160") || s.includes("4k"))
    return "4K";
  if (s.includes("1080"))
    return "1080p";
  if (s.includes("720"))
    return "720p";
  if (s.includes("480"))
    return "480p";
  if (s.includes("360"))
    return "360p";
  return "Unknown";
}
function mapSubtitles(captions) {
  if (!Array.isArray(captions))
    return [];
  const out = [];
  const seenUrls = /* @__PURE__ */ new Set();
  for (const c of captions) {
    if (!c || !c.url || seenUrls.has(c.url))
      continue;
    seenUrls.add(c.url);
    const name = c.language || c.label || c.name || "Unknown";
    const code = LANG_CODES[String(name).trim().toLowerCase()] || (String(name).length === 2 ? String(name).toLowerCase() : "und");
    out.push({
      url: c.url,
      language: code,
      name: String(name),
      headers: { "User-Agent": MEDIA_UA }
    });
  }
  return out;
}
function playbackHeaders(qualityData, streamData) {
  const src = Object.assign(
    {},
    streamData && streamData.headers || {},
    qualityData && qualityData.headers || {}
  );
  const h = {
    "User-Agent": MEDIA_UA
  };
  for (const k of Object.keys(src)) {
    const val = src[k];
    if (val) {
      if (k.toLowerCase() === "referer")
        h["Referer"] = val;
      else if (k.toLowerCase() === "origin")
        h["Origin"] = val;
      else if (k.toLowerCase() === "user-agent") {
        h["User-Agent"] = val.includes("Mozilla") ? MEDIA_UA : val;
      } else
        h[k] = val;
    }
  }
  return h;
}
function expandPlaylist(playlistUrl, headers, subtitles, title) {
  return __async(this, null, function* () {
    try {
      const text = yield fetchText(playlistUrl, headers);
      const parsed = parseMasterPlaylist(text, playlistUrl);
      const variants = [];
      for (let i = 0; i < parsed.length; i++) {
        const resolvedUrl = parsed[i].url;
        const q = parsed[i].height ? qualityLabel(String(parsed[i].height)) : "Auto";
        variants.push({
          name: "7Movies - " + q,
          title,
          url: resolvedUrl,
          quality: q,
          headers,
          behaviorHints: {
            notWebReady: true,
            proxyHeaders: {
              request: headers
            }
          },
          subtitles
        });
      }
      if (!variants.length)
        throw new Error("no variants");
      return variants;
    } catch (e) {
      return [
        {
          name: "7Movies - Auto",
          title,
          url: playlistUrl,
          quality: "Auto",
          headers,
          behaviorHints: {
            notWebReady: true,
            proxyHeaders: {
              request: headers
            }
          },
          subtitles
        }
      ];
    }
  });
}
function selectDownloadRows(rows, maxCount) {
  const limit = maxCount || DOWNLOAD_FALLBACK_MAX;
  if (!Array.isArray(rows) || !rows.length)
    return [];
  const valid = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r !== "object")
      continue;
    if (typeof r.token !== "string" || !r.token.trim() || !r.quality)
      continue;
    valid.push(r);
  }
  if (!valid.length)
    return [];
  const isEnglishFriendly = (r) => {
    if (!Array.isArray(r.languages) || !r.languages.length)
      return true;
    for (let i = 0; i < r.languages.length; i++) {
      const l = String(r.languages[i] || "").trim().toLowerCase();
      if (l === "en" || l.includes("english"))
        return true;
    }
    return false;
  };
  const enRows = valid.filter(isEnglishFriendly);
  const pool = enRows.length ? enRows : valid;
  const byQuality = /* @__PURE__ */ new Map();
  const betterForStream = (candidate, current) => {
    const cb = Number(candidate.bytes) || 0;
    const kb = Number(current.bytes) || 0;
    const cOk = cb >= MIN_STREAM_BYTES;
    const kOk = kb >= MIN_STREAM_BYTES;
    if (cOk !== kOk)
      return cOk;
    if (cb > 0 && kb > 0)
      return cb < kb;
    return cb > 0 && kb <= 0;
  };
  for (let i = 0; i < pool.length; i++) {
    const r = pool[i];
    const q = qualityLabel(r.quality);
    const prev = byQuality.get(q);
    if (!prev || betterForStream(r, prev))
      byQuality.set(q, r);
  }
  return Array.from(byQuality.entries()).sort((a, b) => qualityRank(b[0]) - qualityRank(a[0])).slice(0, limit).map((entry) => ({ quality: entry[0], row: entry[1] }));
}
function fileContainerLabel(filename) {
  const s = String(filename || "").toLowerCase();
  if (/\.mp4(\?|$)/.test(s))
    return "MP4";
  if (/\.mkv(\?|$)/.test(s))
    return "MKV";
  return "Direct";
}
function fetch7MoviesDownloadsFallback(cleanId, normType, season, episode) {
  return __async(this, null, function* () {
    const referer = SEVENMOVIES_ORIGIN + "/" + normType + "/" + cleanId + "/watch";
    const headers = {
      "User-Agent": UA,
      Referer: referer,
      Accept: "application/json"
    };
    let qs = "type=" + normType + "&id=" + encodeURIComponent(cleanId);
    if (normType === "tv") {
      qs += "&season=" + (season || 1) + "&episode=" + (episode || 1);
    }
    let listRes;
    try {
      listRes = yield fetchWithTimeout(
        SEVENMOVIES_ORIGIN + "/api/downloads?" + qs,
        { headers },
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
      listJson = yield listRes.json();
    } catch (_) {
      return { streams: [], uncertain: true };
    }
    const picks = selectDownloadRows(listJson && listJson.rows, DOWNLOAD_FALLBACK_MAX);
    if (!picks.length)
      return { streams: [], uncertain: false };
    const titlePrefix = normType === "tv" ? "S" + String(season || 1).padStart(2, "0") + "E" + String(episode || 1).padStart(2, "0") : "Movie";
    const streams = [];
    let uncertain = false;
    const resolveOnePick = (pick) => __async(this, null, function* () {
      const q = pick.quality;
      const row = pick.row;
      let fileRes;
      try {
        fileRes = yield fetchWithTimeout(
          SEVENMOVIES_ORIGIN + "/api/downloads/file?t=" + encodeURIComponent(row.token),
          { headers },
          DOWNLOAD_TIMEOUT_MS,
          "7Movies download file"
        );
      } catch (_) {
        return { uncertain: true };
      }
      if (fileRes.status === 429) {
        return { uncertain: true, rateLimited: true };
      }
      if (!fileRes.ok)
        return {};
      let fileJson;
      try {
        fileJson = yield fileRes.json();
      } catch (_) {
        return {};
      }
      const resolvedUrl = fileJson && typeof fileJson.url === "string" ? fileJson.url.trim() : "";
      if (!/^https?:\/\//i.test(resolvedUrl))
        return {};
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
            request: { "User-Agent": MEDIA_UA }
          }
        },
        subtitles: []
      };
      if (row.size)
        streamObj.size = row.size;
      return { stream: streamObj };
    });
    if (typeof setTimeout === "function") {
      const settled = yield allSettled(picks.map(resolveOnePick));
      for (let i = 0; i < settled.length; i++) {
        const r = settled[i].status === "fulfilled" && settled[i].value ? settled[i].value : { uncertain: true };
        if (r.uncertain)
          uncertain = true;
        if (r.stream)
          streams.push(r.stream);
      }
    } else {
      for (let i = 0; i < picks.length; i++) {
        const r = yield resolveOnePick(picks[i]);
        if (r.uncertain)
          uncertain = true;
        if (r.rateLimited)
          break;
        if (r.stream)
          streams.push(r.stream);
      }
    }
    return { streams, uncertain };
  });
}
function getStreams(tmdbId, mediaType, season, episode) {
  return __async(this, null, function* () {
    try {
      if (!tmdbId)
        return [];
      const cleanId = String(tmdbId).trim();
      if (!cleanId)
        return [];
      const normType = normalizeMediaType(mediaType);
      const s = normType === "tv" ? Math.max(1, parseInt(season, 10) || 1) : null;
      const ep = normType === "tv" ? Math.max(1, parseInt(episode, 10) || 1) : null;
      const cacheKey = normType === "tv" ? `${cleanId}:${s}:${ep}` : cleanId;
      const cached = streamCache.get(cacheKey);
      if (cached)
        return cached;
      let encHash = encCache.get(cleanId);
      if (!encHash) {
        const enc = yield fetchJson(ENC_API + "?text=" + encodeURIComponent(cleanId), {
          "User-Agent": UA
        });
        if (!enc || !enc.result)
          return [];
        encHash = enc.result;
        encCache.set(cleanId, encHash);
      }
      const apiUrl = normType === "tv" ? `${VIDLINK_API}/tv/${encHash}/${s}/${ep}` : `${VIDLINK_API}/movie/${encHash}`;
      let data = null;
      let vidlinkMissing = false;
      try {
        data = yield fetchJson(apiUrl, VIDLINK_HEADERS);
      } catch (e) {
        if (/^HTTP 404\b/.test(e.message || "")) {
          vidlinkMissing = true;
        } else {
          if (/^HTTP \d+/.test(e.message || ""))
            streamCache.set(cacheKey, [], EMPTY_TTL_MS);
          throw e;
        }
      }
      if (vidlinkMissing || !data || !data.stream) {
        const fb = yield fetch7MoviesDownloadsFallback(cleanId, normType, s, ep);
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
      const title = normType === "tv" ? "S" + String(s).padStart(2, "0") + "E" + String(ep).padStart(2, "0") : "Movie";
      const streams = [];
      if (stream.qualities) {
        const keys = Object.keys(stream.qualities);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          const qd = stream.qualities[key];
          if (!qd || !qd.url)
            continue;
          const q = qualityLabel(key);
          const headers = playbackHeaders(qd, stream);
          streams.push({
            name: "7Movies - " + q,
            title: title + " - " + q + (qd.type ? " " + String(qd.type).toUpperCase() : ""),
            url: qd.url,
            quality: q,
            headers,
            behaviorHints: {
              notWebReady: true,
              proxyHeaders: {
                request: headers
              }
            },
            subtitles
          });
        }
      }
      if (stream.playlist) {
        const plHeaders = playbackHeaders(null, stream);
        const expanded = yield expandPlaylist(
          stream.playlist,
          plHeaders || VIDLINK_HEADERS,
          subtitles,
          title
        );
        for (let i = 0; i < expanded.length; i++) {
          streams.push(expanded[i]);
        }
      }
      sortByQuality(streams);
      streamCache.set(cacheKey, streams, streams.length ? CACHE_TTL_MS : EMPTY_TTL_MS);
      return streams;
    } catch (e) {
      console.error("[7Movies] " + (e && e.message ? e.message : e));
      return [];
    }
  });
}
module.exports = { getStreams, selectDownloadRows, fetch7MoviesDownloadsFallback };
