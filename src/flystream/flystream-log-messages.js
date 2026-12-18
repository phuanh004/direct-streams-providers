/**
 * FlyStream log message map: every console line the provider prints, keyed by event.
 * Text is part of the ops contract (journal greps match it), so change wording here only.
 */
const P = "[FlyStream]";

const FLYSTREAM_LOG = {
  browserFallback: (err) => [`${P} challengeBrowser error, falling back to fetch:`, err],
  endpointGated: (status, url) => [`${P} Endpoint gated (${status}) on ${url}`],
  apiFailed: (reason, key) => [`${P} API call failed (${reason}) for ${key}`],
  recoveryRetry: (summary, key) => [`${P} retry after session recovery: ${summary} for ${key}`],
  lateResultCached: (n, key) => [`${P} late result cached: ${n} stream(s) for ${key}`],
  streamsFound: (n, key) => [`${P} ${n} stream(s) for ${key}`],
  lateAutoCached: (n, key) => [`${P} late Auto synthesis cached: ${n} stream(s) for ${key}`],
  splitSkippedCooldown: (key) => [`${P} playlist split skipped (429 cooldown) for ${key}`],
  playlistRateLimited: (retryAfter, cooldownMs) => [
    `${P} playlist fetch got 429 (Retry-After: ${retryAfter == null ? "none" : retryAfter}); no playlist fetches for ${Math.round(cooldownMs / 1000)}s`,
  ],
};

module.exports = { FLYSTREAM_LOG };
