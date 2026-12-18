# FlyStream Companion & ExoPlayer Cookie Architecture

This document describes the design, setup, and operational runbook for the **FlyStream Challenge Companion**.

---

## 1. Problem Statement

FlyStream (`flystream.net`) provides multi-quality direct HLS video streams (up to 4K HEVC). However, consuming streams directly from external players presents two distinct security boundaries:

1. **Anti-Bot Interstitial (`/api/streams`)**:
   Top-level HTTP requests or direct Node.js/QuickJS `fetch` calls to `https://flystream.net/api/streams` trigger Anubis or DDoS-Guard challenge screens (`/.within.website/`, `checking your browser`), returning `HTTP 403 Forbidden`. Requests must be made from inside an active, JavaScript-executing browser session.
2. **Session-Locked Stream Playback (`/source-hls/.../index.m3u8`)**:
   Unlike public CDNs, FlyStream's media servers validate the visitor's session cookies (`reauth=session`). If ExoPlayer (in Nuvio TV, WuPlay, or Stremio) requests the `.m3u8` playlist or HLS video chunks without the browser session's cookies (`__ddg1_`, `techaro.lol-anubis-*`, `fs_seen2`), the media server responds with `HTTP 403 Forbidden` (`Playback unavailable`).

---

## 2. Architecture & Data Flow

To resolve this without running a heavy browser directly on Android TV hardware (which runs lightweight embedded QuickJS), the **FlyStream Companion** runs on a local home server (e.g. Raspberry Pi) or workstation.

```mermaid
sequenceDiagram
    autonumber
    actor User as User on Android TV
    participant Client as Nuvio TV / Stremio (ExoPlayer)
    participant Companion as Raspberry Pi Companion (Node.js)
    participant Browser as Patchright (Chromium Stealth)
    participant FlyStream as flystream.net (API & CDN)

    Note over Companion,Browser: Host Browser Session Initialization
    Companion->>Browser: Warm up on https://flystream.net/robots.txt
    Browser->>FlyStream: Load page & clear Anubis / DDoS-Guard
    FlyStream-->>Browser: Set session cookies (__ddg1_, anubis-auth, fs_seen2)

    Note over User,Client: Stream Selection
    User->>Client: Select movie / series title
    Client->>Companion: GET /companion/flystream?tmdbId=...&type=movie
    Companion->>Browser: In-page fetch(/api/streams?...) on kept tab
    Browser->>FlyStream: Same-origin API call (credentials: same-origin)
    FlyStream-->>Browser: JSON { streams: [{ url: "/source-hls/...", quality: "1080p" }] }
    Browser-->>Companion: API streams + context.cookies() + navigator.userAgent

    Note over Companion,Client: Cookie Forwarding to ExoPlayer
    Companion->>Companion: Bundle cookies into behaviorHints.proxyHeaders.request
    Companion-->>Client: Return streams with ExoPlayer proxyHeaders
    Client->>FlyStream: ExoPlayer GET /source-hls/.../index.m3u8 (with Cookie & UA)
    FlyStream-->>Client: HTTP 200 OK (HLS Master & Media Playlist)
    Client->>FlyStream: ExoPlayer fetches .ts / .m4s segments (forwarding Cookie & UA)
    FlyStream-->>Client: HTTP 200 OK (Hardware video decoding)
```

---

## 3. ExoPlayer Header Forwarding (`behaviorHints`)

Reverse engineering of Nuvio TV's Android application package revealed that ExoPlayer's `OkHttpDataSource$Factory` extracts custom request headers from `StreamDto.behaviorHints.proxyHeaders.request`:

```json
{
  "name": "FlyStream - 1080p",
  "title": "FlyStream The Matrix · 1080p\n1080p · H264",
  "url": "https://flystream.net/source-hls/925ccc8ff0e2c9d6a832860e0aaa8b07/index.m3u8?cv=...",
  "quality": "1080p",
  "headers": {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36...",
    "Referer": "https://flystream.net/",
    "Cookie": "__ddg1_=...; techaro.lol-anubis-auth-...=...; fs_seen2=..."
  },
  "behaviorHints": {
    "notWebReady": true,
    "proxyHeaders": {
      "request": {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36...",
        "Referer": "https://flystream.net/",
        "Cookie": "__ddg1_=...; techaro.lol-anubis-auth-...=...; fs_seen2=..."
      }
    }
  }
}
```

Because both the master playlist and individual media segments are fetched by ExoPlayer using the configured `OkHttpDataSource$Factory`, every byte-range request carries the session cookie.

---

## 4. Setup Guide: Raspberry Pi & Linux Host

