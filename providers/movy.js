/**
 * movy - Built from src/movy/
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

// src/movy/mvm1-byte-codecs.js
var require_mvm1_byte_codecs = __commonJS({
  "src/movy/mvm1-byte-codecs.js"(exports2, module2) {
    var MAGIC = [109, 118, 109, 49];
    var B64_LOOKUP = function() {
      const t = new Int8Array(128).fill(-1);
      const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      for (let i = 0; i < chars.length; i++)
        t[chars.charCodeAt(i)] = i;
      t[45] = 62;
      t[95] = 63;
      return t;
    }();
    function mix(e) {
      e = e >>> 0;
      e ^= e >>> 16;
      e = Math.imul(e, 2246822507) >>> 0;
      e ^= e >>> 13;
      e = Math.imul(e, 3266489909) >>> 0;
      return (e ^ e >>> 16) >>> 0;
    }
    function rotl(e, a) {
      e = e >>> 0;
      a &= 31;
      return a === 0 ? e : (e << a | e >>> 32 - a) >>> 0;
    }
    function b64decode(str) {
      str = String(str || "");
      const out = new Uint8Array(Math.floor(str.length * 3 / 4));
      let o = 0;
      let buf = 0;
      let bits = 0;
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        const v = c < 128 ? B64_LOOKUP[c] : -1;
        if (v < 0)
          continue;
        buf = buf << 6 | v;
        bits += 6;
        if (bits >= 8) {
          bits -= 8;
          out[o++] = buf >> bits & 255;
          buf &= (1 << bits) - 1;
        }
      }
      return out.subarray(0, o);
    }
    var UTF8_CHUNK = 8192;
    function utf8decode(bytes) {
      const parts = [];
      const units = new Uint16Array(UTF8_CHUNK + 1);
      let k = 0;
      let i = 0;
      const len = bytes.length;
      while (i < len) {
        const c = bytes[i++];
        let cp;
        if (c < 128) {
          cp = c;
        } else if (c < 224) {
          if (i >= len) {
            cp = 65533;
          } else {
            cp = (c & 31) << 6 | bytes[i++] & 63;
          }
        } else if (c < 240) {
          if (i + 1 >= len) {
            cp = 65533;
            i = len;
          } else {
            cp = (c & 15) << 12 | (bytes[i++] & 63) << 6 | bytes[i++] & 63;
          }
        } else {
          if (i + 2 >= len) {
            cp = 65533;
            i = len;
          } else {
            cp = (c & 7) << 18 | (bytes[i++] & 63) << 12 | (bytes[i++] & 63) << 6 | bytes[i++] & 63;
          }
        }
        if (cp > 65535) {
          cp -= 65536;
          units[k++] = 55296 + (cp >> 10);
          units[k++] = 56320 + (cp & 1023);
        } else {
          units[k++] = cp;
        }
        if (k >= UTF8_CHUNK) {
          parts.push(String.fromCharCode.apply(null, units.subarray(0, k)));
          k = 0;
        }
      }
      if (k)
        parts.push(String.fromCharCode.apply(null, units.subarray(0, k)));
      return parts.join("");
    }
    function initState(seed, mediaId) {
      let fnv = 2166136261;
      for (let t = 0; t < seed.length; t++) {
        fnv = Math.imul(fnv ^ seed.charCodeAt(t), 16777619) >>> 0;
      }
      const S = new Uint32Array(61);
      const used = new Uint8Array(61);
      let n = mix((mix(fnv) ^ mix((Number(mediaId) >>> 0 ^ 2654435769) >>> 0)) >>> 0) >>> 0;
      for (let e = 0; e < 8; e++) {
        const a = n % 61;
        n = rotl(n + 2654435769 >>> 0, 7 + (7 & e));
        S[a] = (n ^ mix(n)) >>> 0;
        used[a] = 1;
        n = mix(n + a >>> 0);
      }
      return { S, used, acc: mix(2779096485 ^ n) >>> 0 };
    }
    function xorKeystreamInPlace(data, seed, mediaId, checkMagic) {
      const len = data.length;
      if (checkMagic && len < MAGIC.length)
        throw new Error("mvm1 magic mismatch");
      const st = initState(seed, mediaId);
      const S = st.S;
      const used = st.used;
      let acc = st.acc;
      let counter = 0;
      for (let e = 0; e < len; ) {
        const dd = acc % 61;
        const negIn = used[dd] ? -1 : 0;
        const r = S[dd] >>> 0;
        const cc = Math.imul(2654435769, counter + 1) >>> 0;
        const nn = (r ^ cc) >>> 0;
        let b = ((acc ^ nn) >>> 0 | (acc & nn & negIn) >>> 0) >>> 0;
        b = (rotl(b + acc >>> 0, 31 & dd) ^ rotl(acc, 31 & Math.imul(dd, 7))) >>> 0;
        acc = mix(b + 2654435769 >>> 0);
        S[dd] = acc >>> 0;
        used[dd] = 1;
        const word = acc >>> 0;
        counter++;
        data[e++] ^= 255 & word;
        if (e < len)
          data[e++] ^= word >>> 8 & 255;
        if (e < len)
          data[e++] ^= word >>> 16 & 255;
        if (e < len)
          data[e++] ^= word >>> 24 & 255;
        if (checkMagic && counter === 1) {
          if (data[0] !== MAGIC[0] || data[1] !== MAGIC[1] || data[2] !== MAGIC[2] || data[3] !== MAGIC[3]) {
            throw new Error("mvm1 magic mismatch");
          }
        }
      }
      return data;
    }
    function keystream(seed, mediaId, len) {
      const out = new Uint8Array(len);
      return xorKeystreamInPlace(out, seed, mediaId, false);
    }
    function decryptSources2(payloadText, seed, mediaId) {
      const data = b64decode(payloadText);
      xorKeystreamInPlace(data, seed, Number(mediaId), true);
      return utf8decode(data.subarray(MAGIC.length));
    }
    module2.exports = { b64decode, utf8decode, keystream, decryptSources: decryptSources2 };
  }
});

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
    function qualityRank(quality) {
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
      return streams.sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality));
    }
    function withTimeout2(promise, ms, label) {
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
    function safeSleep(ms) {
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
        return withTimeout2(fetch(url, init), ms, label);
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
      return withTimeout2(fetch(url, opts), ms, label).then(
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
        return withTimeout2(fn(url, init), ms, name);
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
      qualityRank,
      qualityFromResolution,
      sortByQuality: sortByQuality2,
      withTimeout: withTimeout2,
      fetchWithTimeout: fetchWithTimeout2,
      fetchWithDeadline,
      makeSingleFlight,
      TtlCache: TtlCache2,
      normalizeMediaType: normalizeMediaType2,
      safeSleep,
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

// src/movy/index.js
var BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
var MEDIA_UA = "okhttp/4.12.0";
var SITE = "https://www.movy.sx";
var API = "https://api.wecollege.net";
var TMDB_META_API = "https://db.wecollege.net/3";
var SUBS_API = "https://subtitles.vidy.st/search";
var API_HEADERS = {
  "User-Agent": BROWSER_UA,
  Origin: SITE,
  Referer: SITE + "/"
};
var STREAM_HEADERS = {
  "User-Agent": MEDIA_UA,
  Referer: SITE + "/",
  Origin: SITE
};
var ORIGINAL_AUDIO_SERVERS = [
  "miami",
  "boise",
  "nashville",
  "chicago",
  "vegas",
  "reno",
  "oakland",
  "seattle",
  "phoenix",
  "atlanta",
  "portland",
  "austin",
  "dallas"
];
var PRIMARY_SERVERS = ORIGINAL_AUDIO_SERVERS.slice(0, 2);
var FALLBACK_SERVERS = ORIGINAL_AUDIO_SERVERS.slice(2);
var FALLBACK_CONCURRENCY = 3;
var FOUND_GRACE_MS = 300;
var MASTER_PEEK_MS = 1500;
var LOOKUP_BUDGET_MS = 8e3;
var REQUEST_TIMEOUT_MS = 3500;
var MIN_BATCH_MS = 300;
var DETAIL_WAIT_MS = 1500;
var { decryptSources } = require_mvm1_byte_codecs();
var {
  sortByQuality,
  withTimeout,
  fetchWithTimeout,
  TtlCache,
  normalizeMediaType,
  allSettled
} = require_provider_utils();
var { parseMasterPlaylist } = require_hls_master_playlist_parser();
function timeout(promise, ms = 3500) {
  return withTimeout(promise, ms, "Movy timeout");
}
function buildQuery(params) {
  const parts = [];
  for (const k of Object.keys(params)) {
    const v = params[k];
    if (v !== void 0 && v !== null && v !== "") {
      parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(String(v)));
    }
  }
  return parts.join("&");
}
var MAX_CACHE_SIZE = 100;
var seedCache = new TtlCache(MAX_CACHE_SIZE, 3e4);
var detailCache = new TtlCache(MAX_CACHE_SIZE, 6 * 60 * 60 * 1e3);
var STREAM_TTL_MS = 10 * 60 * 1e3;
var EMPTY_TTL_MS = 2 * 60 * 1e3;
var UNCERTAIN_EMPTY_TTL_MS = 30 * 1e3;
var streamCache = new TtlCache(MAX_CACHE_SIZE, STREAM_TTL_MS);
function httpError(what, status) {
  const err = new Error(what + " HTTP " + status);
  err.status = status;
  return err;
}
var seedInflight = /* @__PURE__ */ new Map();
function getSeed(mediaId, timeoutMs) {
  const hit = seedCache.get(mediaId);
  if (hit)
    return Promise.resolve(hit);
  let pending = seedInflight.get(mediaId);
  if (!pending) {
    pending = (() => __async(this, null, function* () {
      const res = yield fetchWithTimeout(
        API + "/seed?mediaId=" + encodeURIComponent(mediaId),
        { headers: API_HEADERS },
        timeoutMs || REQUEST_TIMEOUT_MS,
        "Movy seed"
      );
      if (!res.ok)
        throw httpError("seed", res.status);
      const data = yield res.json();
      seedCache.set(mediaId, data.seed, Math.max(1e3, (data.ttlMs || 3e4) - 5e3));
      return data.seed;
    }))().finally(() => seedInflight.delete(mediaId));
    seedInflight.set(mediaId, pending);
  }
  return pending;
}
function reseed(mediaId, staleSeed, timeoutMs) {
  if (seedCache.get(mediaId) === staleSeed)
    seedCache.delete(mediaId);
  return getSeed(mediaId, timeoutMs);
}
function fetchServerSources(server, params, mediaId, timeoutMs, signal) {
  return __async(this, null, function* () {
    const attempt = (seed2) => __async(this, null, function* () {
      const url = API + "/" + server + "/sources?" + buildQuery(Object.assign({}, params, { enc: "2", seed: seed2 }));
      const res = yield fetchWithTimeout(url, { headers: API_HEADERS }, timeoutMs, "Movy " + server, signal);
      if (!res.ok)
        throw httpError("sources", res.status);
      return JSON.parse(decryptSources(yield res.text(), seed2, mediaId));
    });
    const seed = yield getSeed(mediaId, timeoutMs);
    try {
      return yield attempt(seed);
    } catch (e) {
      if (e && e.status === 401)
        return attempt(yield reseed(mediaId, seed, timeoutMs));
      throw e;
    }
  });
}
function siteParams(type, tmdbId, detail, season, episode) {
  const isTv = type === "tv";
  return {
    title: detail.title,
    mediaType: type,
    year: detail.year,
    totalSeasons: isTv ? detail.totalSeasons : 0,
    episodeId: isTv ? episode : 1,
    seasonId: isTv ? season : 1,
    tmdbId: Number(tmdbId),
    imdbId: detail.imdbId
  };
}
function fetchDetailParams(tmdbId, mediaType, signal) {
  return __async(this, null, function* () {
    const cacheKey = mediaType + ":" + tmdbId;
    const cached = detailCache.get(cacheKey);
    if (cached)
      return cached;
    try {
      const metaUrl = TMDB_META_API + "/" + mediaType + "/" + encodeURIComponent(tmdbId) + "?append_to_response=external_ids";
      const res = yield fetchWithTimeout(
        metaUrl,
        { headers: { "User-Agent": BROWSER_UA, Accept: "application/json" } },
        2e3,
        "Movy meta",
        signal
      );
      if (res.ok) {
        const d = yield res.json();
        if (d && typeof d === "object") {
          const isTv = mediaType === "tv";
          const rawTitle = isTv ? d.name || d.original_name : d.title || d.original_title;
          const dateStr = String((isTv ? d.first_air_date : d.release_date) || "");
          const yearMatch = /^(\d{4})/.exec(dateStr);
          const imdb = d.external_ids && d.external_ids.imdb_id || d.imdb_id;
          const totalSeasons = isTv ? Number.isInteger(d.number_of_seasons) ? d.number_of_seasons : Array.isArray(d.seasons) ? d.seasons.filter((st) => st && st.season_number > 0).length : void 0 : void 0;
          const out = {
            title: rawTitle ? encodeURIComponent(String(rawTitle)) : void 0,
            year: yearMatch ? parseInt(yearMatch[1], 10) : void 0,
            imdbId: imdb && /^tt\d+$/.test(imdb) ? imdb : void 0,
            totalSeasons
          };
          if (out.title || out.imdbId)
            detailCache.set(cacheKey, out);
          return out;
        }
      }
    } catch (_) {
      if (signal && signal.aborted)
        return {};
    }
    try {
      const res = yield fetchWithTimeout(
        SITE + "/" + mediaType + "/" + tmdbId,
        { headers: { "User-Agent": BROWSER_UA } },
        2500,
        "Movy html meta",
        signal
      );
      if (!res.ok)
        return {};
      const html = yield res.text();
      const m = html.match(/__NEXT_DATA__[^>]*>([\s\S]*?)<\/script>/);
      if (!m)
        return {};
      const details = JSON.parse(m[1]).props.pageProps.details || {};
      const out = {
        title: details.title ? encodeURIComponent(details.title) : void 0,
        year: details.year,
        imdbId: details.imdbId,
        totalSeasons: Array.isArray(details.seasons) ? details.seasons.length : void 0
      };
      if (out.title || out.imdbId)
        detailCache.set(cacheKey, out);
      return out;
    } catch (e) {
      return {};
    }
  });
}
function fetchSubtitles(tmdbId, mediaType, season, episode, signal) {
  return __async(this, null, function* () {
    try {
      let url = SUBS_API + "?id=" + encodeURIComponent(tmdbId);
      if (mediaType === "tv") {
        url += "&season=" + (season || 1) + "&episode=" + (episode || 1);
      }
      const res = yield fetchWithTimeout(
        url,
        { headers: { "User-Agent": BROWSER_UA } },
        3e3,
        "Movy subs",
        signal
      );
      if (!res.ok)
        return [];
      const list = yield res.json();
      if (!Array.isArray(list))
        return [];
      const seen = /* @__PURE__ */ new Set();
      const out = [];
      for (const item of list) {
        if (!item || !item.url)
          continue;
        const lang = item.language || "und";
        if (seen.has(lang))
          continue;
        seen.add(lang);
        out.push({
          url: item.url,
          language: lang,
          name: item.display || lang,
          headers: STREAM_HEADERS
        });
        if (out.length >= 20)
          break;
      }
      out.sort((a, b) => a.language === "en" ? -1 : b.language === "en" ? 1 : 0);
      return out;
    } catch (e) {
      return [];
    }
  });
}
function qualityLabel(raw) {
  const s = String(raw || "");
  const m = s.match(/(\d{3,4})/);
  if (m) {
    const n = parseInt(m[1], 10);
    if (n >= 2160)
      return "4K";
    return n + "p";
  }
  if (/4k|uhd/i.test(s))
    return "4K";
  return "Unknown";
}
function serverTitle(server) {
  return server.charAt(0).toUpperCase() + server.slice(1);
}
function walkFallback(servers, ask, o) {
  return new Promise((resolve) => {
    const hasTimers = typeof setTimeout === "function";
    let next = 0;
    let active = 0;
    let done = false;
    let grace = null;
    const finish = () => {
      if (done)
        return;
      done = true;
      if (grace && typeof clearTimeout === "function")
        clearTimeout(grace);
      if (o.onFinish) {
        try {
          o.onFinish();
        } catch (_) {
        }
      }
      resolve();
    };
    const stopLaunching = () => o.hasStreams() || o.state.rateLimited;
    const launch = () => {
      while (!done && !stopLaunching() && active < FALLBACK_CONCURRENCY && next < servers.length) {
        const remaining = o.left();
        if (remaining < MIN_BATCH_MS) {
          o.state.sawTimeout = true;
          break;
        }
        const srv = servers[next++];
        active++;
        ask(srv, Math.min(o.requestTimeoutMs, remaining)).then(
          (data) => {
            if (done || !data)
              return;
            const had = o.hasStreams();
            o.collect(data, srv);
            if (!had && o.hasStreams()) {
              if (hasTimers)
                grace = setTimeout(finish, FOUND_GRACE_MS);
              else
                finish();
            }
          },
          (err) => {
            if (!done)
              o.noteFailure(err);
          }
        ).catch((err) => {
          if (!done)
            o.noteFailure(err);
        }).then(() => {
          active--;
          if (done)
            return;
          if (o.state.rateLimited)
            return finish();
          if (!o.hasStreams())
            launch();
          if (active === 0)
            finish();
        });
      }
      if (active === 0)
        finish();
    };
    launch();
  });
}
function labelAutoRow(row, timeoutMs, signal) {
  return __async(this, null, function* () {
    try {
      const res = yield fetchWithTimeout(row.url, { headers: STREAM_HEADERS }, timeoutMs, "Movy master", signal);
      if (!res.ok)
        return;
      const variants = parseMasterPlaylist(yield res.text(), row.url).filter((v) => v.height);
      if (!variants.length)
        return;
      const top = qualityLabel(String(Math.max.apply(null, variants.map((v) => v.height))));
      const prefix = row.title.replace(/ - Auto( \(.*\))? HLS$/, "");
      if (variants.length === 1) {
        row.quality = top;
        row.name = row.name.replace(/ - Auto$/, " - " + top);
        row.title = prefix + " - " + top + " HLS";
      } else {
        row.title = prefix + " - Auto (up to " + top + ") HLS";
      }
    } catch (_) {
    }
  });
}
function getStreams(tmdbId, mediaType, season, episode, opts) {
  return __async(this, null, function* () {
    const hasAbort = typeof AbortController === "function" && typeof setTimeout === "function";
    const lookupController = hasAbort ? new AbortController() : null;
    const subsController = hasAbort ? new AbortController() : null;
    let fallbackController = null;
    const abortLookup = () => {
      if (lookupController && !lookupController.signal.aborted)
        lookupController.abort();
      if (subsController && !subsController.signal.aborted)
        subsController.abort();
      if (fallbackController && !fallbackController.signal.aborted)
        fallbackController.abort();
    };
    try {
      let collectSources2 = function(data, server) {
        if (!data)
          return;
        if (Array.isArray(data.subtitles) && data.subtitles.length && !payloadSubs.length) {
          payloadSubs = data.subtitles.filter((sub) => sub && (sub.url || sub.file)).map((sub) => ({
            url: sub.url || sub.file,
            language: sub.language || sub.lang || "und",
            name: sub.display || sub.label || sub.language || "Subtitle",
            headers: STREAM_HEADERS
          }));
        }
        if (data.playlist && !seenUrls.has(data.playlist)) {
          seenUrls.add(data.playlist);
          streams.push({
            name: "Movy " + serverTitle(server) + " - Auto (Master)",
            title: (type === "tv" ? "S" + String(s).padStart(2, "0") + "E" + String(ep).padStart(2, "0") : "Movie") + " - Auto (up to 4K) HLS",
            url: data.playlist,
            quality: "Auto",
            headers: STREAM_HEADERS,
            behaviorHints: {
              notWebReady: true,
              proxyHeaders: {
                request: STREAM_HEADERS
              }
            },
            subtitles: []
          });
        }
        const sources = Array.isArray(data.sources) ? data.sources : [];
        for (const src of sources) {
          if (!src || !src.url || seenUrls.has(src.url))
            continue;
          const isAuto = /^\s*auto\s*$/i.test(String(src.quality || ""));
          const isLangLabel = !isAuto && !/\d/.test(String(src.quality || ""));
          const q = isAuto ? "Auto" : isLangLabel ? "Unknown" : qualityLabel(src.quality);
          seenUrls.add(src.url);
          streams.push({
            name: "Movy " + serverTitle(server) + " - " + q,
            title: (type === "tv" ? "S" + String(s).padStart(2, "0") + "E" + String(ep).padStart(2, "0") : "Movie") + " - " + q + (isLangLabel ? " (" + String(src.quality) + ")" : "") + " HLS",
            url: src.url,
            quality: q,
            headers: STREAM_HEADERS,
            behaviorHints: {
              notWebReady: true,
              proxyHeaders: {
                request: STREAM_HEADERS
              }
            },
            subtitles: []
          });
          if (isAuto)
            autoRows.push(streams[streams.length - 1]);
        }
      };
      var collectSources = collectSources2;
      if (!tmdbId)
        return [];
      const cleanId = String(tmdbId).trim();
      if (!cleanId)
        return [];
      const budgetMs = opts && opts.budgetMs || LOOKUP_BUDGET_MS;
      const requestTimeoutMs = opts && opts.requestTimeoutMs || REQUEST_TIMEOUT_MS;
      const startedAt = Date.now();
      const left = () => budgetMs - (Date.now() - startedAt);
      const type = normalizeMediaType(mediaType);
      const s = type === "tv" ? Math.max(1, parseInt(season, 10) || 1) : null;
      const ep = type === "tv" ? Math.max(1, parseInt(episode, 10) || 1) : null;
      const cacheKey = type + ":" + cleanId + ":" + s + ":" + ep;
      const cached = streamCache.get(cacheKey);
      if (cached)
        return cached;
      const lookupSignal = lookupController ? lookupController.signal : void 0;
      const subsSignal = subsController ? subsController.signal : void 0;
      const isSyncRuntime = typeof setTimeout !== "function";
      let detail = {};
      let subsPromise = null;
      if (isSyncRuntime) {
        try {
          yield getSeed(cleanId, Math.min(requestTimeoutMs, left()));
        } catch (e) {
          console.warn("[Movy] seed failed for " + cacheKey + ": " + (e && e.message || e));
          streamCache.set(cacheKey, [], UNCERTAIN_EMPTY_TTL_MS);
          return [];
        }
        detail = (yield fetchDetailParams(cleanId, type).catch(() => ({}))) || {};
      } else {
        const detailPromise = fetchDetailParams(cleanId, type, lookupSignal);
        subsPromise = fetchSubtitles(cleanId, type, s, ep, subsSignal).catch(() => []);
        try {
          yield getSeed(cleanId, Math.min(requestTimeoutMs, left()));
        } catch (e) {
          console.warn("[Movy] seed failed for " + cacheKey + ": " + (e && e.message || e));
          streamCache.set(cacheKey, [], UNCERTAIN_EMPTY_TTL_MS);
          return [];
        }
        detail = (yield timeout(detailPromise, Math.max(1, Math.min(DETAIL_WAIT_MS, left()))).catch(() => ({}))) || {};
      }
      const params = siteParams(type, cleanId, detail, s, ep);
      const streams = [];
      const seenUrls = /* @__PURE__ */ new Set();
      const autoRows = [];
      let payloadSubs = [];
      const state = { sawTimeout: false, rateLimited: false };
      const noteFailure = (err) => {
        if (err && err.status === 429)
          state.rateLimited = true;
        if (/timeout/i.test(String(err && err.message || "")))
          state.sawTimeout = true;
      };
      const primaryResults = yield allSettled(
        PRIMARY_SERVERS.map(
          (srv) => fetchServerSources(srv, params, cleanId, Math.min(requestTimeoutMs, left()), lookupSignal)
        )
      );
      primaryResults.forEach((res, i) => {
        if (res.status === "fulfilled" && res.value)
          collectSources2(res.value, PRIMARY_SERVERS[i]);
        else
          noteFailure(res.reason);
      });
      if (!streams.length && !state.rateLimited) {
        fallbackController = hasAbort ? new AbortController() : null;
        const fbSignal = fallbackController ? fallbackController.signal : void 0;
        yield walkFallback(
          FALLBACK_SERVERS,
          (srv, ms) => fetchServerSources(srv, params, cleanId, ms, fbSignal),
          {
            left,
            requestTimeoutMs,
            collect: collectSources2,
            hasStreams: () => streams.length > 0,
            noteFailure,
            state,
            onFinish: () => {
              if (fallbackController && !fallbackController.signal.aborted)
                fallbackController.abort();
            }
          }
        );
      }
      const sawTimeout = state.sawTimeout;
      const rateLimited = state.rateLimited;
      if (autoRows.length && left() > 200) {
        yield Promise.all(
          autoRows.map((row) => labelAutoRow(row, Math.min(MASTER_PEEK_MS, left()), lookupSignal))
        );
      }
      if (!streams.length) {
        if (sawTimeout || rateLimited) {
          console.warn("[Movy] 0 streams for " + cacheKey + " (rateLimited=" + rateLimited + ", sawTimeout=" + sawTimeout + ")");
        }
        streamCache.set(cacheKey, [], sawTimeout || rateLimited ? UNCERTAIN_EMPTY_TTL_MS : EMPTY_TTL_MS);
        return [];
      }
      let subs = payloadSubs;
      if (subs.length) {
        if (subsController && !subsController.signal.aborted)
          subsController.abort();
      } else if (isSyncRuntime) {
        subs = yield fetchSubtitles(cleanId, type, s, ep).catch(() => []);
      } else {
        subs = yield timeout(subsPromise, Math.max(1, Math.min(2500, left()))).catch(() => []);
      }
      for (const st of streams)
        st.subtitles = subs || [];
      sortByQuality(streams);
      streamCache.set(cacheKey, streams);
      return streams;
    } catch (e) {
      console.error("[Movy] " + (e && e.message ? e.message : e));
      return [];
    } finally {
      abortLookup();
    }
  });
}
module.exports = { getStreams, fetchSubtitles };
