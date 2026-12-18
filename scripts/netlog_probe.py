#!/usr/bin/env python3
"""
Netlog Probe — Network Layer Inspector & Reverse-Engineering Tool

Captures network traffic (XHR/fetch, HTML documents, WebSocket sent/received
frames, GraphQL, media playlists/streams, failed requests), optional full HAR
files, and viewport screenshots using Patchright so streaming integrations can
inspect APIs directly instead of relying on fragile DOM scraping.

Safety:
  - Stops immediately and captures a screenshot if a CAPTCHA, Turnstile, or
    "verify you are human" checkpoint is detected (exit code 2). Never solves,
    waits out, or bypasses anti-bot challenges.
  - Redacts sensitive request/response headers (Authorization, Cookie,
    Set-Cookie, Proxy-Authorization, X-API-Key) from the JSON log, and rewrites
    the HAR after recording so those headers and every cookie value are redacted
    there too (Playwright records HAR headers verbatim; it has no redaction option).
  - URLs and query strings are kept as captured: treat logs as private.

Usage:
    ~/.claude/skills/.venv/bin/python3 scripts/netlog_probe.py --url "https://example.com"
    ~/.claude/skills/.venv/bin/python3 scripts/netlog_probe.py --url "https://example.com" --channel chrome --har
    ~/.claude/skills/.venv/bin/python3 scripts/netlog_probe.py --url "https://example.com" --executable-path "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
"""

import argparse
import asyncio
import json
import os
import re
import sys
from datetime import datetime
from urllib.parse import urlparse

OUTPUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "output")

REDACTED_HEADERS = {"authorization", "cookie", "set-cookie", "proxy-authorization", "x-api-key"}
CHECKPOINT_URL_RE = re.compile(r"challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile", re.I)
CHECKPOINT_TEXT_RE = re.compile(
    r"verify (?:that )?you are (?:a )?(?:human|not a robot)|are you a robot|human verification|just a moment\.\.\.",
    re.I,
)
MEDIA_EXT_RE = re.compile(r"\.(?:m3u8|mp4|m4s|mpd|ts|vtt|srt)(?:$|[?#])|bcdn", re.I)
MAX_WS_PAYLOAD = 2000
MAX_HTML_SNIPPET = 500
CHECKPOINT_POLL_SEC = 0.5
REDACTED = "<REDACTED>"


def redact_headers(headers):
    out = {}
    for k, v in (headers or {}).items():
        out[k] = REDACTED if str(k).lower() in REDACTED_HEADERS else v
    return out


def _redact_har_message(msg):
    """Redact one HAR request/response object in place; returns the number of values redacted."""
    count = 0
    for h in msg.get("headers") or []:
        if isinstance(h, dict) and str(h.get("name", "")).lower() in REDACTED_HEADERS and h.get("value") != REDACTED:
            h["value"] = REDACTED
            count += 1
    for c in msg.get("cookies") or []:
        if isinstance(c, dict) and "value" in c and c["value"] != REDACTED:
            c["value"] = REDACTED
            count += 1
    return count


def redact_har_data(har):
    """Redact sensitive headers and all cookie values in a parsed HAR dict, in place.

    O(e + h) for e entries with h headers/cookies in total. Returns the number of values redacted.
    """
    count = 0
    for entry in ((har or {}).get("log") or {}).get("entries") or []:
        if not isinstance(entry, dict):
            continue
        for side in ("request", "response"):
            msg = entry.get(side)
            if isinstance(msg, dict):
                count += _redact_har_message(msg)
    return count


