/**
 * Splits each FlyStream HLS master into one stream per variant plus an "Auto" row, the way the
 * Movy provider already does, so players (WuPlay, Nuvio) can pick 1080p / 720p instead of only
 * the master labelled with its top resolution.
 *
 * Observed masters (2026-11-08): `dseg=1` 4K sources list 3840x2160 / 1920x1080 / 1280x720; `cv=`
 * widescreen sources list 1920x800 / 1280x534 / 640x266. Audio is muxed into every variant
 * (CODECS carries mp4a, no EXT-X-MEDIA), so a variant URL plays on its own. A master that DOES
 * declare separate audio renditions is left unsplit: a lone variant would play without sound.
 *
 * Cost: one master fetch per source, all in parallel, bounded by `timeoutMs`. Any failure keeps
 * the original single row. Runs on the server / companion only (the TV receives the split list).
 * Time O(m) per master of m bytes (one regex pass), space O(v) for v variants.
 */

const { withTimeout } = require("../shared/provider-utils");
const { UpstreamCooldown, makeConcurrencyLimiter } = require("../shared/upstream-rate-limit");
const { FLYSTREAM_LOG } = require("./flystream-log-messages");
const { parseMasterPlaylist } = require("../shared/hls-master-playlist-parser");
const {
  FLYSTREAM_VARIANT_RE,
  FLYSTREAM_INDEX_RE,
  MAX_AUTO_VARIANTS,
  QUALITY_PROFILES,
  buildVariantUrl,
  buildAutoUrl,
} = require("../shared/hls-variant-playlist");

// Row URL for one variant: a real .m3u8 is used as is; FlyStream's disguised ".ts" variant playlists
// go through the server's single-variant master (see shared/hls-variant-playlist.js); any other
// shape returns null and the master is left whole.
function variantRowUrl(v) {
  if (/\.m3u8(?:[?#]|$)/i.test(v.url)) return v.url;
  if (FLYSTREAM_VARIANT_RE.test(v.url)) return buildVariantUrl(v.url, v.bandwidth, v.width, v.height);
  return null;
}

const SEPARATE_AUDIO_RE = /#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO[^\r\n]*URI=/;
const MASTER_TAG_RE = /#EXT-X-STREAM-INF/i;

/**
 * Computes a deterministic timeline fingerprint from a single-rendition media playlist's #EXTINF
 * durations (count + two 32-bit FNV-1a hashes over millisecond-rounded durations).
 * Pure ECMAScript (QuickJS/Hermes safe), O(m) single-pass regex scan, O(1) space.
 *
 * Returns null for master playlists, separate-audio playlists, or playlists with no #EXTINF lines.
 */
function hashMediaTimeline(text) {
  if (typeof text !== "string" || !text) return null;
  if (MASTER_TAG_RE.test(text) || SEPARATE_AUDIO_RE.test(text)) return null;
  const re = /^#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)/gm;
  let count = 0;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let m;
  while ((m = re.exec(text)) !== null) {
    const ms = Math.round(parseFloat(m[1]) * 1000);
    if (!isFinite(ms)) continue;
    count++;
    h1 = Math.imul(h1 ^ (ms & 0xffff), 0x01000193);
    h1 = Math.imul(h1 ^ ((ms >>> 16) & 0xffff), 0x01000193);
    h2 = Math.imul(h2 ^ (ms + count), 0x85ebca6b);
    h2 = Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35);
  }
  if (count === 0) return null;
  return count + ":" + (h1 >>> 0).toString(16) + ":" + (h2 >>> 0).toString(16);
}

// Quality class from a variant's resolution. Widescreen encodes keep the width of their class but
// a shorter height (1920x800 is a 1080p encode), so the larger of the width and height classes wins.
function qualityFromResolution(width, height) {
  const byHeight = (h) => (h >= 2000 ? 2160 : h >= 1300 ? 1440 : h >= 1000 ? 1080 : h >= 700 ? 720 : h >= 460 ? 480 : h ? 360 : 0);
  const byWidth = (w) => (w >= 3200 ? 2160 : w >= 2400 ? 1440 : w >= 1700 ? 1080 : w >= 1100 ? 720 : w >= 800 ? 480 : w ? 360 : 0);
  const p = Math.max(byHeight(height || 0), byWidth(width || 0));
  if (!p) return null;
  return p === 2160 ? "4K" : p + "p";
}

// "FlyStream S1 - 2160p" -> "FlyStream S1"
function namePrefix(name) {
  const i = name.lastIndexOf(" - ");
  return i > 0 ? name.slice(0, i) : name;
}

// Title is "FlyStream <name> · <quality>\n<quality> · <codec> · <size>". Line 1 loses the site's
// quality suffix (it named the master, not this row); line 2 is rebuilt for the row.
function titleFor(stream, label, extra) {
  const lines = String(stream.title || "").split("\n");
  const head = lines[0].replace(/ · (?:\d{3,4}p|4K|Auto)$/i, "");
  const rest = (lines[1] || "").split(" · ").slice(1);
  return [head, [label].concat(extra || [], rest).filter(Boolean).join(" · ")].join("\n");
}

// Title for a synthesized Auto row across separate single-quality sources: drop the source's
// per-file size (specific to one encode) while keeping codec and title.
function autoTitleFor(stream, label) {
  const lines = String(stream.title || "").split("\n");
  const head = lines[0].replace(/ · (?:\d{3,4}p|4K|Auto)$/i, "");
  const rest = (lines[1] || "")
    .split(" · ")
    .slice(1)
    .filter((part) => !stream.size || part !== stream.size);
  return [head, [label].concat(rest).filter(Boolean).join(" · ")].join("\n");
}

// FlyStream rate-limits per client IP, and the player shares this host's IP: every playlist fetched
// here counts against the player's own requests. Hence one fetch per source, a cap on parallel
// downloads, and no fetches at all for max(10 min, Retry-After) after a 429 (shared by all titles).
const MAX_CONCURRENT_FETCHES = 12;
const playlistCooldown = new UpstreamCooldown({ name: "FlyStream playlists", floorMs: 10 * 60 * 1000 });

/** True while the 429 cooldown is running. */
function isRateLimited() {
  return playlistCooldown.isActive();
}

// One playlist download, aborted at `hardMs` (headers + body). Resolves the body text, or null on
// non-2xx, 429, abort or network error; never rejects. Without AbortController (QuickJS/Hermes) the
// cap is a race and the body is left to finish.
function fetchPlaylistText(url, headers, hardMs) {
  if (isRateLimited()) return Promise.resolve(null);
  const hasAbort = typeof AbortController === "function" && typeof setTimeout === "function";
  const controller = hasAbort ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), hardMs) : null;
  const init = controller ? { headers: headers || {}, signal: controller.signal } : { headers: headers || {} };
  const work = fetch(url, init).then((res) => {
    const wasActive = playlistCooldown.isActive();
    if (playlistCooldown.observe(res)) {
      if (!wasActive) {
        const retryAfter = res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
        console.warn(...FLYSTREAM_LOG.playlistRateLimited(retryAfter, playlistCooldown.remainingMs()));
      }
      return null;
    }
    return res && res.ok ? res.text() : null;
  });
  const bounded = controller ? work : withTimeout(work, hardMs, "FlyStream master");
  return bounded
    .catch(() => null)
    .then((text) => {
      if (timer !== null && typeof clearTimeout === "function") clearTimeout(timer);
      return text;
    });
}