### Step 1: Install Dependencies

On your Raspberry Pi or Debian/Ubuntu server:

```bash
# 1. System Chromium and Xwayland/X11 (pre-installed on Raspberry Pi OS Desktop)
sudo apt update
sudo apt install -y chromium

# 2. Install patchright (stealth Playwright fork) globally or in the project
npm install patchright
```

### Step 2: Environment Configuration

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Edit `.env` to specify your preferred ports and browser settings:

```ini
PORT=7070
HOST=0.0.0.0
CHALLENGE_BROWSER=patchright
CHALLENGE_BROWSER_PROFILE=/home/<user>/.config/dsp-challenge-browser
DISPLAY=:0
# Stremio only (see §6): HTTPS listener for the FlyStream playlist route
STREMIO_HLS_HTTPS_PORT=7443
HTTPS_CERT=/home/<user>/.config/dsp/cert.pem
HTTPS_KEY=/home/<user>/.config/dsp/key.pem
```

Self-signed certificate for that listener (Stremio's proxy accepts it; nothing else talks to it):

```bash
mkdir -p ~/.config/dsp && chmod 700 ~/.config/dsp
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=dsp-companion" \
  -keyout ~/.config/dsp/key.pem -out ~/.config/dsp/cert.pem
chmod 600 ~/.config/dsp/key.pem
```

> 🔒 **Security Notice**: Never commit `.env` containing local network IP addresses or private paths to GitHub. `.env` is ignored in `.gitignore`.

### Step 3: Run the Companion

You can launch the companion interactively using npm:

```bash
npm run companion
```

The script will automatically detect and print your local IP endpoints:
```text
╔═════════════════════════════════════════════════════════════════════════════╗
║                   FlyStream Companion Server (Patchright)                   ║
╚═════════════════════════════════════════════════════════════════════════════╝

📡 Network Endpoints:
   - Local:      http://127.0.0.1:7070
   - LAN (eth0): http://192.168.1.50:7070

📺 Companion Integration URLs:
   - Nuvio TV (FLYSTREAM_COMPANION_URL): http://192.168.1.50:7070
   - Stremio / WuPlay Manifest:        http://192.168.1.50:7070/manifest.json
```

---

## 5. Systemd Service Setup (Auto-Boot)

To keep the companion running 24/7 in the background on your Raspberry Pi:

Create `/etc/systemd/system/direct-streams-providers.service`:

```ini
[Unit]
Description=Direct Streams Providers - Stremio Add-on & FlyStream Companion
After=network.target

[Service]
Type=simple
User=anh
WorkingDirectory=/home/<user>/direct-streams-providers
Environment=PORT=7070
Environment=NODE_ENV=production
Environment=CHALLENGE_BROWSER=patchright
Environment=DISPLAY=:0
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=direct-streams-providers

[Install]
WantedBy=multi-user.target
```

Reload and enable the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now direct-streams-providers
sudo systemctl status direct-streams-providers
```

---

## 6. Client Configuration

### WuPlay
Add the root manifest (WuPlay keeps add-ons in its cloud profile at config.wuplay.app):
```text
http://<companion-host>.local:7070/manifest.json
```
FlyStream rows point straight at flystream.net, or at the single-variant master on `:7070` (§8); WuPlay's ExoPlayer sends the `proxyHeaders` itself.

### Stremio (Android TV 1.10.4 verified)
Install the **Stremio build** of the manifest under **Addons → Add addon**:
```text
http://<YOUR_LAN_IP>:7070/stremio/manifest.json
```
Why a separate path: Stremio does not hand `proxyHeaders` streams to ExoPlayer directly. Its bundled streaming server (`assets/server.js`) proxies them, and that proxy has two limits FlyStream hits:

1. **`.tsnull`**: it rewrites every absolute playlist URI as `pathname + url.parse(line).search`. Legacy `url.parse` gives `search: null` when there is no query, so `.../asset/<token>.ts` becomes `.../asset/<token>.tsnull` and 404s. Every FlyStream URI (init map, segments, variant playlists) is absolute and query-less.
2. **https only**: it fetches with an `https.Agent`, so an `http://` origin fails with `ERR_INVALID_PROTOCOL`. It does not verify certificates (`rejectUnauthorized: false`).

Under `/stremio/`, FlyStream rows point at `https://<host>:STREMIO_HLS_HTTPS_PORT/hls/flystream/media.m3u8?u=<FlyStream playlist>`. That route:
- fetches the playlist with the Cookie / Referer / User-Agent the Stremio proxy forwards from the row's `proxyHeaders`;
- appends `?` to every query-less absolute URI (FlyStream and its CDN ignore an empty query; the `null` suffix 404s);
- points master entries back through itself.

It accepts FlyStream playlist URL shapes only and is LAN-only. The other providers' rows and every row under the root manifest are unchanged. Use the IP or a name the TV's Stremio server can resolve, because the HTTPS URL reuses the host the add-on was installed with.

Code: `src/shared/hls-stremio-proxy-safe-playlist.js`; test: `test-stremio-hls-offline.js`.

### Nuvio TV (Android TV, plugin; 1.2.0-beta.6 verified 2026-12-10 with S1 4K)
When running the `flystream` scraper in Nuvio TV:
- If running on the same local network as your companion server, configure `FLYSTREAM_COMPANION_URL`:
  ```ini
  FLYSTREAM_COMPANION_URL=http://<companion-host>.local:7070
  ```
  Prefer the `.local` hostname (Android TV resolves mDNS): a LAN IP breaks silently when DHCP hands out a new one (see §9).
- Nuvio TV queries `/companion/flystream?tmdbId=...&type=...` over LAN, retrieves the stream URLs with the server's session cookies, and passes them to ExoPlayer for playback.
- Install the Nuvio repo from the companion (`http://<companion-host>.local:7070/manifest.json`), not from GitHub: the companion URL is injected into `/providers/flystream.js` when the server serves it, so a GitHub-installed copy has no companion configured and makes no companion request.
- Several companions: comma-separate them; the first with streams wins (8 s budget). On Node they are queried in parallel; Nuvio's plugin `fetch` is synchronous, so on the TV they are tried in list order: put the usual companion first.
- The companion routes are **LAN-only** (403 for public clients) and send no CORS headers, because they return live session cookies. Stremio / WuPlay never call them; they use `/stream/...`, which is unchanged. Opt out with `COMPANION_ALLOW_PUBLIC=1`.

---

## 7. Verification & Health Check

### Test Companion Endpoints
```bash
# 1. Check add-on manifest
curl -s http://127.0.0.1:7070/manifest.json

# 2. Check LAN-only companion health: uptime, budgets, SessionRecovery state (cookie names/expiry only), niche strategy + budgets
curl -s http://127.0.0.1:7070/companion/health

# 3. Check active session cookies
curl -s http://127.0.0.1:7070/companion/flystream/cookies

# 4. Resolve streams for a movie (e.g. The Matrix TMDB ID 603)
curl -s "http://127.0.0.1:7070/companion/flystream?tmdbId=603&type=movie"
```

### Verify Playback from Terminal
Simulate what ExoPlayer does by requesting the resolved `.m3u8` URL with the copied cookies:

```bash
STREAM_URL=$(curl -s "http://127.0.0.1:7070/companion/flystream?tmdbId=603&type=movie" | jq -r '.streams[0].url')
COOKIE_HEADER=$(curl -s "http://127.0.0.1:7070/companion/flystream?tmdbId=603&type=movie" | jq -r '.streams[0].headers.Cookie')

# Test HLS playlist retrieval:
curl -I -s -H "Cookie: $COOKIE_HEADER" -H "Referer: https://flystream.net/" "$STREAM_URL"
# -> HTTP/2 200 (application/vnd.apple.mpegurl)
```

### Android TV Debug Logs (ADB)
To monitor ExoPlayer on your Android TV device:
```bash
adb logcat | grep -iE 'ExoPlayer|com.nuvio.tv|flystream'
```

The default log buffer only holds a few minutes of output. To keep a whole buffering episode, enlarge it first, then filter for HTTP failures:

```bash
adb logcat -G 16M
adb logcat -d -v time | grep -E 'PlayerDebug|Response code: (429|403|5[0-9]{2})'
```

`Response code: 429` on a `flystream.net/source-hls/.../index.m3u8` URL means FlyStream is rate-limiting your network's IP (see §8). A 5xx from a `*.flystream.date` host is FlyStream's video server; the player retries those once.

---

## 8. Stream Rows and HLS Variants

Each FlyStream source is an HLS master with several variants (the API's `resolutions`, e.g. 2160p / 1080p / 720p). The server splits it so players can pick a quality:

- one row per variant (`FlyStream S1 - 4K`, `… - 1080p`, `… - 720p`) plus an **Auto** row on the master URL; same-quality sources are tagged with the site's `sourceBucket` (`S1`, `S2`, …);
- widescreen encodes are classed by width (1920×800 → `1080p`);
- masters with separate audio renditions are left whole (a lone variant would play without sound).

FlyStream names its variant playlists like MPEG-TS files (`/source-hls/<id>/asset/<token>.ts`), which players mistake for progressive TS. Variant rows therefore point at a ~150-byte single-variant master served by this server:

```text
GET /hls/flystream/variant.m3u8?u=<variant url>&b=<bandwidth>&r=<WxH>
#EXTM3U
#EXT-X-VERSION:4
#EXT-X-STREAM-INF:BANDWIDTH=<b>,RESOLUTION=<r>
<variant url>
```

The player then loads the variant and its segments straight from flystream.net with the stream's headers; the server never fetches anything for this route, and it accepts only the exact FlyStream variant URL shape (anything else → 400). Splitting happens on the server only (Stremio/WuPlay `/stream` and the companion route), within the 8 s lookup budget.

Some titles come back as separate single-quality media playlists instead of one master (e.g. `S1` 2160p, `S2` 1080p, `S3` 720p, `S4` 480p). While `expandHlsVariants` already fetches each playlist, it hashes the `#EXTINF` durations; when 2–6 allowlisted single-quality sources share the exact same timeline and have distinct qualities, the server adds one **FlyStream - Auto** row pointing at a synthesized master:

```text
GET /hls/flystream/auto.m3u8?v=<playlist>&b=<bw>&r=<WxH>&v=...
```

This route is LAN-only, makes zero upstream requests, estimates `BANDWIDTH` / `RESOLUTION` per quality class, and validates every `v` against `FLYSTREAM_INDEX_RE` (digits-only `b`/`r`, no CR/LF). Under `/stremio/`, the row points at the HTTPS listener with `?stremio=1`, which rewrites each variant entry through `/hls/flystream/media.m3u8` so Stremio's proxy never hits `.tsnull`. Code: `src/shared/hls-variant-playlist.js`, `src/flystream/flystream-hls-variant-expansion.js`; test: `test-flystream-auto-row-offline.js`.

### Playlist fetches and the 429 cooldown

FlyStream rate-limits per public IP, and the companion and the TV usually share one (same NAT, no global IPv6). Every playlist the companion fetches to split a title counts against the TV's own playback. Media3 does not fall back to another stream on a 429; it retries the same playlist with 0 to 5 s backoff, so extra requests turn into buffering and finally `All streams exhausted`. Splitting therefore keeps its upstream traffic to a minimum:

- **One fetch per source.** The `/stream` answer waits at most `MAX_SPLIT_MS` (4.5 s) for the playlists. Downloads still running carry on up to `LATE_SPLIT_MS` (12 s); when they land, the rows (including a late **Auto** row) are rebuilt from those same bodies and the cache entry is refreshed (`late Auto synthesis cached` in the log). Nothing is fetched twice.
- **At most 12 downloads in flight**, enough for every title seen so far.
- **429 cooldown.** A 429 on any playlist stops all playlist fetches, for every title, for max(10 min, `Retry-After`). Downloads already queued in that batch are not sent. Rows during the cooldown come back unsplit (`playlist split skipped (429 cooldown)`). The first 429 is logged once, without the URL: `playlist fetch got 429 (Retry-After: …); no playlist fetches for 600s`.

Unsplit rows keep the normal 10-minute cache TTL. A shorter TTL would only send more API lookups to the same rate-limited site during the cooldown.

Code: `src/flystream/flystream-hls-variant-expansion.js`, `src/shared/upstream-rate-limit.js` (`UpstreamCooldown`, `parseRetryAfterMs`, `makeConcurrencyLimiter`; reusable by other providers), log text in `src/flystream/flystream-log-messages.js`. Tests: `test-flystream-expansion-politeness-offline.js`, `test-upstream-rate-limit-offline.js`.

## 9. Stable Address

Clients pin the companion address twice: the Nuvio repository URL and `FLYSTREAM_COMPANION_URL` (injected into the served provider). Use the mDNS hostname for both, or give the host a DHCP reservation on the router. On a systemd install, set the URL with a drop-in instead of editing `.env`:

```ini
# /etc/systemd/system/direct-streams-providers.service.d/companion-url.conf
[Service]
Environment=FLYSTREAM_COMPANION_URL=http://<companion-host>.local:7070
```

```bash
sudo systemctl daemon-reload && sudo systemctl restart direct-streams-providers
curl -s http://<companion-host>.local:7070/providers/flystream.js | grep BUILD_COMPANION_URL
```

WuPlay keeps its add-ons in the cloud profile (config.wuplay.app); update the add-on URL there when the address changes.


## 10. Session Recovery and Upstream Caps

Seen 2026-12-08: after days of uptime, every in-page API call from the kept `robots.txt` tab got HTTP 403, for every title, until the service was restarted (my-assistant-llm#1044). Other FlyStream scrapers (PlayTorrio, hostreamio, Dizzy-v3, Flick) have no handling for this. They call the API over plain HTTP and treat a non-200 as no streams.

### One try per 403 episode

- **First 403 with no fix tried yet:** the host does exactly what a manual restart does:
  1. closes the browser;
  2. relaunches it on the same persistent profile;
  3. warms up on the home page;
  4. reopens the kept tab.
  
  This runs in the background, about 12 s on the Pi. The request that hit the 403 still answers `upstream_forbidden`. Concurrent 403s share the one restart.
- **Before the restart** it prints a debug snapshot: `[SessionRecovery] snapshot before restart: session age <n> min, kept tabs <n>, cookies [<name>@exp<time>, ...]`. These are cookie **names** and expiry times only, never values.
- **403 again after that restart:** no immediate restart. Instead, at most every 5 min, it prints `[SessionRecovery] episode #<n> 403 persists after attempt <k> (trigger=<t>) at <time>; not restarting now, needs a human. Latest refusal: <description>. Next automatic re-check: first 403 after <time>.`
- **Stuck too long:** a 403 that comes at least 6 h (`FLYSTREAM_RECHECK_HOURS`) after the episode's last attempt, automatic or manual, gets one more automatic try (`trigger=recheck`). That is a few attempts a day at most, not a cycle, and the daily restart cap still applies. There is no random timing.
- **Auto and manual share one record.** Every line carries `episode #<n> attempt <k> trigger=first-403|recheck|manual`. A manual retry counts as the episode's latest attempt, so the 6 h re-check is measured from it.
- **The first successful lookup ends the episode** (`lookups restored`). A later, separate 403 gets its own single try.
- **After a successful restart,** cached `upstream_forbidden` answers are dropped and the failed title is looked up once more.
- **Checkpoints stop.** A refusal page that is an interactive checkpoint (CAPTCHA, Turnstile, "verify you are human") never triggers a restart. The log says `needs a human`, and the companion does not solve or retry past it.
- **Every refusal is logged** with a cookie-free description (content type, HTML `<title>` or JSON `error`, length).
- **Manual retry (forced: always runs its own restart, after one already in flight, regardless of episode or cap; automatic attempts can be skipped):** `sudo systemctl kill --kill-whom=main -s USR2 direct-streams-providers`. `--kill-whom=main` matters: by default systemd signals every process in the unit, and Chromium exits on `SIGUSR2`, which destroys the session the snapshot is meant to show.

### Hard caps (`src/host/action-budget.js`)

These are ported from the assistant repo's `ActionBudget`. They limit how much damage a bug or retry storm can do; they are not stealth. A request over a cap is **refused, never queued or retried**.

Playlist splitting is not budgeted here; it has its own 429 cooldown (§8, *Playlist fetches and the 429 cooldown*).

The defaults are sized from the Pi's journal for 2026-11-28 to 12-10: busiest hour 19 lookups, busiest day 23, typical day 7 to 18. The lookup hourly cap is 60 because Stremio looks a title up as soon as its detail page opens, before anything plays, so browsing many movie pages counts. Ordinary catalog and search browsing never counts: the add-on has no catalogs.

| Budget | Default (rolling hour / day) | Env override | When over the cap |
|---|---|---|---|
| FlyStream API lookups (cache misses only; cache hits and in-flight duplicates are free) | 60 / 150 | `FLYSTREAM_BUDGET_HOURLY`, `FLYSTREAM_BUDGET_DAILY` | `budget_exceeded`; companion route answers 429 |
| Stremio playlist fetches (`/hls/flystream/media.m3u8`, valid URLs only) | 60 / 300 | `STREMIO_PLAYLIST_BUDGET_HOURLY`, `STREMIO_PLAYLIST_BUDGET_DAILY` | 429 playlist |
| Automatic session restarts | 3 per day | `FLYSTREAM_RESTARTS_DAILY` | `needs a human` warning |

The two request budgets live in memory and reset when the process restarts. The restart count is persisted in `~/.config/dsp/session-restarts.json` (mode 0600; directory set by `DSP_STATE_DIR`), so a crash loop cannot reset it. A manual `SIGUSR2` retry always runs and does not count against it.

Code: `src/host/challenge-browser-session-recovery.js`, `src/host/action-budget.js`, `src/host/chromium-challenge-browser.js` (`startSession`, `recover`, `allow`), `src/flystream/flystream-api-streams.js`. Tests: `test-flystream-session-recovery-offline.js`, `test-flystream-action-budget-offline.js`.
