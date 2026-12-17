/**
 * Low-priority niche-sources tier policy for Stremio / WuPlay router (#1045 / #12).
 *
 * Guarantees:
 *   1. Niche rows ALWAYS rank after major rows (Movy, 7Movies, FlyStream).
 *   2. VidQueen rows ALWAYS rank last of all (even below other niche rows).
 *   3. Configurable trigger strategy via NICHE_STRATEGY:
 *        - "hybrid"   (default, Strategy d): TMDB metadata pre-match in parallel + sequential
 *                     fallback only if majors are still weak on unmatched titles.
 *        - "weak"     (Strategy a): sequential fallback only after majors finish weak.
 *        - "prematch" (Strategy b): TMDB metadata pre-match only (parallel, 0 added latency).
 *        - "parallel" (Strategy c): run all enabled niche sources in parallel, keep only if weak.
 *        - "off":     disable all niche sources.
 *   4. Per-source on/off switches (NICHE_SWEETFOX, NICHE_NETPLAYZ) and per-source
 *      ActionBudget caps (NICHE_BUDGET_HOURLY, NICHE_BUDGET_DAILY) so niche sites never receive
 *      unbounded traffic.
 */

const { qualityRank } = require("../shared/provider-utils");
const { createActionBudget, positiveInt } = require("../host/action-budget");

const VALID_STRATEGIES = new Set(["hybrid", "weak", "prematch", "parallel", "off"]);
const NICHE_TAGS = ["SweetFox", "NetPlayz"];
const VIDQUEEN_RE = /vidqueen/i;

function resolveNicheStrategy(env) {
  const raw = String((env && env.NICHE_STRATEGY) || "hybrid").trim().toLowerCase();
  return VALID_STRATEGIES.has(raw) ? raw : "hybrid";
}

function isNicheSourceEnabled(tag, env) {
  if (!env) return true;
  const key = "NICHE_" + String(tag || "").toUpperCase();
  return env[key] !== "0" && env[key] !== "false";
}

/**
 * Returns true when major providers (Movy, 7Movies, FlyStream) returned weak coverage:
 *   - TV episode with 0 rows, OR
 *   - fewer than 2 playable rows, OR
 *   - no row at 1080p or higher (qualityRank >= 4).
 */
function isMajorWeak(majorStreams, normType) {
  const list = Array.isArray(majorStreams) ? majorStreams : [];
  if (normType === "tv" && list.length === 0) return true;
  if (list.length < 2) return true;
  return !list.some((s) => s && qualityRank(s.quality) >= 4);
}

/**
 * Selects niche providers that match a title's TMDB metadata before upstream lookup:
 *   - Vietnamese original language -> NetPlayz (Blue VN direct HLS; racz.to dropped)
 *   - Stand-up comedy keyword/genre/title -> NetPlayz (Bongx direct MP4)
 *   - TV series -> SweetFox
 */
function matchNicheProviders(meta, normType) {
  const m = meta && typeof meta === "object" ? meta : {};
  const lang = String(m.originalLanguage || m.original_language || "").trim().toLowerCase();
  const genres = Array.isArray(m.genres) ? m.genres.map((g) => String(g && (g.name || g)).toLowerCase()) : [];
  const keywords = Array.isArray(m.keywords) ? m.keywords.map((k) => String(k && (k.name || k.id || k)).toLowerCase()) : [];
  const title = String(m.title || "").toLowerCase();

  const isStandup =
    keywords.some((k) => /stand[- ]?up|^9716$/.test(k)) ||
    genres.some((g) => /stand[- ]?up/.test(g)) ||
    /\bstand[- ]?up\b/.test(title);

  const out = [];
  if (lang === "vi") out.push("NetPlayz");
  if (isStandup && !out.includes("NetPlayz")) out.push("NetPlayz");
  if (normType === "tv" && !out.includes("SweetFox")) out.push("SweetFox");
  return out;
}

function isVidQueenStream(stream) {
  if (!stream || typeof stream !== "object") return false;
  return VIDQUEEN_RE.test(
    String(stream.name || "") + " " + String(stream.title || "") + " " + String(stream.url || "")
  );
}

/**
 * Orders combined streams strictly as:
 *   1. Non-VidQueen major rows (preserving provider order)
 *   2. Non-VidQueen niche rows (preserving provider order)
 *   3. VidQueen rows last of all (major then niche)
 */
function orderTieredStreams(majorStreams, nicheStreams) {
  const majors = [];
  const niches = [];
  const vidqueen = [];

  for (const s of Array.isArray(majorStreams) ? majorStreams : []) {
    if (isVidQueenStream(s)) vidqueen.push(s);
    else majors.push(s);
  }
  for (const s of Array.isArray(nicheStreams) ? nicheStreams : []) {
    if (isVidQueenStream(s)) vidqueen.push(s);
    else niches.push(s);
  }
  return majors.concat(niches, vidqueen);
}

/**
 * Creates per-source ActionBudget caps for each niche provider.
 * Refuses over-cap requests immediately (never queues or retries).
 */
function createNicheBudgets(env) {
  const perHour = positiveInt(env && env.NICHE_BUDGET_HOURLY, 30);
  const perDay = positiveInt(env && env.NICHE_BUDGET_DAILY, 100);
  const map = {};
  for (const tag of NICHE_TAGS) {
    map[tag] = createActionBudget({
      label: `Niche ${tag} lookups`,
      perHour,
      perDay,
    });
  }
  return {
    allow(tag) {
      const b = map[tag];
      if (!b) return { ok: true };
      const r = b.trySpend(1);
      if (!r.ok) console.warn(`[NicheBudget] refused ${tag}: ${r.reason}`);
      return r;
    },
    state() {
      const out = {};
      for (const tag of NICHE_TAGS) out[tag] = map[tag].state();
      return out;
    },
  };
}

module.exports = {
  NICHE_TAGS,
  resolveNicheStrategy,
  isNicheSourceEnabled,
  isMajorWeak,
  matchNicheProviders,
  isVidQueenStream,
  orderTieredStreams,
  createNicheBudgets,
};
