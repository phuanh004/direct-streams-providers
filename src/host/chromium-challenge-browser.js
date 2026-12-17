/**
 * Node-only `challengeBrowser` host for server.js, backed by a real, unmodified Chromium
 * (playwright-core driving the system browser, e.g. /usr/bin/chromium on the Raspberry Pi).
 *
 * Providers already look for a host `challengeBrowser.execute(url, opts)` (the SkyStream /
 * webview contract). On a self-hosted server there is no app webview, so this module supplies
 * one: each call opens a tab in one persistent browser profile, loads the URL like any visitor,
 * lets the site's own interstitial (e.g. an Anubis "making sure you're not a bot" page) run its
 * JavaScript and redirect, then evaluates `opts.evaluateJs` on the final page.
 *
 * Deliberately NOT done: no stealth patches, no User-Agent / fingerprint spoofing, no solving
 * challenges outside the page. If the site does not let this browser through, the call fails.
 *
 * Not bundled into providers/*.js (src/host has no index.js, so build.js skips it).
 *
 * Env:
 *   CHALLENGE_BROWSER_PATH      Chromium binary (default /usr/bin/chromium)
 *   CHALLENGE_BROWSER_PROFILE   profile dir (default /tmp/dsp-challenge-browser, RAM on the Pi)
 *   CHALLENGE_BROWSER_HEADLESS  "0" for a headed browser (run under xvfb-run)
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createSessionRecovery } = require("./challenge-browser-session-recovery");
const { createActionBudget, positiveInt } = require("./action-budget");

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TABS = 2;
// Interstitial markers: Anubis serves its challenge under /.within.website/ with this title.
const INTERSTITIAL_URL = /\/\.within\.website\//;
const INTERSTITIAL_TITLE = /not a bot|checking your browser|ddos-guard/i;

let contextPromise = null;
let activeTabs = 0;
const waiters = [];
let waiterHead = 0;

function loadBrowserEngine() {
  try {
    return require("patchright");
  } catch (_) {
    try {
      return require("playwright-core");
    } catch (e) {
      throw new Error("Neither patchright nor playwright-core is installed (npm i patchright)");
    }
  }
}

function resolveProfileDir() {
  if (process.env.CHALLENGE_BROWSER_PROFILE) return process.env.CHALLENGE_BROWSER_PROFILE;
  const homeConfig = process.env.HOME ? process.env.HOME + "/.config/dsp-challenge-browser" : null;
  return homeConfig || "/tmp/dsp-challenge-browser";
}

function resolveDisplay() {
  if (process.env.CHALLENGE_BROWSER_HEADLESS === "1") return;
  if (!process.env.DISPLAY && fs.existsSync("/tmp/.X11-unix/X0")) process.env.DISPLAY = ":0";
  if (!process.env.XAUTHORITY) {
    const homeDir = process.env.HOME || (typeof os.homedir === "function" ? os.homedir() : "");
    const homeAuth = homeDir ? path.join(homeDir, ".Xauthority") : null;
    if (homeAuth && fs.existsSync(homeAuth)) {
      process.env.XAUTHORITY = homeAuth;
    }
  }
}

function getContext() {
  if (!contextPromise) {
    resolveDisplay();
    const { chromium } = loadBrowserEngine();
    const execPath =
      process.env.CHALLENGE_BROWSER_PATH ||
      (typeof chromium.executablePath === "function" ? chromium.executablePath() : "/usr/bin/chromium");
    const profileDir = resolveProfileDir();
    const headless = process.env.CHALLENGE_BROWSER_HEADLESS === "1";
    contextPromise = chromium
      .launchPersistentContext(profileDir, {
        executablePath: execPath,
        headless: headless,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
        ],
      })
      .then((ctx) => {
        // A crashed/closed browser is relaunched on the next call.
        ctx.on("close", () => {
          contextPromise = null;
          cachedUserAgent = "";
        });
        return ctx;
      })
      .catch((err) => {
        contextPromise = null;
        throw err;
      });
  }
  return contextPromise;
}

// At most MAX_TABS pages at once: a Pi 4 has 4 cores and every tab runs page JS.
async function acquireTab() {
  if (activeTabs < MAX_TABS) {
    activeTabs++;
    return;
  }
  await new Promise((resolve) => waiters.push(resolve));
  activeTabs++;
}
function releaseTab() {
  activeTabs--;
  if (waiterHead < waiters.length) {
    const next = waiters[waiterHead];
    waiters[waiterHead++] = undefined;
    if (waiterHead >= waiters.length) {
      waiters.length = 0;
      waiterHead = 0;
    }
    if (next) next();
  }
}

async function onInterstitial(page) {
  if (INTERSTITIAL_URL.test(page.url())) return true;
  const title = await page.title().catch(() => "");
  return INTERSTITIAL_TITLE.test(title);
}

// Kept tabs for `reuse: true`: one open page per URL, so repeated same-origin work (an in-page
// fetch of a JSON API, as the site's own scripts do) skips a full page load per call.
const keptPages = new Map();

async function openKeptPage(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(1, deadline - Date.now());
  const ctx = await getContext();
  const page = await ctx.newPage();
  page.on("close", () => keptPages.delete(url));
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: left() });
    while (await onInterstitial(page)) {
      if (Date.now() >= deadline) throw new Error("interstitial did not clear in " + timeoutMs + "ms");
      await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: left() }).catch(() => {});
    }
    return page;
  } catch (err) {
    await page.close().catch(() => {});
    throw err;
  }
}

function formatCookieHeader(cookies) {
  if (!Array.isArray(cookies) || cookies.length === 0) return "";
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}

// The browser's UA is fixed for the life of a launched context (patchright advises against
// overriding it), so it is read once per context and reused: one CDP evaluate round-trip
// per execute() saved. Reset when the context closes, since a relaunch may change it.
let cachedUserAgent = "";

async function readUserAgent(page) {
  if (cachedUserAgent) return cachedUserAgent;
  const ua = await page.evaluate(() => navigator.userAgent).catch(() => "");
  if (ua) cachedUserAgent = ua;
  return ua;
}

// Cookies are re-read every call on purpose: the site rotates them (Anubis / DDoS-Guard).
async function extractSessionHeaders(page, url) {
  const ctx = page.context();
  const [cookiesList, userAgent] = await Promise.all([ctx.cookies(url).catch(() => []), readUserAgent(page)]);
  return { cookies: formatCookieHeader(cookiesList), userAgent: userAgent };
}

async function executeOnKeptPage(url, options) {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  let entry = keptPages.get(url);
  if (!entry) {
    entry = openKeptPage(url, timeoutMs);
    keptPages.set(url, entry);
    entry.catch(() => keptPages.delete(url));
  }
  const page = await entry;
  if (await onInterstitial(page)) {
    // The site re-challenged this tab; drop it so the next call opens a fresh one.
    keptPages.delete(url);
    await page.close().catch(() => {});
    throw new Error("kept page is on an interstitial again");
  }
  const evaluateCapMs = options.evaluateCapMs || Math.max(timeoutMs * 3, 25000);
  let evalTimer;
  let result;
  try {
    result = await Promise.race([
      page.evaluate(options.evaluateJs || "document.documentElement.outerHTML"),
      new Promise((_, reject) => {
        evalTimer = setTimeout(
          () => reject(new Error("kept page evaluate timed out after " + evaluateCapMs + "ms")),
          evaluateCapMs
        );
      }),
    ]);
  } catch (err) {
    if (err && /kept page evaluate timed out/.test(err.message || "")) {
      keptPages.delete(url);
      await page.close().catch(() => {});
    }
    throw err;
  } finally {
    if (evalTimer) clearTimeout(evalTimer);
  }
  const session = await extractSessionHeaders(page, url);
  return {
    result: result,
    status: 200,
    finalUrl: page.url(),
    cookies: session.cookies,
    userAgent: session.userAgent,
  };
}

// Drops every kept tab (e.g. after the site starts refusing them).
async function resetKeptPages() {
  const entries = [...keptPages.values()];
  keptPages.clear();
  for (const e of entries) {
    const page = await e.catch(() => null);
    if (page) await page.close().catch(() => {});
  }
}

/**
 * Loads `url` in a browser tab and evaluates `opts.evaluateJs` (a JS expression string; a
 * returned Promise is awaited) on the final page. Resolves { result, status, finalUrl };
 * `status` is the HTTP status of the last document load. Rejects on timeout, browser failure,
 * or an interstitial that never clears. `opts.reuse` keeps the tab open for later calls.
 */
