/**
 * Subtitle proxy: serves upstream subtitle files with a MIME type ExoPlayer can pick a parser from:
 * text/vtt for a body that starts with "WEBVTT", application/x-subrip otherwise. Hosts listed in
 * subtitle-host-headers.js get their fixed request headers (e.g. Origin/Referer); those requests
 * refuse redirects so the headers never travel to another host.
 *
 * Fixes vs the inline version in router.js:
 *   - the 6 s timeout now covers reading the body too (it was cleared before res.text());
 *   - only http(s) targets are fetched (it would fetch any scheme a client sent);
 *   - bodies over MAX_SUB_BYTES are refused, so the cache is bounded at
 *     MAX_SUB_CACHE x MAX_SUB_BYTES instead of 100 x unbounded;
 *   - LRU instead of FIFO: a hit refreshes recency.
 */

const { CORS_HEADERS } = require("./http-constants");
const { isPrivateAddress } = require("./client-address-private-network-check");
const { subtitleHeadersFor } = require("./subtitle-host-headers");

const MAX_SUB_CACHE = 100;
const MAX_SUB_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 6000;
const SUBTITLE_CACHE = new Map();

const SRT_HEADERS = {
  "Content-Type": "application/x-subrip; charset=utf-8",
  "Content-Disposition": 'inline; filename="subtitle.srt"',
  "Access-Control-Allow-Origin": "*",
};

const VTT_HEADERS = {
  "Content-Type": "text/vtt; charset=utf-8",
  "Content-Disposition": 'inline; filename="subtitle.vtt"',
  "Access-Control-Allow-Origin": "*",
};

// WebVTT files must start with "WEBVTT" (optionally after a UTF-8 BOM). O(1).
const WEBVTT_SIGNATURE_RE = /^\uFEFF?WEBVTT(?:[ \t\r\n]|$)/;

function headersForBody(text) {
  return WEBVTT_SIGNATURE_RE.test(text) ? VTT_HEADERS : SRT_HEADERS;
}

function jsonError(status, message) {
  return { status: status, headers: CORS_HEADERS, body: JSON.stringify({ error: message }) };
}

function isDisallowedSubtitleHost(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  if (isPrivateAddress(host)) return true;
  return false;
}

function cacheGet(key) {
  const hit = SUBTITLE_CACHE.get(key);
  if (hit === undefined) return undefined;
  SUBTITLE_CACHE.delete(key);
  SUBTITLE_CACHE.set(key, hit);
  return hit;
}

function cacheSet(key, value) {
  if (SUBTITLE_CACHE.has(key)) {
    SUBTITLE_CACHE.delete(key);
  } else if (SUBTITLE_CACHE.size >= MAX_SUB_CACHE) {
    SUBTITLE_CACHE.delete(SUBTITLE_CACHE.keys().next().value);
  }
  SUBTITLE_CACHE.set(key, value);
}

// Reads a ReadableStream into a UTF-8 string bounded by `maxBytes` bytes (Node + Workers safe).
// Aborts and cancels immediately if a chunked upstream exceeds `maxBytes`, capping peak RAM.
async function readBoundedText(res, maxBytes, controller) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    const byteLen = typeof TextEncoder === "function" ? new TextEncoder().encode(text).byteLength : text.length;
    if (byteLen > maxBytes) return null;
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        controller.abort();
        await reader.cancel("Subtitle file too large").catch(() => {});
        return null;
      }
      chunks.push(chunk);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch (_) {}
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    combined.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return new TextDecoder("utf-8").decode(combined);
}

async function handleSubtitleProxy(targetUrl) {
  if (!targetUrl) return jsonError(400, "Missing url parameter");
  if (!/^https?:\/\//i.test(targetUrl)) return jsonError(400, "Only http(s) subtitle urls are proxied");
  if (isDisallowedSubtitleHost(targetUrl)) return jsonError(400, "Subtitle target host is not allowed");

  const cached = cacheGet(targetUrl);
  if (cached !== undefined) return { status: 200, headers: headersForBody(cached), body: cached };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const hostHeaders = subtitleHeadersFor(targetUrl);
    const init = {
      signal: controller.signal,
      headers: Object.assign({ "User-Agent": "okhttp/4.12.0" }, hostHeaders || {}),
    };
    if (hostHeaders) init.redirect = "error";
    const res = await fetch(targetUrl, init);
    if (!res.ok) {
      if (res.body && typeof res.body.cancel === "function") await res.body.cancel().catch(() => {});
      return jsonError(res.status, `Subtitle fetch failed (${res.status})`);
    }

    const declared = parseInt((res.headers && res.headers.get && res.headers.get("content-length")) || "0", 10);
    if (declared > MAX_SUB_BYTES) {
      if (res.body && typeof res.body.cancel === "function") await res.body.cancel().catch(() => {});
      return jsonError(413, "Subtitle file too large");
    }
    const text = await readBoundedText(res, MAX_SUB_BYTES, controller);
    if (text === null) return jsonError(413, "Subtitle file too large");

    cacheSet(targetUrl, text);
    return { status: 200, headers: headersForBody(text), body: text };
  } catch (e) {
    return jsonError(502, "Subtitle proxy upstream error");
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { handleSubtitleProxy, MAX_SUB_BYTES, headersForBody };
