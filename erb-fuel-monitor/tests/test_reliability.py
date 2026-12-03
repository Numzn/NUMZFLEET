"""Reliability of the price scraper: retries, back-off, sanity checks, daily reconcile, freshness, atomic cache.

Everything runs offline: ERB is replaced by canned scrape results / fake HTTP responses, the clock by a fixed
Lusaka time, and the data directory by a temporary one.
"""
import json
import logging
import os
import shutil
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

import requests
from zoneinfo import ZoneInfo

import api_server
from config import Config
from erb_scraper_final import ERBFuelPriceMonitor
from monitor_cycle import (
    MonitorCycle,
    load_monitor_state,
    promote_pending_to_published,
    run_reconcile,
    save_pending_prices,
)
from price_comparator import PriceComparator
from reliability import (
    backoff_minutes,
    freshness,
    is_transient_status,
    month_relation,
    period_of,
    price_jumps,
    retry_delay_seconds,
)
from scheduler import ERBScheduler

LUSAKA = ZoneInfo("Africa/Lusaka")
FUELS = ["Petrol", "Diesel", "Kerosene", "Jet A-1"]


def lusaka(y, m, d, hh=6, mm=30):
    return datetime(y, m, d, hh, mm, tzinfo=LUSAKA)


def scrape_ok(petrol, diesel, kerosene, year, month):
    return {
        "status": "success",
        "data": {"Petrol": str(petrol), "Diesel": str(diesel), "Kerosene": str(kerosene)},
        "source": {"period": f"{year}-{month:02d}", "year": year, "month": month, "page_url": "p", "pdf_url": "f"},
    }


class TestPureHelpers(unittest.TestCase):
    def test_backoff_doubles_and_is_capped(self):
        self.assertEqual([backoff_minutes(n, 120) for n in (0, 1, 2, 3, 4, 5, 6, 7, 8)], [0, 2, 4, 8, 16, 32, 64, 120, 120])
        self.assertEqual(backoff_minutes(500, 30), 30)

    def test_retry_delay_grows(self):
        self.assertEqual([retry_delay_seconds(n, 2) for n in (1, 2, 3)], [2, 4, 8])

    def test_only_server_trouble_is_transient(self):
        self.assertTrue(all(is_transient_status(s) for s in (429, 500, 502, 503, 504)))
        self.assertFalse(any(is_transient_status(s) for s in (None, 200, 301, 400, 403, 404, 410)))

    def test_price_jumps(self):
        old = {"Petrol": 33.0, "Diesel": 34.0, "Kerosene": 32.0}
        self.assertEqual(price_jumps({"Petrol": "34.0", "Diesel": "35.0"}, old, 30, FUELS), [])
        found = price_jumps({"Petrol": "50.0", "Diesel": "34.0"}, old, 30, FUELS)
        self.assertEqual(len(found), 1)
        self.assertIn("Petrol", found[0])
        self.assertIn("+52%", found[0])
        self.assertEqual(len(price_jumps({"Petrol": "10"}, old, 30, FUELS)), 1)  # a halving is as suspicious as a doubling

    def test_price_jumps_ignores_what_it_cannot_compare(self):
        self.assertEqual(price_jumps({"Petrol": "99"}, None, 30, FUELS), [])
        self.assertEqual(price_jumps({"Petrol": "99"}, {}, 30, FUELS), [])
        self.assertEqual(price_jumps({"Jet A-1": "99"}, {"Petrol": 33}, 30, FUELS), [])  # fuel missing on one side
        self.assertEqual(price_jumps({"Petrol": "x"}, {"Petrol": 33}, 30, FUELS), [])

    def test_period_and_relation(self):
        self.assertEqual(period_of({"year": 2026, "month": 12}), (2026, 12))
        self.assertIsNone(period_of({"year": 2026, "month": 13}))
        self.assertIsNone(period_of({"month": 5}))
        self.assertIsNone(period_of(None))
        now = lusaka(2026, 12, 5)
        self.assertEqual(month_relation((2026, 12), now), "current")
        self.assertEqual(month_relation((2027, 1), now), "future")
        self.assertEqual(month_relation((2026, 11), now), "past")
        self.assertEqual(month_relation(None, now), "unknown")