// Pure: one source's playlist body -> its rows, plus single-quality info for Auto grouping.
// `text` undefined = not downloaded by the soft deadline; null = download failed.
function rowsFromText(stream, text) {
  if (text === undefined) return { rows: [stream], single: null, timedOut: true };
  if (text == null || SEPARATE_AUDIO_RE.test(text)) return { rows: [stream], single: null, timedOut: false };
  const variants = parseMasterPlaylist(text, stream.url).filter((v) => v.url && (v.width || v.height));
  if (variants.length < 2) {
    const timelineHash = hashMediaTimeline(text);
    const single =
      timelineHash &&
      FLYSTREAM_INDEX_RE.test(stream.url) &&
      Object.prototype.hasOwnProperty.call(QUALITY_PROFILES, stream.quality)
        ? { stream, timelineHash, quality: stream.quality }
        : null;
    return { rows: [stream], single, timedOut: false };
  }
  const urls = variants.map(variantRowUrl);
  if (urls.some((u) => !u)) return { rows: [stream], single: null, timedOut: false };

  const prefix = namePrefix(stream.name);
  const rows = [];
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i];
    const q = qualityFromResolution(v.width, v.height);
    if (!q) continue;
    rows.push(
      Object.assign({}, stream, {
        name: `${prefix} - ${q}`,
        title: titleFor(stream, q, [v.width && v.height ? `${v.width}×${v.height}` : ""]),
        url: urls[i],
        quality: q,
      })
    );
  }
  if (rows.length < 2) return { rows: [stream], single: null, timedOut: false };
  const best = rows.reduce((a, b) => (rank(b.quality) > rank(a.quality) ? b : a)).quality;
  rows.push(
    Object.assign({}, stream, {
      name: `${prefix} - Auto`,
      title: titleFor(stream, `Auto (up to ${best})`),
      quality: "Auto",
    })
  );
  return { rows, single: null, timedOut: false };
}

