/**
 * Request headers a subtitle host requires, keyed by EXACT hostname. The subtitle proxy adds them
 * only for https subtitle files (.vtt / .srt) on a listed host, and the values are fixed here:
 * nothing from a client request can add, change or redirect them, so the proxy cannot be used to
 * send arbitrary headers to arbitrary hosts.
 *
 * media.punkflix.net answers 403 to a subtitle request without Origin/Referer of its player.
 */
const { PUNKFLIX_REFERER_ORIGIN } = require("./sweetfox-client");

const SUBTITLE_HOST_HEADERS = Object.freeze({
  "media.punkflix.net": Object.freeze({ Origin: PUNKFLIX_REFERER_ORIGIN, Referer: PUNKFLIX_REFERER_ORIGIN + "/" }),
});

const SUBTITLE_PATH_RE = /\.(?:vtt|srt)$/i;

/**
 * Headers to send for this subtitle URL, or null when it needs none (or is not eligible).
 * O(1): one URL parse and one map lookup.
 */
function subtitleHeadersFor(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ""));
  } catch (_) {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  if (!SUBTITLE_PATH_RE.test(u.pathname)) return null;
  const host = u.hostname.toLowerCase();
  return Object.prototype.hasOwnProperty.call(SUBTITLE_HOST_HEADERS, host) ? SUBTITLE_HOST_HEADERS[host] : null;
}

module.exports = { SUBTITLE_HOST_HEADERS, subtitleHeadersFor };