class TestFreshness(unittest.TestCase):
    NOW = lusaka(2026, 12, 10, 12, 0)

    def payload(self, year=2026, month=12, hours_ago=2.0, with_source=True):
        stamp = (self.NOW.astimezone(timezone.utc) - timedelta(hours=hours_ago)).replace(tzinfo=None).isoformat()
        doc = {"status": "success", "data": {"Petrol": 34.63}, "timestamp": stamp, "verified_at": stamp}
        if with_source:
            doc["source"] = {"year": year, "month": month}
        return doc

    def test_nothing_cached_is_stale(self):
        for empty in (None, {}, {"data": {}}):
            out = freshness(empty, self.NOW, 3, 72)
            self.assertTrue(out["stale"])
            self.assertFalse(out["present"])

    def test_current_month_recently_read_is_fresh(self):
        out = freshness(self.payload(), self.NOW, 3, 72)
        self.assertFalse(out["stale"])
        self.assertEqual(out["period"], "December 2026")
        self.assertEqual(out["age_hours"], 2.0)

    def test_previous_month_is_stale_only_after_the_grace_days(self):
        old = self.payload(month=11)
        self.assertTrue(freshness(old, self.NOW, 3, 72)["stale"])  # the 10th: well past the grace period
        early = lusaka(2026, 12, 2, 12, 0)
        out = freshness(old, early, 3, 72)
        self.assertFalse(out["stale"])  # the 2nd: ERB may simply not have published yet

    def test_not_read_for_days_is_stale(self):
        out = freshness(self.payload(hours_ago=100), self.NOW, 3, 72)
        self.assertTrue(out["stale"])
        self.assertIn("100", out["stale_reason"])

    def test_old_cache_files_without_source_use_their_timestamp_month(self):
        out = freshness(self.payload(with_source=False), self.NOW, 3, 72)
        self.assertFalse(out["stale"])
        self.assertEqual(out["period"], "December 2026")
        out = freshness(self.payload(with_source=False, hours_ago=24 * 20), self.NOW, 3, 72)
        self.assertTrue(out["stale"])


class FakeResponse:
    def __init__(self, url, status=200, body=b"ok"):
        self.url, self.status_code, self.content = url, status, body
        self.text = body.decode()

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.exceptions.HTTPError(f"{self.status_code}", response=self)