async function execute(url, opts) {
  const options = opts || {};
  if (options.reuse) return executeOnKeptPage(url, options);
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(1, deadline - Date.now());

  await acquireTab();
  let page = null;
  try {
    const ctx = await getContext();
    page = await ctx.newPage();
    let lastStatus = null;
    page.on("response", (res) => {
      if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) lastStatus = res.status();
    });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: left() });

    // Let the site's own interstitial finish and navigate back to the target.
    while (await onInterstitial(page)) {
      if (Date.now() >= deadline) throw new Error("interstitial did not clear in " + timeoutMs + "ms");
      await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: left() }).catch(() => {});
    }

    if (options.waitForSelector) {
      await page.waitForSelector(options.waitForSelector, { timeout: left() });
    }
    const result = await page.evaluate(options.evaluateJs || "document.documentElement.outerHTML");
    const session = await extractSessionHeaders(page, url);
    return {
      result: result,
      status: lastStatus,
      finalUrl: page.url(),
      cookies: session.cookies,
      userAgent: session.userAgent,
    };
  } finally {
    if (page) await page.close().catch(() => {});
    releaseTab();
  }
}

async function getCookies(url = "https://flystream.net") {
  const ctx = await getContext();
  const cookiesList = await ctx.cookies(url).catch(() => []);
  return formatCookieHeader(cookiesList);
}

