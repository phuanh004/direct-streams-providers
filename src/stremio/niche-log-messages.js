/**
 * Niche-tier log message map (SweetFox, NetPlayz): every console line those clients print,
 * keyed by event. Journal greps match this text, so change wording here only.
 */
const errText = (err) => (err && err.message ? err.message : String(err));

const SWEETFOX_LOG = {
  emptyResponse: (key) => `[SweetFox] Punkflix empty response for ${key}`,
  forbidden: (key) => `[SweetFox] Punkflix HTTP 403 (fail-fast, no retry) for ${key}`,
  httpError: (status, key) => `[SweetFox] Punkflix HTTP ${status} for ${key}`,
  rateLimited: (retryAfter, cooldownMs) =>
    `[SweetFox] Punkflix HTTP 429 (Retry-After: ${retryAfter == null ? "none" : retryAfter}); no Punkflix lookups for ${Math.round(cooldownMs / 1000)}s`,
  streamsFound: (n, key, quality) => `[SweetFox] ${n} stream(s) for ${key} (${quality})`,
  lookupFailed: (key, err) => `[SweetFox] Punkflix lookup failed for ${key}: ${errText(err)}`,
};

const NETPLAYZ_LOG = {
  metadataHttp: (status, key) => `[NetPlayz] metadata HTTP ${status} for ${key}`,
  metadataFailed: (key, err) => `[NetPlayz] metadata failed for ${key}: ${errText(err)}`,
  bongxSearchFailed: (keyword, why) => `[NetPlayz] Bongx search failed for "${keyword}": ${why || "unknown"}`,
  bongxHubFailed: (keyword, subjectId, why) =>
    `[NetPlayz] Bongx hub failed for "${keyword}" (${subjectId}): ${why || "no sources"}`,
  blueHubFailed: (title, why) => `[NetPlayz] Blue VN hub failed for "${title}": ${why || "unknown"}`,
  blueStageFailed: (stage, title, detail) => `[NetPlayz] Blue VN failed at ${stage} for "${title}"${detail ? " " + detail : ""}`,
  blueTokensFailed: (title, why) => `[NetPlayz] Blue VN failed at moviking tokens for "${title}": ${why || "empty"}`,
  streamsFound: (n, key) => `[NetPlayz] ${n} stream(s) for ${key}`,
  lookupFailed: (key, err) => `[NetPlayz] lookup failed for ${key}: ${errText(err)}`,
};

module.exports = { SWEETFOX_LOG, NETPLAYZ_LOG, errText };