class TestHttpRetry(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self._saved = (Config.DATA_DIR, Config.ERB_HTTP_ATTEMPTS, Config.ERB_HTTP_RETRY_SECONDS)
        Config.DATA_DIR = self.tmp
        Config.ERB_HTTP_ATTEMPTS, Config.ERB_HTTP_RETRY_SECONDS = 3, 2
        self.monitor = ERBFuelPriceMonitor()

    def tearDown(self):
        Config.DATA_DIR, Config.ERB_HTTP_ATTEMPTS, Config.ERB_HTTP_RETRY_SECONDS = self._saved
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_get(self, outcomes):
        queue = list(outcomes)
        calls = []

        def fake_get(url, **kwargs):
            calls.append(url)
            item = queue.pop(0)
            if isinstance(item, Exception):
                raise item
            return item

        slept = []
        with patch("erb_scraper_final.requests.get", side_effect=fake_get), patch("erb_scraper_final.time.sleep", side_effect=slept.append):
            try:
                result = self.monitor._http_get("https://www.erb.org.zm/x")
                error = None
            except Exception as exc:  # noqa: BLE001 - the test inspects which one
                result, error = None, exc
        return result, error, calls, slept

    def test_a_server_error_is_retried_and_then_succeeds(self):
        result, error, calls, slept = self.run_get([FakeResponse("u", 503), FakeResponse("u", 200)])
        self.assertIsNone(error)
        self.assertEqual(result.status_code, 200)
        self.assertEqual((len(calls), slept), (2, [2.0]))

    def test_connection_errors_use_up_the_attempts_with_growing_pauses_then_raise(self):
        boom = requests.exceptions.ConnectionError("down")
        result, error, calls, slept = self.run_get([boom, boom, boom])
        self.assertIsInstance(error, requests.exceptions.ConnectionError)
        self.assertEqual((len(calls), slept), (3, [2.0, 4.0]))

    def test_a_timeout_is_retried(self):
        result, error, calls, slept = self.run_get([requests.exceptions.Timeout("slow"), FakeResponse("u")])
        self.assertIsNone(error)
        self.assertEqual(len(calls), 2)

    def test_a_missing_page_is_not_retried(self):
        result, error, calls, slept = self.run_get([FakeResponse("u", 404)])
        self.assertIsInstance(error, requests.exceptions.HTTPError)
        self.assertEqual((len(calls), slept), (1, []))

    def test_a_block_is_not_retried(self):
        result, error, calls, slept = self.run_get([FakeResponse("u", 403)])
        self.assertEqual((len(calls), slept), (1, []))

    def test_a_persistent_server_error_raises_after_the_last_attempt(self):
        result, error, calls, slept = self.run_get([FakeResponse("u", 502)] * 3)
        self.assertIsInstance(error, requests.exceptions.HTTPError)
        self.assertEqual(len(calls), 3)


class CycleCase(unittest.TestCase):
    """Fixture: temporary data dir, real PriceComparator, scripted ERB results, fixed Lusaka clock."""

    KEYS = ("DATA_DIR", "PRICES_FILE", "PENDING_PRICES_FILE", "MONITOR_STATE_FILE", "S3_ENABLED", "EMAIL_ENABLED", "MONITOR_TZ",
            "MONITOR_MIN_DAY", "MONITOR_WINDOW_START", "MONITOR_WINDOW_END_HOUR", "ERB_RECONCILE_HOUR",
            "ERB_MAX_PRICE_JUMP_PCT", "ERB_ACCEPT_LARGE_CHANGE", "ERB_FAILURE_BACKOFF_MAX_MINUTES", "ERB_ERROR_NOTIFY_HOURS")

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self._saved = {k: getattr(Config, k) for k in self.KEYS}
        Config.DATA_DIR = self.tmp
        Config.PRICES_FILE = os.path.join(self.tmp, "fuel_prices.json")
        Config.PENDING_PRICES_FILE = os.path.join(self.tmp, "fuel_prices_pending.json")
        Config.MONITOR_STATE_FILE = os.path.join(self.tmp, "monitor_state.json")
        Config.S3_ENABLED = False
        Config.EMAIL_ENABLED = False
        Config.MONITOR_TZ = "Africa/Lusaka"
        Config.MONITOR_MIN_DAY = 25
        Config.MONITOR_WINDOW_START = "15:00"
        Config.MONITOR_WINDOW_END_HOUR = 0
        Config.ERB_RECONCILE_HOUR = 6
        Config.ERB_MAX_PRICE_JUMP_PCT = 30
        Config.ERB_ACCEPT_LARGE_CHANGE = False
        Config.ERB_FAILURE_BACKOFF_MAX_MINUTES = 120
        Config.ERB_ERROR_NOTIFY_HOURS = 6

    def tearDown(self):
        for k, v in self._saved.items():
            setattr(Config, k, v)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def cycle(self, results):
        monitor = MagicMock()
        monitor.price_comparator = PriceComparator()
        queue = list(results)
        monitor.scrape_erb_prices.side_effect = lambda: queue.pop(0) if queue else {"status": "error", "message": "queue empty"}
        self.monitor = monitor
        return MonitorCycle(monitor)

    def tick_at(self, cycle, when):
        with patch.object(MonitorCycle, "_now_lusaka", return_value=when):
            return cycle.tick()

    def served(self):
        with open(Config.PRICES_FILE, encoding="utf-8") as f:
            return json.load(f)


class TestDailyReconcile(CycleCase):
    def test_no_scrape_before_the_reconcile_hour(self):
        cycle = self.cycle([scrape_ok(34.63, 38.18, 33.94, 2026, 12)])
        r = self.tick_at(cycle, lusaka(2026, 12, 5, 5, 0))
        self.assertEqual(r["action"], "outside_window")
        self.monitor.scrape_erb_prices.assert_not_called()

    def test_first_ever_run_publishes_with_its_source(self):
        cycle = self.cycle([scrape_ok(34.63, 38.18, 33.94, 2026, 12)])
        r = self.tick_at(cycle, lusaka(2026, 12, 5, 6, 30))
        self.assertEqual((r["status"], r["action"]), ("ok", "reconcile_published_first"))
        doc = self.served()
        self.assertEqual(doc["data"], {"Petrol": 34.63, "Diesel": 38.18, "Kerosene": 33.94})
        self.assertEqual((doc["source"]["year"], doc["source"]["month"]), (2026, 12))
        self.assertIn("verified_at", doc)

    def test_runs_once_a_day_and_only_verifies_when_nothing_changed(self):
        same = scrape_ok(34.63, 38.18, 33.94, 2026, 12)
        cycle = self.cycle([same, same])
        self.tick_at(cycle, lusaka(2026, 12, 5, 6, 30))
        first = self.served()
        again = self.tick_at(cycle, lusaka(2026, 12, 5, 9, 0))  # same day: no second scrape
        self.assertEqual(again["action"], "outside_window")
        self.assertEqual(self.monitor.scrape_erb_prices.call_count, 1)
        nxt = self.tick_at(cycle, lusaka(2026, 12, 6, 6, 5))
        self.assertEqual(nxt["action"], "reconcile_verified")
        second = self.served()
        self.assertEqual(second["timestamp"], first["timestamp"], "published time must not move when nothing changed")
        self.assertGreaterEqual(second["verified_at"], first["verified_at"])

    def test_changed_prices_for_the_current_month_are_published(self):
        cycle = self.cycle([scrape_ok(34.63, 38.18, 33.94, 2026, 12), scrape_ok(35.10, 38.50, 34.20, 2026, 12)])
        self.tick_at(cycle, lusaka(2026, 12, 5, 6, 30))
        r = self.tick_at(cycle, lusaka(2026, 12, 6, 6, 30))
        self.assertEqual(r["action"], "reconcile_published")
        self.assertEqual(self.served()["data"]["Petrol"], 35.10)

    def test_a_future_month_is_held_while_something_is_served(self):
        cycle = self.cycle([scrape_ok(34.63, 38.18, 33.94, 2026, 12), scrape_ok(36.0, 39.0, 35.0, 2027, 1)])
        self.tick_at(cycle, lusaka(2026, 12, 5, 6, 30))
        r = self.tick_at(cycle, lusaka(2026, 12, 6, 6, 30))
        self.assertEqual(r["action"], "reconcile_future_hold")
        self.assertEqual(self.served()["data"]["Petrol"], 34.63)

    def test_a_future_month_is_better_than_nothing_on_a_fresh_install(self):
        cycle = self.cycle([scrape_ok(36.0, 39.0, 35.0, 2027, 1)])
        r = self.tick_at(cycle, lusaka(2026, 12, 29, 6, 30))
        self.assertEqual(r["action"], "reconcile_published_first")
        self.assertEqual(self.served()["data"]["Petrol"], 36.0)

    def test_an_older_month_never_replaces_a_newer_one(self):
        cycle = self.cycle([scrape_ok(34.63, 38.18, 33.94, 2026, 12), scrape_ok(33.06, 34.45, 32.08, 2026, 11)])
        self.tick_at(cycle, lusaka(2026, 12, 5, 6, 30))
        r = self.tick_at(cycle, lusaka(2026, 12, 6, 6, 30))
        self.assertEqual(r["action"], "reconcile_older_than_served")
        self.assertEqual(self.served()["data"]["Petrol"], 34.63)

    def test_new_month_with_identical_prices_still_updates_the_period(self):
        cycle = self.cycle([scrape_ok(34.63, 38.18, 33.94, 2026, 12), scrape_ok(34.63, 38.18, 33.94, 2027, 1)])
        self.tick_at(cycle, lusaka(2026, 12, 5, 6, 30))
        r = self.tick_at(cycle, lusaka(2027, 1, 2, 6, 30))
        self.assertEqual(r["action"], "reconcile_published")
        self.assertEqual(self.served()["source"]["month"], 1)

    def test_a_suspicious_jump_is_held_back_and_backed_off(self):
        cycle = self.cycle([scrape_ok(34.63, 38.18, 33.94, 2026, 12), scrape_ok(70.0, 38.18, 33.94, 2026, 12)])
        self.tick_at(cycle, lusaka(2026, 12, 5, 6, 30))
        r = self.tick_at(cycle, lusaka(2026, 12, 6, 6, 30))
        self.assertEqual((r["status"], r["action"]), ("error", "held_back"))
        self.assertIn("Petrol", r["message"])
        self.assertEqual(self.served()["data"]["Petrol"], 34.63)
        state = load_monitor_state()
        self.assertEqual(state.consecutive_failures, 1)
        self.assertIn("suspicious", state.last_error)

    def test_a_large_change_can_be_accepted_explicitly(self):
        Config.ERB_ACCEPT_LARGE_CHANGE = True
        cycle = self.cycle([scrape_ok(34.63, 38.18, 33.94, 2026, 12), scrape_ok(70.0, 38.18, 33.94, 2026, 12)])
        self.tick_at(cycle, lusaka(2026, 12, 5, 6, 30))
        r = self.tick_at(cycle, lusaka(2026, 12, 6, 6, 30))
        self.assertEqual(r["action"], "reconcile_published")
        self.assertEqual(self.served()["data"]["Petrol"], 70.0)

    def test_run_reconcile_helper_and_startup_send_no_email(self):
        Config.EMAIL_ENABLED = True
        cycle = self.cycle([scrape_ok(34.63, 38.18, 33.94, 2026, 12)])
        with patch.object(MonitorCycle, "_now_lusaka", return_value=lusaka(2026, 12, 5, 2, 0)):
            out = run_reconcile(self.monitor, startup=True)  # works at any hour, ignores the once-a-day gate
        self.assertEqual(out["action"], "reconcile_published_first")
        self.monitor.email_notifier.send_publish_notification.assert_not_called()

    def test_a_scheduled_reconcile_that_publishes_sends_the_publish_email(self):
        Config.EMAIL_ENABLED = True
        cycle = self.cycle([scrape_ok(34.63, 38.18, 33.94, 2026, 12)])
        self.tick_at(cycle, lusaka(2026, 12, 5, 6, 30))
        self.monitor.email_notifier.send_publish_notification.assert_called_once()


class TestFailureHandling(CycleCase):
    def test_failure_backs_off_instead_of_retrying_every_minute(self):
        cycle = self.cycle([{"status": "error", "message": "boom"}, scrape_ok(34.63, 38.18, 33.94, 2026, 12)])
        t0 = lusaka(2026, 12, 5, 6, 30)
        r = self.tick_at(cycle, t0)
        self.assertEqual((r["status"], r["action"]), ("error", "reconcile_scrape"))
        self.assertEqual(self.monitor.scrape_erb_prices.call_count, 1)
        quiet = self.tick_at(cycle, t0 + timedelta(minutes=1))
        self.assertEqual(quiet["action"], "backoff")
        self.assertEqual(self.monitor.scrape_erb_prices.call_count, 1)
        retry = self.tick_at(cycle, t0 + timedelta(minutes=3))  # 2-minute back-off has passed
        self.assertEqual(retry["action"], "reconcile_published_first")
        state = load_monitor_state()
        self.assertEqual((state.consecutive_failures, state.retry_not_before_iso, state.last_error), (0, None, None))

    def test_back_off_grows_and_is_capped(self):
        Config.ERB_FAILURE_BACKOFF_MAX_MINUTES = 8
        cycle = self.cycle([{"status": "error", "message": "x"}] * 6)
        when = lusaka(2026, 12, 5, 6, 30)
        waits = []
        for _ in range(5):
            self.tick_at(cycle, when)
            state = load_monitor_state()
            until = datetime.fromisoformat(state.retry_not_before_iso)
            waits.append(int((until - when).total_seconds() // 60))
            when = until + timedelta(seconds=1)
        self.assertEqual(waits, [2, 4, 8, 8, 8])

    def test_the_error_email_is_rate_limited(self):
        Config.EMAIL_ENABLED = True
        cycle = self.cycle([{"status": "error", "message": "boom"}] * 5)
        when = lusaka(2026, 12, 5, 6, 30)
        for _ in range(3):  # three failures in a row, minutes apart
            self.tick_at(cycle, when)
            when = datetime.fromisoformat(load_monitor_state().retry_not_before_iso) + timedelta(seconds=1)
        self.assertEqual(self.monitor.email_notifier.send_error_notification.call_count, 1)
        self.tick_at(cycle, when + timedelta(hours=7))  # long after: one more reminder
        self.assertEqual(self.monitor.email_notifier.send_error_notification.call_count, 2)

    def test_an_email_failure_does_not_break_the_loop(self):
        Config.EMAIL_ENABLED = True
        cycle = self.cycle([{"status": "error", "message": "boom"}])
        self.monitor.email_notifier.send_error_notification.side_effect = RuntimeError("smtp down")
        r = self.tick_at(cycle, lusaka(2026, 12, 5, 6, 30))
        self.assertEqual(r["action"], "reconcile_scrape")

    def test_failures_leave_the_served_prices_untouched(self):
        cycle = self.cycle([scrape_ok(34.63, 38.18, 33.94, 2026, 12), {"status": "error", "message": "ERB down"}])
        self.tick_at(cycle, lusaka(2026, 12, 5, 6, 30))
        before = self.served()
        self.tick_at(cycle, lusaka(2026, 12, 6, 6, 30))
        self.assertEqual(self.served(), before)

    def test_window_failures_back_off_too(self):
        Config.ERB_RECONCILE_HOUR = 24
        cycle = self.cycle([{"status": "error", "message": "ERB down"}] * 3)
        t = lusaka(2026, 12, 28, 15, 5)
        self.assertEqual(self.tick_at(cycle, t)["action"], "scrape")
        self.assertEqual(self.tick_at(cycle, t + timedelta(minutes=1))["action"], "backoff")
        self.assertEqual(self.monitor.scrape_erb_prices.call_count, 1)

    def test_window_detection_refuses_a_suspicious_jump(self):
        Config.ERB_RECONCILE_HOUR = 24
        PriceComparator().save_current_prices({"Petrol": "34.63", "Diesel": "38.18", "Kerosene": "33.94"})
        cycle = self.cycle([scrape_ok(80.0, 38.18, 33.94, 2027, 1)])
        r = self.tick_at(cycle, lusaka(2026, 12, 28, 15, 5))
        self.assertEqual((r["status"], r["action"]), ("error", "held_back"))
        self.assertFalse(os.path.exists(Config.PENDING_PRICES_FILE))

    def test_window_detection_carries_the_source_into_the_pending_file_and_the_publish(self):
        Config.ERB_RECONCILE_HOUR = 24
        PriceComparator().save_current_prices({"Petrol": "34.63", "Diesel": "38.18", "Kerosene": "33.94"})
        cycle = self.cycle([scrape_ok(35.5, 38.9, 34.1, 2027, 1)])
        r = self.tick_at(cycle, lusaka(2026, 12, 28, 15, 5))
        self.assertEqual(r["action"], "detected_at_open")
        with open(Config.PENDING_PRICES_FILE, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["_meta"]["source"]["month"], 1)
        self.assertTrue(promote_pending_to_published(PriceComparator()))
        self.assertEqual(self.served()["source"]["month"], 1)


class TestPriceFile(CycleCase):
    def test_save_records_source_and_verification(self):
        PriceComparator().save_current_prices({"Petrol": "34.63"}, source={"year": 2026, "month": 12})
        doc = self.served()
        self.assertEqual(doc["source"], {"year": 2026, "month": 12})
        self.assertEqual(doc["verified_at"], doc["timestamp"])

    def test_old_call_style_still_works(self):
        self.assertTrue(PriceComparator().save_current_prices({"Petrol": "34.63"}))
        self.assertNotIn("source", self.served())

    def test_touch_verified_moves_only_verified_at(self):
        pc = PriceComparator()
        pc.save_current_prices({"Petrol": "34.63"}, source={"year": 2026, "month": 12})
        first = self.served()
        self.assertTrue(pc.touch_verified({"year": 1999, "month": 1}))
        second = self.served()
        self.assertEqual(second["timestamp"], first["timestamp"])
        self.assertEqual(second["source"], first["source"], "an existing source block must not be overwritten")
        self.assertGreaterEqual(second["verified_at"], first["verified_at"])

    def test_touch_verified_fills_a_missing_source_and_needs_a_file(self):
        pc = PriceComparator()
        self.assertFalse(pc.touch_verified({"year": 2026, "month": 12}))
        pc.save_current_prices({"Petrol": "34.63"})
        self.assertTrue(pc.touch_verified({"year": 2026, "month": 12}))
        self.assertEqual(self.served()["source"]["month"], 12)

    def test_writes_are_atomic_and_leave_no_temp_files(self):
        pc = PriceComparator()
        for i in range(5):
            pc.save_current_prices({"Petrol": str(30 + i)})
        self.assertEqual([n for n in os.listdir(self.tmp) if n.startswith(".tmp")], [])
        with patch("price_comparator.os.replace", side_effect=OSError("disk full")):
            self.assertFalse(pc.save_current_prices({"Petrol": "99"}))
        self.assertEqual(self.served()["data"]["Petrol"], 34.0, "a failed write must leave the previous file intact")
        self.assertEqual([n for n in os.listdir(self.tmp) if n.startswith(".tmp")], [])


class TestApiFreshness(CycleCase):
    def test_health_reports_missing_prices_but_stays_up(self):
        out = api_server.health()
        self.assertEqual(out["status"], "ok")
        self.assertFalse(out["prices"]["present"])
        self.assertTrue(out["prices"]["stale"])

    def test_health_and_latest_report_fresh_prices(self):
        PriceComparator().save_current_prices({"Petrol": "34.63"}, source={"year": datetime.now(LUSAKA).year, "month": datetime.now(LUSAKA).month})
        health = api_server.health()
        self.assertFalse(health["prices"]["stale"])
        body = json.loads(api_server.latest_prices(None).body)
        for key in ("status", "data", "timestamp", "message"):  # what fuel-api already reads
            self.assertIn(key, body)
        self.assertFalse(body["freshness"]["stale"])
        self.assertEqual(body["data"], {"Petrol": 34.63})

    def test_health_flags_an_old_month(self):
        PriceComparator().save_current_prices({"Petrol": "34.63"}, source={"year": 2020, "month": 1})
        saved = Config.ERB_STALE_GRACE_DAYS
        Config.ERB_STALE_GRACE_DAYS = 0  # the real clock may be inside the grace days of a month: take that out of the test
        try:
            out = api_server.health()["prices"]
        finally:
            Config.ERB_STALE_GRACE_DAYS = saved
        self.assertTrue(out["stale"])
        self.assertIn("January 2020", out["stale_reason"])

    def test_a_corrupt_cache_does_not_break_health(self):
        with open(Config.PRICES_FILE, "w", encoding="utf-8") as f:
            f.write("{not json")
        out = api_server.health()
        self.assertEqual(out["status"], "ok")
        self.assertTrue(out["prices"]["stale"])


class TestSchedulerLogging(unittest.TestCase):
    def test_idle_ticks_are_logged_on_change_and_then_hourly(self):
        results = iter(
            [{"status": "ok", "action": "outside_window"}] * 5
            + [{"status": "ok", "action": "reconcile_verified"}]
            + [{"status": "ok", "action": "outside_window"}] * 2
        )
        scheduler = ERBScheduler(lambda: next(results))
        with self.assertLogs(scheduler.logger, level="INFO") as logs:
            for _ in range(8):
                scheduler._run_tick()
        lines = [r.getMessage() for r in logs.records]
        self.assertEqual(lines, ["Tick: outside_window", "Tick: reconcile_verified", "Tick: outside_window"])

    def test_errors_are_always_logged(self):
        scheduler = ERBScheduler(lambda: {"status": "error", "action": "scrape", "message": "boom"})
        with self.assertLogs(scheduler.logger, level="WARNING") as logs:
            scheduler._run_tick()
            scheduler._run_tick()
        self.assertEqual(len(logs.records), 2)


if __name__ == "__main__":
    unittest.main()