def redact_har_file(path):
    """Rewrite a HAR file with redact_har_data. Returns the count, or None if it cannot be read."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            har = json.load(f)
    except (OSError, ValueError):
        return None
    count = redact_har_data(har)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(har, f)
    os.replace(tmp, path)
    return count


async def wait_watching_for_checkpoint(page, wait_sec, poll_sec=CHECKPOINT_POLL_SEC):
    """Sleep up to wait_sec, checking for a checkpoint every poll_sec; returns its reason or None."""
    loop = asyncio.get_running_loop()
    end = loop.time() + max(0.0, wait_sec)
    while True:
        reason = await detect_checkpoint(page)
        if reason:
            return reason
        left = end - loop.time()
        if left <= 0:
            return None
        await asyncio.sleep(min(poll_sec, left))


async def detect_checkpoint(page):
    try:
        for frame in page.frames:
            if CHECKPOINT_URL_RE.search(frame.url or ""):
                return f"challenge frame detected: {frame.url[:120]}"
        title = await page.title()
        if CHECKPOINT_TEXT_RE.search(title or ""):
            return f"challenge page title detected: {title[:120]}"
        body_head = await page.evaluate("() => (document.body ? document.body.innerText.slice(0, 1500) : '')")
        if CHECKPOINT_TEXT_RE.search(body_head or ""):
            return "challenge prompt detected in page text"
    except Exception:
        pass
    return None


async def inspect_url(
    url: str,
    timeout_sec: int = 15,
    wait_sec: int = 5,
    headless: bool = True,
    channel: str = "",
    executable_path: str = "",
    save_har: bool = False,
    output_dir: str = OUTPUT_DIR,
):
    from patchright.async_api import async_playwright

    os.makedirs(output_dir, exist_ok=True)
    domain = urlparse(url).netloc.replace(":", "_") or "target"
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    screenshot_path = os.path.join(output_dir, f"{domain}_{timestamp}.png")
    log_path = os.path.join(output_dir, f"{domain}_{timestamp}_netlog.json")
    har_path = os.path.join(output_dir, f"{domain}_{timestamp}.har") if save_har else None

    summary = {
        "target_url": url,
        "timestamp": datetime.now().isoformat(),
        "checkpoint_detected": None,
        "xhr_fetch": [],
        "websockets": [],
        "graphql": [],
        "media_streams": [],
        "documents": [],
        "failed_requests": [],
        "frames": [],
        "har_path": har_path,
        "screenshot_path": screenshot_path,
    }

    launch_kwargs = {
        "headless": headless,
        "args": [
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            "--disable-blink-features=AutomationControlled",
        ],
    }
    if executable_path:
        launch_kwargs["executable_path"] = executable_path
    elif channel:
        launch_kwargs["channel"] = channel

    context_kwargs = {
        "user_agent": (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36"
        ),
        "viewport": {"width": 1280, "height": 720},
    }
    if har_path:
        context_kwargs["record_har_path"] = har_path

    print(f"[*] Launching Patchright browser for: {url}")
    if channel:
        print(f"    - channel: {channel}")
    if executable_path:
        print(f"    - executable_path: {executable_path}")

    checkpoint_reason = None

    async with async_playwright() as p:
        browser = await p.chromium.launch(**launch_kwargs)
        context = await browser.new_context(**context_kwargs)
        page = await context.new_page()

        def on_websocket(ws):
            ws_url = ws.url
            print(f"[WS OPEN] {ws_url[:140]}")
            summary["websockets"].append({
                "event": "open",
                "url": ws_url,
                "timestamp": datetime.now().isoformat(),
            })

            def on_frame_received(payload):
                if isinstance(payload, str):
                    summary["websockets"].append({
                        "event": "received",
                        "url": ws_url,
                        "data": payload[:MAX_WS_PAYLOAD],
                        "truncated": len(payload) > MAX_WS_PAYLOAD,
                    })

            def on_frame_sent(payload):
                if isinstance(payload, str):
                    summary["websockets"].append({
                        "event": "sent",
                        "url": ws_url,
                        "data": payload[:MAX_WS_PAYLOAD],
                        "truncated": len(payload) > MAX_WS_PAYLOAD,
                    })

            ws.on("framereceived", on_frame_received)
            ws.on("framesent", on_frame_sent)

        def on_request_failed(req):
            entry = {
                "method": req.method,
                "url": req.url,
                "resource_type": req.resource_type,
                "failure": req.failure,
            }
            summary["failed_requests"].append(entry)
            print(f"  [FAIL] {req.method} {req.url[:120]} ({req.failure})")

        async def on_response(response):
            try:
                req = response.request
                res_type = req.resource_type
                r_url = req.url
                status = response.status
                content_type = (response.headers or {}).get("content-type", "")

                entry = {
                    "method": req.method,
                    "url": r_url,
                    "status": status,
                    "resource_type": res_type,
                    "content_type": content_type,
                    "request_headers": redact_headers(req.headers),
                    "response_headers": redact_headers(response.headers),
                }

                if "graphql" in r_url.lower() or "/gql" in r_url.lower():
                    entry["category"] = "graphql"
                    summary["graphql"].append(entry)
                    print(f"  [GQL {status}] {req.method} {r_url[:120]}")
                elif res_type in ("xhr", "fetch"):
                    entry["category"] = "xhr_fetch"
                    summary["xhr_fetch"].append(entry)
                    print(f"  [API {status}] {req.method} {r_url[:120]}")
                elif res_type == "media" or MEDIA_EXT_RE.search(r_url):
                    entry["category"] = "media"
                    summary["media_streams"].append(entry)
                    print(f"  [STREAM {status}] {r_url[:120]}")
                elif res_type == "document":
                    entry["category"] = "document"
                    try:
                        if "html" in content_type.lower():
                            body = await response.text()
                            entry["html_snippet"] = body[:MAX_HTML_SNIPPET]
                    except Exception:
                        pass
                    summary["documents"].append(entry)
                    print(f"  [HTML {status}] {r_url[:120]}")
            except Exception:
                pass

        page.on("websocket", on_websocket)
        page.on("requestfailed", on_request_failed)
        page.on("response", on_response)

        try:
            print(f"[*] Navigating to {url}...")
            await page.goto(url, wait_until="domcontentloaded", timeout=timeout_sec * 1000)

            print(f"[*] DOM Loaded. Watching dynamic network traffic ({wait_sec}s)...")
            checkpoint_reason = await wait_watching_for_checkpoint(page, wait_sec)
            if checkpoint_reason:
                summary["checkpoint_detected"] = checkpoint_reason
                print(f"[!] Checkpoint detected — stopping immediately: {checkpoint_reason}")

            summary["frames"] = [f.url for f in page.frames if f != page.main_frame]
            print(f"[*] Detected {len(page.frames)} active frame(s).")
            for f_url in summary["frames"]:
                print(f"    -> Child frame: {f_url[:120]}")

            await page.screenshot(path=screenshot_path, full_page=False)
            print(f"[+] Screenshot captured: {screenshot_path}")
        except Exception as e:
            print(f"[-] Navigation notice: {e}")
            try:
                await page.screenshot(path=screenshot_path, full_page=False)
            except Exception:
                pass

        # Closing context finalizes HAR output when record_har_path is set.
        await context.close()
        await browser.close()

    if har_path:
        redacted = redact_har_file(har_path)
        summary["har_redacted_values"] = redacted
        if redacted is None:
            print(f"[-] HAR could not be read for redaction; delete it before sharing: {har_path}")

    with open(log_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2)

    print("\n" + "=" * 56)
    print(f"[*] Netlog Summary for: {url}")
    print(f"    - HTML Documents:       {len(summary['documents'])}")
    print(f"    - XHR / Fetch API:      {len(summary['xhr_fetch'])}")
    print(f"    - GraphQL Requests:     {len(summary['graphql'])}")
    print(f"    - WebSocket Events:     {len(summary['websockets'])}")
    print(f"    - Media / Subtitles:    {len(summary['media_streams'])}")
    print(f"    - Failed Requests:      {len(summary['failed_requests'])}")
    print(f"    - Checkpoint Detected:  {summary['checkpoint_detected'] or 'none'}")
    print(f"    - Full Log Written:     {log_path}")
    if har_path:
        print(f"    - HAR Archive Written:  {har_path}")
    print(f"    - Screenshot:           {screenshot_path}")
    print("=" * 56)

    return 2 if checkpoint_reason else 0


def main():
    parser = argparse.ArgumentParser(description="Netlog probe via Patchright")
    parser.add_argument("--url", required=True, help="Target URL to inspect")
    parser.add_argument("--timeout", type=int, default=15, help="Navigation timeout in seconds")
    parser.add_argument("--wait", type=int, default=5, help="Seconds to capture post-load traffic")
    parser.add_argument("--no-headless", action="store_true", help="Run with visible browser UI")
    parser.add_argument("--channel", default="", help="Browser distribution channel (e.g. chrome, msedge)")
    parser.add_argument("--executable-path", default="", help="Path to custom Chromium/Chrome executable")
    parser.add_argument("--har", action="store_true", help="Also record full HAR via record_har_path")
    parser.add_argument("--output-dir", default=OUTPUT_DIR, help="Directory for JSON log, HAR, and PNG screenshot")
    args = parser.parse_args()

    rc = asyncio.run(
        inspect_url(
            args.url,
            timeout_sec=args.timeout,
            wait_sec=args.wait,
            headless=not args.no_headless,
            channel=args.channel,
            executable_path=args.executable_path,
            save_har=args.har,
            output_dir=args.output_dir,
        )
    )
    sys.exit(rc)


if __name__ == "__main__":
    main()
