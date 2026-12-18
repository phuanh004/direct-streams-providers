/**
 * Niche-tier provider adapters for SweetFox and NetPlayz (#12).
 *
 * Kept under src/stremio/ (not src/<name>/index.js) so build.js does not emit unregistered
 * Nuvio plugin bundles until direct stream resolvers are finalized and approved.
 *
 * Captured JS-bundle & watch-page architecture (2026-12-18):
 *   - netplayz.icu: LIVE pure-HTTP extractor (src/stremio/netplayz-client.js) covering:
 *                   (1) Bongx (h5-api.aoneroom.com + hub.netplayz.top?route=bongx4) -> direct MP4
 *                       streams up to 4K/1080p + captions (movies, TV, stand-up specials).
 *                   (2) Blue VN (hub.netplayz.top?route=blue -> freetube.com.mx -> moviking ->
 *                       cdn.kaxate.fun) -> direct HLS + subtitles for Vietnamese titles.
 *   - sweetfox.st : LIVE pure-HTTP adapter (src/stremio/sweetfox-client.js) backed solely by
 *                   the non-Turnstile Punkflix JSON API (punkflix.net/{movie,tv}/...json ->
 *                   fMP4/CMAF HLS v7 up to 4K + VTT subtitles). q.vidgold.vip (VidQueen/VidGold/
 *                   VidMario Turnstile-gated), Vidora (HTTP 403 + PoW), VidUp (binary VM), and
 *                   Cinezo/VidCine (Cloudflare 403) are NEVER called. Fails fast on 403/404 with
 *                   no retries.
 *   - racz.to     : DROPPED — shares Movy's exact 18 api.wecollege.net servers and subtitles.vidy.st.
 *
 * Each adapter formats resolved streams with `[Niche] <Source> - <quality>` naming and ExoPlayer
 * behaviorHints.proxyHeaders.request, and safely returns [] when no direct stream resolver is
 * available (never fabricates streams, never bypasses challenges).
 */

const {
  fetchNicheMetadata,
  getNetPlayzStreams: fetchNetPlayzStreamsRaw,
} = require("./netplayz-client");
const {
  getSweetFoxStreams: fetchSweetFoxStreamsRaw,
} = require("./sweetfox-client");

const MEDIA_UA = "okhttp/4.12.0";

function formatNicheStream(sourceTag, raw, origin) {
  if (!raw || typeof raw.url !== "string" || !/^https?:\/\//i.test(raw.url)) return null;
  const quality = String(raw.quality || "Auto");
  const baseHeaders = { "User-Agent": MEDIA_UA };
  if (origin && !raw.omitOriginHeaders) {
    baseHeaders.Referer = origin + "/";
    baseHeaders.Origin = origin;
  }
  const headers = Object.assign(baseHeaders, raw.headers || {});
  const label = raw.embedHost ? `${sourceTag} (${raw.embedHost})` : sourceTag;
  return {
    name: `[Niche] ${label} - ${quality}`,
    title: `${raw.title || label} · ${quality}`,
    url: raw.url,
    quality,
    headers,
    behaviorHints: {
      notWebReady: true,
      proxyHeaders: { request: headers },
    },
    subtitles: Array.isArray(raw.subtitles) ? raw.subtitles : [],
  };
}

/**
 * Parses SweetFox /data/uhd.json index payload into a lookup set of TMDB IDs.
 * Verified against live 2026-12-18 capture (keys: generatedAt, counts, movies, tv, ns).
 */
function parseSweetFoxUhdIndex(json) {
  if (!json || typeof json !== "object") return { movies: new Set(), tv: new Set() };
  const toSet = (arr) =>
    new Set(
      (Array.isArray(arr) ? arr : [])
        .map((x) => (x && typeof x === "object" ? x.id || x.tmdbId : x))
        .filter((v) => v != null && v !== "")
        .map(String)
    );
  return { movies: toSet(json.movies), tv: toSet(json.tv) };
}

/**
 * SweetFox pure-HTTP Punkflix adapter: returns direct HLS (up to 4K) + VTT subtitles on hits,
 * fails fast on 403/404 with zero retries, and never touches Turnstile-gated q.vidgold.vip.
 */
async function getSweetFoxStreams(tmdbId, mediaType = "movie", season = 1, episode = 1, meta = null, opts = {}) {
  return fetchSweetFoxStreamsRaw(
    tmdbId,
    mediaType,
    season,
    episode,
    meta,
    Object.assign({ formatStream: formatNicheStream }, opts || {})
  );
}

async function getNetPlayzStreams(tmdbId, mediaType = "movie", season = 1, episode = 1, meta = null, opts = {}) {
  return fetchNetPlayzStreamsRaw(
    tmdbId,
    mediaType,
    season,
    episode,
    meta,
    Object.assign({ formatStream: formatNicheStream }, opts || {})
  );
}

module.exports = {
  formatNicheStream,
  parseSweetFoxUhdIndex,
  fetchNicheMetadata,
  getSweetFoxStreams,
  getNetPlayzStreams,
};