// Cached UA, else read from an already open page, else from a short-lived tab that goes
// through acquireTab like every other tab (it used to bypass MAX_TABS on the Pi).
async function getUserAgent() {
  if (cachedUserAgent) return cachedUserAgent;
  const ctx = await getContext();
  const pages = ctx.pages();
  if (pages.length > 0) return readUserAgent(pages[0]);
  await acquireTab();
  let page = null;
  try {
    page = await ctx.newPage();
    return await readUserAgent(page);
  } catch (_) {
    return "";
  } finally {
    if (page) await page.close().catch(() => {});
    releaseTab();
  }
}

// Opens the site once so a later API call finds the profile already past the interstitial.
async function warmUp(url) {
  const t0 = Date.now();
  try {
    const r = await execute(url, { evaluateJs: "document.title", timeoutMs: 45000 });
    console.log(`[ChallengeBrowser] warm-up ${url} -> ${r.status} "${r.result}" in ${Date.now() - t0}ms`);
    return true;
  } catch (err) {
    console.warn(`[ChallengeBrowser] warm-up ${url} failed after ${Date.now() - t0}ms:`, err.message || err);
    return false;
  }
}

// The session a restart rebuilds: the page that passes the site's bot check, and the kept tab
// later calls run in. Set by startSession(), reused by recovery.
let sessionUrls = null;
let sessionStartedAt = 0;

/**
 * Startup sequence, also run by recovery: warm up on `warmUrl`, then open the kept tab on
 * `keepUrl`. Resolves true when both succeeded. Never rejects.
 */
async function startSession(urls) {
  if (urls && urls.warmUrl && urls.keepUrl) sessionUrls = { warmUrl: urls.warmUrl, keepUrl: urls.keepUrl };
  if (!sessionUrls) return false;
  sessionStartedAt = Date.now();
  const warmed = await warmUp(sessionUrls.warmUrl);
  try {
    await execute(sessionUrls.keepUrl, { reuse: true, evaluateJs: "document.title", timeoutMs: 30000 });
    console.log("[ChallengeBrowser] API tab ready");
    return warmed;
  } catch (err) {
    console.warn("[ChallengeBrowser] API tab warm-up failed:", (err && err.message) || err);
    return false;
  }
}

// What a manual service restart does, minus the process: close the browser (kept tabs
// included), relaunch on the same persistent profile, run the startup sequence again.
// Debug snapshot before a restart: what the refused session looked like. Cookie NAMES only, never
// values (they are live credentials for the site).
async function logSessionSnapshot() {
  try {
    const ageMin = sessionStartedAt ? Math.round((Date.now() - sessionStartedAt) / 60000) : null;
    let names = "not read";
    if (contextPromise && sessionUrls) {
      const ctx = await contextPromise.catch(() => null);
      const list = ctx ? await ctx.cookies(sessionUrls.warmUrl).catch(() => null) : null;
      if (list) names = list.length ? list.map((c) => c.name + (c.expires > 0 ? "@exp" + new Date(c.expires * 1000).toISOString() : "@session")).join(", ") : "none";
    }
    console.warn(
      `[SessionRecovery] snapshot before restart: session age ${ageMin === null ? "unknown" : ageMin + " min"}, ` +
        `kept tabs ${keptPages.size}, cookies [${names}]`
    );
  } catch (err) {
    console.warn("[SessionRecovery] snapshot failed:", (err && err.message) || err);
  }
}

async function restartSession() {
  await logSessionSnapshot();
  await close();
  return startSession();
}

// Hard caps on upstream work (action-budget.js), sized from the Pi's journal 2026-11-28..12-10:
// busiest hour 19 lookups, busiest day 23 (typical 7-18). The lookup hourly cap is 60, not 30,
// because Stremio looks a title up as soon as its detail page opens, before anything plays.
// Override deliberately through the environment.
const env = (typeof process !== "undefined" && process.env) || {};
const STATE_DIR = env.DSP_STATE_DIR || path.join(os.homedir(), ".config", "dsp");
const RESTARTS_FILE = path.join(STATE_DIR, "session-restarts.json");