function rank(q) {
  return q === "4K" ? 2160 : parseInt(q, 10) || 0;
}

/**
 * @param {Array} streams mapped FlyStream streams (each with url, name, title, headers)
 * @param {number} timeoutMs soft deadline for this answer; unfinished downloads keep running
 * @param {object} [info] in: { hardTimeoutMs } (default timeoutMs) caps each download.
 *   out: { hadTimeout, synthesizedAuto, rateLimited, late }. `late` is set when a download overran
 *   the soft deadline and hardTimeoutMs > timeoutMs; it resolves to the full expansion built from
 *   the same downloads.
 * @returns {Promise<Array>} variant rows + Auto row per splittable master, synthesized Auto row
 *   for aligned single-quality sources (2+ distinct qualities sharing one #EXTINF timeline),
 *   others unchanged; duplicate URLs dropped.
 *
 * Upstream requests per call: <= n (one per .m3u8 source), 0 while rate-limited.
 * Time O(n + Σm) for n sources of m bytes; peak in-flight downloads <= MAX_CONCURRENT_FETCHES.
 */
async function expandHlsVariants(streams, timeoutMs, info) {
  const out = info && typeof info === "object" ? info : {};
  const hardMs = Math.max(timeoutMs, Number(out.hardTimeoutMs) || 0);
  out.hadTimeout = false;
  out.synthesizedAuto = false;
  out.rateLimited = isRateLimited();
  out.late = null;
  if (out.rateLimited) return streams.slice();

  const limit = makeConcurrencyLimiter(MAX_CONCURRENT_FETCHES);
  const bodies = streams.map((s) =>
    /\.m3u8(?:[?#]|$)/i.test(s.url) ? limit(() => fetchPlaylistText(s.url, s.headers || {}, hardMs)) : Promise.resolve(null)
  );

  // One soft-deadline timer for the whole batch.
  const PENDING = {};
  let timer = null;
  const deadline =
    typeof setTimeout === "function" ? new Promise((r) => (timer = setTimeout(() => r(PENDING), timeoutMs))) : null;
  const firstTexts = await Promise.all(
    bodies.map((b) => (deadline ? Promise.race([b, deadline]) : b).then((t) => (t === PENDING ? undefined : t)))
  );
  if (timer !== null && typeof clearTimeout === "function") clearTimeout(timer);

  const first = assemble(streams, firstTexts);
  out.rateLimited = isRateLimited();
  out.hadTimeout = first.hadTimeout;
  out.synthesizedAuto = first.synthesizedAuto;
  if (first.hadTimeout && hardMs > timeoutMs) {
    out.late = Promise.all(bodies).then((texts) => assemble(streams, texts).rows);
  }
  return first.rows;
}

// Pure: rows for every source plus synthesized Auto rows. O(n + Σm) time.
function assemble(streams, texts) {
  const parts = streams.map((s, i) => rowsFromText(s, texts[i]));
  const out = [];
  const seen = new Set();
  const pushUnique = (s) => {
    const key = s.url + "|" + s.quality;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(s);
  };

  let hadTimeout = false;
  const singleGroups = new Map();
  for (const part of parts) {
    if (part.timedOut) hadTimeout = true;
    for (const s of part.rows) pushUnique(s);
    if (part.single) {
      let group = singleGroups.get(part.single.timelineHash);
      if (!group) {
        group = [];
        singleGroups.set(part.single.timelineHash, group);
      }
      group.push(part.single);
    }
  }

  let synthesizedAuto = false;
  for (const group of singleGroups.values()) {
    const byQuality = new Map();
    for (const item of group) {
      if (!byQuality.has(item.quality)) byQuality.set(item.quality, item);
    }
    if (byQuality.size < 2) continue;
    const entries = Array.from(byQuality.values())
      .sort((a, b) => rank(b.quality) - rank(a.quality))
      .slice(0, MAX_AUTO_VARIANTS);
    const autoUrl = buildAutoUrl(entries.map((e) => ({ url: e.stream.url, quality: e.quality })));
    if (!autoUrl) continue;
    const base = entries[0].stream;
    const best = entries[0].quality;
    const autoRow = Object.assign({}, base, {
      name: "FlyStream - Auto",
      title: autoTitleFor(base, `Auto (up to ${best})`),
      url: autoUrl,
      quality: "Auto",
    });
    delete autoRow.size;
    pushUnique(autoRow);
    synthesizedAuto = true;
  }
  return { rows: out, hadTimeout, synthesizedAuto };
}

// Clears the 429 cooldown (tests).
function resetRateLimit() {
  playlistCooldown.reset();
}

module.exports = { expandHlsVariants, qualityFromResolution, hashMediaTimeline, isRateLimited, resetRateLimit, MAX_CONCURRENT_FETCHES };
