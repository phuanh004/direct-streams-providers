"""Offline unit tests for scripts/netlog_probe.py (no browser, no network).

Run: python3 -m unittest discover -s scripts -p "test_*.py"
"""

import asyncio
import json
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import netlog_probe as probe  # noqa: E402


def har(entries):
    return {"log": {"version": "1.2", "entries": entries}}


class RedactHeadersTest(unittest.TestCase):
    def test_case_insensitive_and_untouched_others(self):
        out = probe.redact_headers({"Cookie": "a=1", "AUTHORIZATION": "Bearer x", "x-api-key": "k", "Accept": "*/*"})
        self.assertEqual(out["Cookie"], probe.REDACTED)
        self.assertEqual(out["AUTHORIZATION"], probe.REDACTED)
        self.assertEqual(out["x-api-key"], probe.REDACTED)
        self.assertEqual(out["Accept"], "*/*")

    def test_empty_and_none(self):
        self.assertEqual(probe.redact_headers(None), {})
        self.assertEqual(probe.redact_headers({}), {})


class RedactHarTest(unittest.TestCase):
    def sample(self):
        return har([
            {
                "request": {
                    "headers": [
                        {"name": "Cookie", "value": "sid=secret"},
                        {"name": "authorization", "value": "Bearer t"},
                        {"name": "Accept", "value": "application/json"},
                    ],
                    "cookies": [{"name": "sid", "value": "secret"}],
                },
                "response": {
                    "headers": [{"name": "Set-Cookie", "value": "sid=new; HttpOnly"}, {"name": "Content-Type", "value": "text/html"}],
                    "cookies": [{"name": "sid", "value": "new"}],
                },
            },
            {"request": {"headers": [{"name": "Proxy-Authorization", "value": "Basic x"}]}, "response": {}},
        ])

    def test_redacts_headers_and_cookies(self):
        data = self.sample()
        self.assertEqual(probe.redact_har_data(data), 6)
        text = json.dumps(data)
        for secret in ("sid=secret", "Bearer t", "sid=new", "Basic x", '"secret"', '"new"'):
            self.assertNotIn(secret, text)
        self.assertIn("application/json", text)
        self.assertIn("text/html", text)
        self.assertIn('"name": "sid"', text, "cookie names are kept, only values go")

    def test_idempotent(self):
        data = self.sample()
        probe.redact_har_data(data)
        self.assertEqual(probe.redact_har_data(data), 0)

    def test_malformed_entries_are_skipped(self):
        for bad in (None, {}, {"log": None}, {"log": {"entries": None}}, har([None, "x", {"request": "x"}, {"request": {"headers": [None, "h"]}}])):
            self.assertEqual(probe.redact_har_data(bad), 0)

    def test_file_roundtrip_and_unreadable(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "t.har")
            with open(path, "w", encoding="utf-8") as f:
                json.dump(self.sample(), f)
            self.assertEqual(probe.redact_har_file(path), 6)
            with open(path, encoding="utf-8") as f:
                self.assertNotIn("sid=secret", f.read())
            self.assertFalse(os.path.exists(path + ".tmp"))
            bad = os.path.join(d, "bad.har")
            with open(bad, "w", encoding="utf-8") as f:
                f.write("{not json")
            self.assertIsNone(probe.redact_har_file(bad))
            self.assertIsNone(probe.redact_har_file(os.path.join(d, "missing.har")))


class CheckpointPatternTest(unittest.TestCase):
    def test_url_pattern(self):
        for u in ("https://challenges.cloudflare.com/cdn-cgi/x", "https://www.google.com/recaptcha/api2", "https://hcaptcha.com/1", "https://x/turnstile/v0"):
            self.assertTrue(probe.CHECKPOINT_URL_RE.search(u), u)
        self.assertFalse(probe.CHECKPOINT_URL_RE.search("https://punkflix.net/movie/1.json"))

    def test_text_pattern(self):
        for t in ("Verify you are human", "verify that you are not a robot", "Just a moment...", "Are you a robot?", "Human Verification"):
            self.assertTrue(probe.CHECKPOINT_TEXT_RE.search(t), t)
        for t in ("Watch movies", "Just a moment please", "human rights"):
            self.assertFalse(probe.CHECKPOINT_TEXT_RE.search(t), t)


class FakeFrame:
    def __init__(self, url):
        self.url = url


class FakePage:
    """Page whose checkpoint appears after `appear_after` detect_checkpoint calls (None = never)."""

    def __init__(self, appear_after=None):
        self.calls = 0
        self.appear_after = appear_after
        self.main = FakeFrame("https://example.org/")

    @property
    def frames(self):
        self.calls += 1
        if self.appear_after is not None and self.calls > self.appear_after:
            return [self.main, FakeFrame("https://challenges.cloudflare.com/turnstile/if/ov2")]
        return [self.main]

    async def title(self):
        return "Example"

    async def evaluate(self, _script):
        return "Welcome"


class WaitWatchingTest(unittest.TestCase):
    def test_stops_as_soon_as_checkpoint_appears(self):
        page = FakePage(appear_after=2)
        t = time.monotonic()
        reason = asyncio.run(probe.wait_watching_for_checkpoint(page, wait_sec=5, poll_sec=0.05))
        self.assertIn("challenge frame", reason)
        self.assertLess(time.monotonic() - t, 1.0, "must not sit out the whole --wait")

    def test_checkpoint_already_there(self):
        reason = asyncio.run(probe.wait_watching_for_checkpoint(FakePage(appear_after=0), wait_sec=5, poll_sec=0.05))
        self.assertIsNotNone(reason)

    def test_full_wait_without_checkpoint(self):
        t = time.monotonic()
        self.assertIsNone(asyncio.run(probe.wait_watching_for_checkpoint(FakePage(), wait_sec=0.3, poll_sec=0.05)))
        self.assertGreaterEqual(time.monotonic() - t, 0.28)

    def test_zero_wait_checks_once(self):
        page = FakePage()
        self.assertIsNone(asyncio.run(probe.wait_watching_for_checkpoint(page, wait_sec=0, poll_sec=0.05)))
        self.assertEqual(page.calls, 1)


if __name__ == "__main__":
    unittest.main()