function loadRestartStamps() {
  try {
    const data = JSON.parse(fs.readFileSync(RESTARTS_FILE, "utf8"));
    return Array.isArray(data.restarts) ? data.restarts : [];
  } catch (_) {
    return [];
  }
}

// Persisted so a crash loop (systemd restarting the process) cannot reset the daily cap.
function saveRestartStamps(stamps) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(RESTARTS_FILE, JSON.stringify({ restarts: stamps }), { mode: 0o600 });
  } catch (err) {
    console.warn("[ChallengeBrowser] could not persist restart count:", (err && err.message) || err);
  }
}

const restartsPerDay = positiveInt(env.FLYSTREAM_RESTARTS_DAILY, 3);
const budgets = {
  "flystream-api": createActionBudget({
    label: "FlyStream API lookups",
    perHour: positiveInt(env.FLYSTREAM_BUDGET_HOURLY, 60),
    perDay: positiveInt(env.FLYSTREAM_BUDGET_DAILY, 150),
  }),
  "stremio-playlist": createActionBudget({
    label: "Stremio playlist fetches",
    perHour: positiveInt(env.STREMIO_PLAYLIST_BUDGET_HOURLY, 60),
    perDay: positiveInt(env.STREMIO_PLAYLIST_BUDGET_DAILY, 300),
  }),
};
// Restarts: the backoff spaces them out; this caps them per rolling day.
const restartBudget = createActionBudget({
  label: "automatic session restarts",
  perHour: restartsPerDay,
  perDay: restartsPerDay,
  stamps: loadRestartStamps(),
  onChange: saveRestartStamps,
});

const recheckHours = positiveInt(env.FLYSTREAM_RECHECK_HOURS, 6);
const recovery = createSessionRecovery({ restart: restartSession, restartBudget, recheckAfterMs: recheckHours * 60 * 60 * 1000 });

/**
 * Spends one unit of the named budget. Returns { ok: true } or { ok: false, reason }; the caller
 * refuses the request (nothing is queued or retried). Unknown kinds are allowed.
 */
function allow(kind) {
  const b = budgets[kind];
  if (!b) return { ok: true };
  const r = b.trySpend(1);
  if (!r.ok) console.warn(`[Budget] refused: ${r.reason}`);
  return r;
}

async function close() {
  await resetKeptPages();
  if (!contextPromise) return;
  const ctx = await contextPromise.catch(() => null);
  contextPromise = null;
  if (ctx) await ctx.close().catch(() => {});
}

// Cookie-free health snapshot for GET /companion/health (LAN-only). Cookie names and ISO
// expiry timestamps only — NEVER cookie values. Bounded by a short timeout so health checks
// never stall when Chromium is busy or restarting.
async function getHealthSnapshot(timeoutMs = 2000) {
  const ageMin = sessionStartedAt ? Math.round((Date.now() - sessionStartedAt) / 60000) : null;
  let cookies = null;
  if (contextPromise && sessionUrls) {
    try {
      const list = await Promise.race([
        contextPromise.then((ctx) => (ctx ? ctx.cookies(sessionUrls.warmUrl) : null)),
        new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
      ]);
      if (Array.isArray(list)) {
        const nowSec = Date.now() / 1000;
        cookies = list.map((c) => ({
          name: c.name,
          expiresAt: c.expires > 0 ? new Date(c.expires * 1000).toISOString() : "session",
          expired: c.expires > 0 ? c.expires <= nowSec : false,
        }));
      }
    } catch (_) {
      cookies = null;
    }
  }
  return {
    ready: Boolean(contextPromise),
    sessionAgeMin: ageMin,
    keptTabs: keptPages.size,
    cookies,
    budgets: {
      api: budgets["flystream-api"].state(),
      playlist: budgets["stremio-playlist"].state(),
      restarts: restartBudget.state(),
    },
    recovery: recovery.state(),
  };
}

module.exports = {
  execute,
  warmUp,
  resetKeptPages,
  close,
  getCookies,
  getUserAgent,
  getHealthSnapshot,
  resolveDisplay,
  startSession,
  // Session recovery (see challenge-browser-session-recovery.js): providers call recover() on a
  // site-wide refusal and noteSessionOk() on success.
  recover: (reason, opts) => recovery.recover(reason, opts),
  allow,
  budgetState: () => ({
    api: budgets["flystream-api"].state(),
    playlist: budgets["stremio-playlist"].state(),
    restarts: restartBudget.state(),
  }),
  noteSessionOk: () => recovery.noteOk(),
  recoveryState: () => recovery.state(),
};
