#!/usr/bin/env node

/**
 * Direct Streams Providers - Stremio & WuPlay Add-on Server
 *
 * Runs a standalone HTTP server implementing the Stremio Addon Protocol.
 * Works out of the box with zero runtime dependencies.
 *
 * Usage:
 *   node server.js
 *   PORT=7000 node server.js
 *
 * Optional HTTPS listener for Stremio's HLS proxy (it only fetches https:// and accepts
 * self-signed certificates; see src/shared/hls-stremio-proxy-safe-playlist.js):
 *   STREMIO_HLS_HTTPS_PORT=7443 HTTPS_CERT=/path/cert.pem HTTPS_KEY=/path/key.pem node server.js
 * Stremio then installs http://<host>:<PORT>/stremio/manifest.json.
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");

// Load .env file if present (zero external dependencies)
function loadEnv() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  try {
    const content = fs.readFileSync(envPath, "utf8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (_) {}
}
loadEnv();

const { route, CORS_HEADERS, parseQueryParams } = require("./src/stremio/router");
const { effectiveClientAddress } = require("./src/stremio/client-address-private-network-check");

function hasBrowserEngine() {
  try {
    require("patchright");
    return true;
  } catch (_) {
    try {
      require("playwright-core");
      return true;
    } catch (_) {
      return false;
    }
  }
}

// Real-browser host (auto-enabled if patchright or playwright-core is available,
// or via CHALLENGE_BROWSER=patchright/chromium/1; disable with CHALLENGE_BROWSER=0).
const enableBrowser =
  process.env.CHALLENGE_BROWSER === "chromium" ||
  process.env.CHALLENGE_BROWSER === "patchright" ||
  process.env.CHALLENGE_BROWSER === "1" ||
  process.env.CHALLENGE_BROWSER === "true" ||
  (process.env.CHALLENGE_BROWSER !== "0" && hasBrowserEngine());

if (enableBrowser) {
  try {
    const browserHost = require("./src/host/chromium-challenge-browser");
    global.challengeBrowser = browserHost;
    // Warm the site (passes its bot check), then open the kept tab the API calls run in, so the
    // first request after a restart does not pay for that page load inside its 7 s budget.
    const { BROWSER_ORIGIN_PAGE } = require("./src/flystream/flystream-api-streams");
    // Same sequence the automatic session recovery re-runs after a site-wide 403 (#1044).
    browserHost.startSession({ warmUrl: "https://flystream.net/", keepUrl: BROWSER_ORIGIN_PAGE });
    // Operator trigger for the real recovery path: `systemctl kill --kill-whom=main -s USR2 direct-streams-providers`
    // (--kill-whom=main: by default systemd signals every process in the unit, and Chromium dies on USR2)..
    process.on("SIGUSR2", () => {
      browserHost.recover("SIGUSR2 (manual)", { manual: true }).then((ok) => console.log("[ChallengeBrowser] manual recovery ->", ok));
    });
    const shutdown = () => browserHost.close().finally(() => process.exit(0));
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    console.log("[ChallengeBrowser] enabled (patchright / chromium host)");
  } catch (err) {
    console.warn("[ChallengeBrowser] failed to initialize:", err.message || err);
  }
}

const PORT = parseInt(process.env.PORT || "7070", 10);
const HOST = process.env.HOST || "0.0.0.0";

async function handleRequest(req, res, scheme) {
  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  // Only GET or HEAD
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, CORS_HEADERS);
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  const host = req.headers.host || `127.0.0.1:${PORT}`;
  // WHATWG URL instead of the deprecated url.parse (DEP0169)
  const parsedUrl = new URL(req.url, "http://127.0.0.1");
  const pathname = parsedUrl.pathname || "/";
  const query = parseQueryParams(parsedUrl.searchParams);
  const proto = req.headers["x-forwarded-proto"] || scheme;
  const baseUrl = `${proto}://${host}`;

  console.log(`[HTTP] ${req.method} ${pathname}`);

  try {
    const clientAddress = effectiveClientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"]);
    const response = await route(pathname, query, baseUrl, { clientAddress, headers: req.headers });
    res.writeHead(response.status, response.headers);
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(response.body);
    }
  } catch (err) {
    console.error("[Server Error]", err);
    res.writeHead(500, CORS_HEADERS);
    res.end(JSON.stringify({ error: "Internal server error" }));
  }
}

const server = http.createServer((req, res) => handleRequest(req, res, "http"));

// HTTPS listener for Stremio's HLS proxy. Off unless all three settings are present; a missing
// or unreadable certificate is logged and the HTTP add-on keeps running.
const HTTPS_PORT = parseInt(process.env.STREMIO_HLS_HTTPS_PORT || "", 10);
if (HTTPS_PORT > 0) {
  try {
    const tls = { cert: fs.readFileSync(process.env.HTTPS_CERT || ""), key: fs.readFileSync(process.env.HTTPS_KEY || "") };
    https
      .createServer(tls, (req, res) => handleRequest(req, res, "https"))
      .on("error", (err) => console.warn("[HTTPS] listener error:", err.message || err))
      .listen(HTTPS_PORT, HOST, () => console.log(`[HTTPS] Stremio HLS route on ${HOST}:${HTTPS_PORT}`));
  } catch (err) {
    console.warn("[HTTPS] not started (STREMIO_HLS_HTTPS_PORT set, HTTPS_CERT/HTTPS_KEY unreadable):", err.message || err);
  }
}

server.listen(PORT, HOST, () => {
  const localUrl = `http://127.0.0.1:${PORT}/manifest.json`;
  const stremioUrl = `stremio://127.0.0.1:${PORT}/manifest.json`;
  console.log(`
🚀 Direct Streams Providers (Stremio & WuPlay Add-on)
────────────────────────────────────────────────────
📡 Local URL:   ${localUrl}
📺 Stremio URL: ${stremioUrl}
⚡ Status:      Listening on ${HOST}:${PORT}
────────────────────────────────────────────────────
Install in Stremio / WuPlay by pasting:
  ${localUrl}
`);
});
