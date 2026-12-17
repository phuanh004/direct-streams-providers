/**
 * Niche-tier provider adapters for SweetFox and NetPlayz (#12).
 *
 * Kept under src/stremio/ (not src/<name>/index.js) so build.js does not emit unregistered
 * Nuvio plugin bundles until direct stream resolvers are finalized and approved.
 *
 * Captured JS-bundle & watch-page architecture (2026-12-18):
 *   - sweetfox.st : TMDB-keyed SPA (#watch/{type}/{tmdbId}?s=&e=, /data/uhd.json, /tmdb/...).
 *                   kino.js delegates playback to third-party embed iframes (player.vidqueen.st ->
 *                   q.vidgold.vip + Turnstile, player.cinezo.live, vidora.ac, vidlink.pro, etc.).
 *   - netplayz.icu: Next.js app; Cloudflare-blocked on headless browsers, loads HTTP 200 on
 *                   residential headed Chromium.
 *   - racz.to     : DROPPED — Next.js chunks + live checks confirmed it calls the exact same 18
 *                   api.wecollege.net servers and subtitles.vidy.st stack as Movy (duplicating it
 *                   would double rate-limit risk for identical stream URLs).
 *
 * Each adapter formats resolved streams with `[Niche] <Source> - <quality>` naming and ExoPlayer
 * behaviorHints.proxyHeaders.request, and safely returns [] when no direct stream resolver is
 * configured (never fabricates streams, never bypasses challenges).
 */

const MEDIA_UA = "okhttp/4.12.0";

function formatNicheStream(sourceTag, raw, origin) {
  if (!raw || typeof raw.url !== "string" || !/^https?:\/\//i.test(raw.url)) return null;
  const quality = String(raw.quality || "Auto");
  const headers = Object.assign(
    { "User-Agent": MEDIA_UA, Referer: origin + "/", Origin: origin },
    raw.headers || {}
  );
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

async function getSweetFoxStreams() {
  return [];
}

async function getNetPlayzStreams() {
  return [];
}

module.exports = {
  formatNicheStream,
  parseSweetFoxUhdIndex,
  getSweetFoxStreams,
  getNetPlayzStreams,
};
