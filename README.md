# Direct Streams Providers

[![Version](https://img.shields.io/badge/version-1.0.15-blue.svg)](manifest.json)
[![Platform](https://img.shields.io/badge/platform-Nuvio%20%7C%20WuPlay%20%7C%20Stremio-green.svg)](https://nuvio.tv)
[![Playback Verified](https://img.shields.io/badge/playback-verified%20live%20✅-brightgreen.svg)](docs/assets/movy_playback_osd.png)

A high-performance, low-memory direct video streaming suite that provides fast, account-free streams for **Nuvio**, **WuPlay**, and **Stremio**.

Currently includes **7movies.ac**, **movy.sx**, and **flystream.net** as major providers, plus **NetPlayz** (`netplayz.icu`) and **SweetFox** (`sweetfox.st`, via its Punkflix API) in a low-priority niche tier on the Stremio/WuPlay server. All scrapers resolve direct MP4 and HLS streams (up to 4K / 2160p) complete with localized subtitle tracks and ExoPlayer native header forwarding.

---

## 📱 Supported Platforms

1. **Nuvio (Android TV, Fire TV, Mobile)**:
   - Runs client-side scrapers in embedded QuickJS.
   - Installable directly via manifest URL below.
2. **WuPlay & Stremio (Android TV, Desktop, Web)**:
   - Compatible with the Stremio Addon Protocol (`/manifest.json`, `/stream/{type}/{id}.json`).
   - Self-hostable locally (`node server.js`) or deployable to Cloudflare Workers (`worker.js`). (Vercel hosts the static `landing/` docs page only.)

---

## 📺 Live Android TV Verification

Tested and verified live on **onn. 4K Plus Streaming (Android TV)** running Nuvio TV:

| 7Movies & Movy Stream Selection | Movy 4K HLS Live Playback |
| :---: | :---: |
| ![Streams Modal](docs/assets/streams_screen.png) | ![Movy Playback Active](docs/assets/movy_playback_osd.png) |
| *Stream selection sheet with 7Movies MP4s and Movy 4K HLS* | *Live 4K hardware decoding on Amlogic (`c2.amlogic.avc.decoder`), subtitles, and zero buffer stalls* |

---

## Providers

- **7Movies** — resolves 7movies.ac's VidLink upstream (direct MP4/HLS, 360p–4K, with captions) and automatically falls back to 7movies.ac's `/api/downloads` direct MKV/MP4 resolver for titles VidLink lacks (e.g. Raya and the Last Dragon).
- **Movy** — resolves movy.sx's stream API (api.wecollege.net). Custom seed handshake ("mvm1") decrypted using 100% pure ECMAScript byte codecs (QuickJS/Hermes safe). Direct HLS up to 2160p (4K) with subtitle tracks. Asks the site's 13 original-audio servers in the site's order (Miami + Boise first, then a sliding window of 3), so titles only the fallback servers carry (e.g. Reno 900p) are found too. See [Movy server fallback](docs/movy-server-fallback.md).
- **FlyStream** — resolves flystream.net's JSON stream API (`/api/streams`), ported from the hostreamio Dart `FlyStreamScraper`: title/year/IMDb looked up from the TMDB id, one row per HLS quality plus an **Auto** row (sources tagged `S1`, `S2`, …), with the challenge-browser session cookies forwarded to ExoPlayer (`reauth=session`). Needs the self-hosted companion (a Raspberry Pi or any Linux box running `server.js`). See [FlyStream Companion Guide](docs/flystream-companion.md).

### Niche Tier (Stremio / WuPlay Server)

Niche providers live under `src/stremio/` (server/Workers only, not Nuvio client plugins) and always rank **after** major providers (`Movy`, `7Movies`, `FlyStream`), with any `VidQueen` rows ranked last of all. By default (`NICHE_STRATEGY=hybrid`), the router fetches TMDB metadata in parallel with majors (0 added latency) to launch matched niche sources immediately, and falls back sequentially only when majors are weak, bounded by per-source `ActionBudget` caps (`NICHE_BUDGET_HOURLY=30`, `NICHE_BUDGET_DAILY=100`).

- **NetPlayz** (`src/stremio/netplayz-client.js`, `src/stremio/niche-providers.js`) — live pure-HTTP extractor with two browser-free backends:
  - **Bongx** (`h5-api.aoneroom.com` + `hub.netplayz.top?route=bongx4`): direct MP4 streams up to 4K/1080p + multilingual captions for stand-up specials, movies, and TV shows.
  - **Blue VN** (`hub.netplayz.top?route=blue` → `freetube.com.mx` → `moviking.ayama.fun` → `cdn.kaxate.fun`): direct HLS + subtitles for Vietnamese titles (`originalLanguage === "vi"`).
- **SweetFox** (`src/stremio/sweetfox-client.js`) — pure-HTTP adapter over the Punkflix JSON API (`punkflix.net/{movie,tv}/...json`): one request per title returns one fMP4/CMAF HLS master (up to 4K) plus VTT subtitles, labelled `[Niche] SweetFox (Punkflix) - <quality>`. SweetFox's own players are not used: they are Turnstile-gated (`q.vidgold.vip`), refuse third-party use with 403 + proof-of-work (Vidora), are binary-VM obfuscated (VidUp), are Cloudflare-blocked (Cinezo/VidCine), or duplicate `7Movies`.
- **Upstream handling (both sources):**
  - Each request's deadline covers the headers and the body (`fetchWithDeadline`).
  - Concurrent identical lookups, such as `/stream` and `/stremio/stream` for one title, share one upstream walk (`makeSingleFlight`).
  - SweetFox caches a 403 for 10 min and a 404 for 5 min and never retries them. A Punkflix `429` pauses every SweetFox lookup for max(10 min, `Retry-After`) and is logged once.
  - NetPlayz caches a metadata error for 30 s and a genuine miss for 5 min.
  - Log text lives in `src/stremio/niche-log-messages.js`.
- **SweetFox subtitles:**
  - **Why they go through the proxy:** Punkflix's `.vtt` files return 403 without its player's `Origin`/`Referer`, and players don't send a stream's headers when they fetch its subtitles. So the router points them at `/subtitles/file.vtt?url=...`.
  - **Which hosts get headers:** the subtitle proxy adds fixed headers only for hosts listed in `src/stremio/subtitle-host-headers.js`. It matches the exact host, over https, for `.vtt`/`.srt` paths only. Requests that carry those headers refuse redirects, and nothing in a client request can change the headers.
  - **Content type:** the proxy serves bodies that start with `WEBVTT` as `text/vtt` and everything else as SRT.
  - **When there are none:** Punkflix often has no subtitles for TV episodes. The add-on's `/subtitles` route still serves Movy's tracks for the player's menu.
- **Health:** the LAN-only `/companion/health` reports `niche: { strategy, budgets }` alongside the FlyStream state.

## ✨ Features & Engineering Optimizations

### 1. ExoPlayer Native Header Forwarding (`behaviorHints`)
- **Fixes HTTP 428 Precondition Required / Stream Blocked**: Media CDNs (`bcdn.hakunaymatata.com`, `moon.goldenkite.top`) reject desktop browser `Mozilla/5.0` User-Agents on byte-range requests without browser bot challenge cookies.
- **Decompiled DEX Architecture**: Reverse engineering of Nuvio TV's DEX (`com.nuvio.tv`) revealed that ExoPlayer's `OkHttpDataSource$Factory` extracts custom request headers from `StreamDto.behaviorHints.proxyHeaders.request` (via `ProxyHeadersDto(request=...)`), not bare top-level headers.
- Streams and HLS variants are bundled with:
  ```json
  "behaviorHints": {
    "notWebReady": true,
    "proxyHeaders": {
      "request": {
        "User-Agent": "okhttp/4.12.0",
        "Referer": "https://www.movy.sx/",
        "Origin": "https://www.movy.sx"
      }
    }
  }
  ```

### 2. Rate-Limit Resilience (HTTP 429 & HTTP 492)
- 7Movies: `fetchWithRetry` with exponential backoff and jitter for upstream rate limits (`HTTP 429`, Cloudflare/Fastly `HTTP 492`), honouring `Retry-After` (seconds or HTTP-date).
- FlyStream: HLS splitting fetches each source playlist once (a late fill reuses the same downloads), and a `429` pauses all playlist fetches for max(10 min, `Retry-After`). See [docs/flystream-companion.md §8](docs/flystream-companion.md#playlist-fetches-and-the-429-cooldown).
- Shared building blocks live in `src/shared/upstream-rate-limit.js`: `UpstreamCooldown` (subclass it to change which statuses count or how long to wait), `parseRetryAfterMs` and `makeConcurrencyLimiter`.
- Movy: one attempt per server, like the site itself; a `429` on `/seed` asks no server and a `429` from a server stops the fallback. Both are cached for 30 s so players' retries do not hammer the API.

### 2b. Bounded Lookups
- Every provider stays inside the router's 9 s per-provider deadline (`PROVIDER_DEADLINE_MS`): Movy and FlyStream run their own 8 s budgets, and timeouts abort the underlying request where the runtime supports it.
- Concurrent identical requests share one in-flight lookup (router, FlyStream, SweetFox, NetPlayz); failed lookups are cached briefly (30 s), real "no streams" answers longer.
- The niche clients' deadlines cover the response body too: a server that sends headers and then stalls is cut off at the deadline, not when it finally finishes.

### 3. $O(1)$ Time & Auxiliary Space Complexity
- **Constrained Hardware Optimization**: Android TV streaming devices typically operate with limited RAM (1.5 GB – 2 GB).
- **Bounded LRU/FIFO In-Memory Caches**:
  - `encCache`: Caches encrypted TMDB hashes for 10 minutes to eliminate redundant HTTP calls to `enc-dec.app`.
  - `streamCache`: Caches resolved stream lists to serve instant re-plays.
- **Streaming HLS Master Parser**: Parses HLS variants using single-pass regex scans rather than splitting multi-megabyte playlist strings into large in-memory arrays, preventing GC pauses in QuickJS / Hermes runtime.

---

## 🚀 Installation on Nuvio

> **Note:** Plugins require the **sideloaded** Nuvio build (Google Play Store builds have plugins disabled by policy).

### Repository Manifest URL:
```text
https://raw.githubusercontent.com/phuanh004/direct-streams-providers/refs/heads/main/manifest.json
```

> **Plugins vs Addons:** Paste the GitHub raw `manifest.json` URL under **Settings → Plugins** (NOT **Settings → Addons**). Only the self-hosted/Workers server `/manifest.json` implements the Stremio Addon protocol (and works in both Addons and Plugins).
>
> **FlyStream on Nuvio** needs the companion: install the repository from the companion instead, e.g. `http://<companion-host>.local:7070/manifest.json`. The companion address is injected into `providers/flystream.js` when the server serves it, so the GitHub copy has none and FlyStream returns no streams there. `.local` mDNS resolves natively on Android 12+ (verified on Onn 4K Plus / Android 14); on older Android TV boxes (< Android 12), use a static LAN IP / DHCP reservation instead.

### Method 1: Remote Install via Web Dashboard (Recommended)
1. On your phone or computer, visit [nuvio.tv/account](https://nuvio.tv/account) and sign in.
2. Navigate to **Plugins** → **Add plugin**.
3. Paste the manifest URL above and save.
4. The provider syncs to your TV immediately.

### Method 2: In-App on Android TV
1. Open Nuvio TV → Navigate to **Settings** → **Content & Discovery** → **Plugins**.
2. Click **Manage from phone** (scan QR code) OR paste the manifest URL directly into the **URL or short code** box and click **+ Add**.

> ⚠️ **Important Android TV Setting:**
> In Nuvio TV under **Settings → Content & Discovery → Plugins**, ensure **"Enable plugin providers globally"** is toggled **ON**. If this toggle is disabled, Nuvio will hide all plugin streams during discovery.

### What works with vs. without the companion server (Pi)

| Setup | 7Movies (VidLink + `7movies.ac` fallback) | Movy (up to 4K HLS + Reno fallback) | FlyStream | Notes |
|---|---|---|---|---|
| **Nuvio + GitHub manifest** (*Settings → Plugins*) | **Works** | **Works** | `0` streams | Runs 100% on the TV/phone/PC. FlyStream needs the companion's browser cookies. |
| **Nuvio + Companion manifest**, companion **off / away from home** | **Still works** | **Still works** | `0` streams | Cached `7movies.js` and `movy.js` still run directly; only updates and FlyStream need the companion. |
| **WuPlay** (`/manifest.json`) / **Stremio** (`/stremio/manifest.json`) pointing at LAN companion (`:7070`) | Down if off | Down if off | Down if off | Stremio/WuPlay query the server for every stream & subtitle request. Stremio's FlyStream also needs the HTTPS listener (`:7443`). |
| **WuPlay / Stremio** on **Cloudflare Workers** (`worker.js`) | **Works** | **Works** | `0` streams | Works globally with no Pi (incl. IMDb→TMDB + subtitle proxy); Workers cannot run Chromium for FlyStream. |

Client check on an Onn 4K Plus (Android TV 14), 2026-12-10, FlyStream S1 2160p, *Godzilla x Kong: The New Empire*:

| Client | Install | FlyStream rows | 4K playback |
|---|---|---|---|
| WuPlay 0.9.6-beta | `/manifest.json` | 4 | plays (3840×2160 decoder, first frame rendered) |
| Stremio 1.10.4 | `/stremio/manifest.json` + `:7443` | 4 | plays (3840×2160 decoder, progress advancing) |
| Nuvio TV 1.2.0-beta.6 | plugin from the companion | 4 | plays (3840×2160 decoder, progress advancing) |

---

## 📺 Installation on WuPlay & Stremio

WuPlay and Stremio communicate via the **Stremio Add-on Protocol**. You can run the provider server locally or deploy it serverlessly.

### Run Locally (Zero Dependencies)
```bash
# Start the add-on server on port 7070
npm run serve
```

Install on your device:
- **WuPlay (Android TV)**: WuPlay keeps add-ons in its cloud profile, edited at [config.wuplay.app](https://config.wuplay.app) (scan the QR code under **Settings → Configuration**). Add:
  ```text
  http://<your-host>.local:7070/manifest.json
  ```
  WuPlay calls the add-on from the TV, so a LAN address works; use the hostname so the add-on survives IP changes.
- **Stremio**: Under **Addons → Add addon**, paste the Stremio build of the manifest:
  ```text
  http://<your-ip>:7070/stremio/manifest.json
  ```
  FlyStream in Stremio also needs the companion's HTTPS listener. Stremio's built-in HLS proxy turns a query-less playlist URI into `….tsnull` (404), and it can only fetch `https://`. Self-signed certificates are fine:
  ```bash
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=dsp-companion" \
    -keyout ~/.config/dsp/key.pem -out ~/.config/dsp/cert.pem
  # .env
  STREMIO_HLS_HTTPS_PORT=7443
  HTTPS_CERT=/home/<user>/.config/dsp/cert.pem
  HTTPS_KEY=/home/<user>/.config/dsp/key.pem
  ```
  FlyStream rows from `/stremio/` then point at `https://<your-ip>:7443/hls/flystream/media.m3u8`. This route is LAN-only and accepts FlyStream playlist URLs only. Keep WuPlay on the root `/manifest.json`, whose rows are unchanged.

---

## 🛠️ Development & Testing

### Prerequisites
- Node.js 18+ (tested up to Node 26)

### Build & Run Tests
```bash
# Clone the repository
git clone https://github.com/phuanh004/direct-streams-providers.git
cd direct-streams-providers

# Install dependencies (esbuild)
npm install

# Bundle scrapers
npm run build

# Offline suites (no network: every upstream is stubbed)
npm run test:offline

# Live end-to-end checks (query the real sites; keep them occasional)
npm test
```

`test:offline` runs all 17 offline Node suites plus the Python unit tests for `scripts/netlog_probe.py` (`python3 -m unittest discover -s scripts -p "test_*.py"`; no browser needed). The Node suites are `test-offline-units.js`, `test-router-offline.js`, `test-id-resolver-offline.js`, `test-flystream.js`, `test-challenge-browser-offline.js`, `test-movy-offline.js`, `test-quickjs-sandbox-offline.js`, `test-stremio-hls-offline.js`, `test-flystream-session-recovery-offline.js`, `test-flystream-action-budget-offline.js`, `test-flystream-auto-row-offline.js`, `test-companion-health-offline.js`, `test-niche-tier-offline.js`, `test-flystream-expansion-politeness-offline.js`, `test-upstream-rate-limit-offline.js`, `test-niche-politeness-offline.js`, and `test-subtitle-host-headers-offline.js`.

### Network Inspection (`scripts/netlog_probe.py`)
Use this to find a site's JSON API before writing an adapter. It records one page load in Patchright: HTML documents, XHR/fetch, GraphQL, WebSocket frames, media and subtitle requests, failed requests, child frames, an optional HAR, and a screenshot.

```bash
~/.claude/skills/.venv/bin/python3 scripts/netlog_probe.py --url "https://example.org/movie/1" --channel chrome --har --wait 5
```

- **Checkpoint stop:** the page is checked for a CAPTCHA, Turnstile or "verify you are human" checkpoint every 0.5 s during `--wait`. If one appears, the run takes a screenshot and exits with code `2`. It never solves, waits out or bypasses a checkpoint.
- **Redaction:** `Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization` and `X-API-Key` are redacted in the JSON log. The HAR is rewritten after recording so those headers and every cookie value are redacted there too; Playwright has no option for this itself.
- **Treat output as private:** URLs and query strings are kept as captured, and they can carry tokens. Output goes to `output/`, which is gitignored.

### Test Suite Output
The test runner queries live movie and TV show titles, verifying resolution, subtitle counts, and `behaviorHints` structure:
```text
== Oppenheimer (movie 872585): 1 stream(s)
- [480p] https://bcdnxw.hakunaymatata.com/... subs=11

== Breaking Bad S01E01 (tv 1396): 4 stream(s)
- [1080p] https://bcdn.hakunaymatata.com/... subs=8
- [720p] https://bcdn.hakunaymatata.com/... subs=8
- [480p] https://bcdn.hakunaymatata.com/... subs=8
- [360p] https://bcdn.hakunaymatata.com/... subs=8

== Nonexistent (movie 999999999): 0 stream(s)

✓ All assertion tests passed! SUMMARY movie: 1 tv: 4 missing: 0
```

---

## 🔍 Technical Architecture

```
[Nuvio TV App]
     │
     │ 1. Passes clean TMDB ID (e.g. 1423191)
     ▼
[7Movies Scraper (QuickJS)]
     │
     │ 2. GET https://enc-dec.app/api/enc-vidlink?text={tmdbId}
     │    (Encrypted Hash Cached in Memory O(1))
     ▼
[VidLink Upstream API]
     │
     │ 3. GET https://vidlink.pro/api/b/{movie|tv}/{hash}
     │    (Resolves qualities, direct signed CDN URLs & VTT captions)
     ▼
[Nuvio ExoPlayer (AndroidX Media3)]
     │
     │ 4. Receives stream + behaviorHints.proxyHeaders.request
     │    (User-Agent: okhttp/4.12.0)
     ▼
[HakunaMatata CDN (bcdn.hakunaymatata.com)]
     │
     │ 5. Returns HTTP 206 Partial Content (Bypasses bot-block)
     ▼
[Hardware Video Decoder (c2.amlogic.avc.decoder)]
     │
     └─► Smooth 1080p Playback + Synced Subtitles
```

---

## 📄 License
MIT License. Created and maintained for Nuvio community streaming.
