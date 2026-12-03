"""ERBFuelPriceMonitor.scrape_erb_prices: homepage -> monthly page -> build-up PDF -> prices.

The network is replaced by saved ERB pages (see tests/fixtures) and PDFs built on the fly
from the saved build-up text; nothing here touches the real site.
"""
import json
import os
import shutil
import tempfile
import unittest
from datetime import datetime
from unittest.mock import patch
from urllib.parse import urlparse

import requests

from config import Config
from erb_scraper_final import ERBFuelPriceMonitor
from pdf_helpers import make_pdf
from price_comparator import PriceComparator

FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")
HOME = "https://www.erb.org.zm"
NOV_PAGE = HOME + "/november-2026-petroleum-pump-prices-press-statement-and-price-build-ups/"
OCT_PAGE = HOME + "/october-2026-petroleum-pump-prices-press-statement-and-price-build-ups/"
DEC_PAGE = HOME + "/december-2026-petroleum-pump-prices-press-statement-and-price-build-ups/"
UPLOADS = HOME + "/wp-content/uploads/files/FuelPumpPrices/"
NOV_PDF = UPLOADS + "NOVEMBER-2026-PUMP-PRICE-BUILD-UP.pdf"
OCT_PDF = UPLOADS + "OCTOBER-2026-PUMP-PRICE-BUILD-UP.pdf"

NOVEMBER = {"Petrol": "33.06", "Diesel": "34.45", "Kerosene": "32.08"}
OCTOBER = {"Petrol": "31.46", "Diesel": "33.27", "Kerosene": "29.76"}


def fixture(name):
    with open(os.path.join(FIXTURES, name), encoding="utf-8") as f:
        return f.read()


def pdf_of(name):
    return make_pdf(fixture(name).splitlines())


class FakeResponse:
    def __init__(self, url, body, status=200):
        # like requests, the homepage's final URL has a path
        self.url = url if urlparse(url).path else url + "/"
        self.content = body if isinstance(body, bytes) else body.encode("utf-8")
        self.status_code = status

    @property
    def text(self):
        return self.content.decode("utf-8", "replace")

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.exceptions.HTTPError(f"{self.status_code} for url: {self.url}", response=self)


class FakeErb:
    """Stands in for requests.get: serves `routes` (url -> body or Exception), 404 otherwise."""

    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    def __call__(self, url, headers=None, timeout=None, verify=None):
        self.calls.append(url)
        route = self.routes.get(url)
        if isinstance(route, Exception):
            raise route
        if route is None:
            return FakeResponse(url, b"not found", status=404)
        if isinstance(route, tuple):  # (status, body)
            return FakeResponse(url, route[1], status=route[0])
        return FakeResponse(url, route)


def november_site(**overrides):
    routes = {
        HOME: fixture("erb_home_2026_11.html"),
        NOV_PAGE: fixture("erb_month_2026_11.html"),
        OCT_PAGE: fixture("erb_month_2026_10.html"),
        NOV_PDF: pdf_of("pump_build_up_2026_11.pypdf.txt"),
        OCT_PDF: pdf_of("pump_build_up_2026_10.pypdf.txt"),
    }
    routes.update(overrides)
    return routes


class FrozenDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return datetime(2026, 11, 10, 12, 0, tzinfo=tz)


class ScrapeErbPricesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        for name, value in (
            ("DATA_DIR", self.tmp),
            ("PRICES_FILE", os.path.join(self.tmp, "fuel_prices.json")),
            ("PENDING_PRICES_FILE", os.path.join(self.tmp, "fuel_prices_pending.json")),
            ("MONITOR_STATE_FILE", os.path.join(self.tmp, "monitor_state.json")),
            ("S3_ENABLED", False),
            ("MONITOR_TZ", "Africa/Lusaka"),
            ("SSL_VERIFY", True),
            ("SSL_ALLOW_INSECURE_FALLBACK", True),
        ):
            patcher = patch.object(Config, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.monitor = ERBFuelPriceMonitor()

    def scrape(self, routes, level="INFO"):
        """Run one scrape against `routes`; returns (result, fake_erb, log_records)."""
        erb = FakeErb(routes)
        with patch("erb_scraper_final.requests.get", side_effect=erb):
            with self.assertLogs(level=level) as logs:
                result = self.monitor.scrape_erb_prices()
        return result, erb, logs.records

    def assertOnlyOneErrorLogged(self, records):
        errors = [r for r in records if r.levelname == "ERROR"]
        self.assertEqual(len(errors), 1, [r.getMessage() for r in errors])
        return errors[0].getMessage()

    # ---------------------------------------------------------------- success

    def test_reads_november_prices_in_the_shape_the_monitor_consumes(self):
        result, erb, _ = self.scrape(november_site())
        self.assertEqual(result["status"], "success")
        self.assertEqual(result["data"], NOVEMBER)
        self.assertTrue(result["message"].startswith("Successfully extracted 3 fuel prices"))
        self.assertTrue(result["timestamp"])
        self.assertEqual(result["source"]["period"], "November 2026")
        self.assertEqual(result["source"]["pdf_url"], NOV_PDF)
        # newest page only: the October page and PDF were never needed
        self.assertEqual(erb.calls, [HOME, NOV_PAGE, NOV_PDF])

    def test_result_feeds_the_published_cache_the_api_serves(self):
        with patch("erb_scraper_final.requests.get", side_effect=FakeErb(november_site())):
            self.monitor.price_comparator = PriceComparator()
            outcome = self.monitor.refresh_published_cache_from_erb()
        self.assertEqual(outcome["status"], "success")
        with open(Config.PRICES_FILE, encoding="utf-8") as f:
            published = json.load(f)
        self.assertEqual(published["data"], {"Petrol": 33.06, "Diesel": 34.45, "Kerosene": 32.08})

    def test_newest_month_wins_even_when_the_homepage_lists_it_last(self):
        home = f'<a href="{OCT_PAGE}">Oct</a><a href="{NOV_PAGE}">Nov</a>'
        result, _, _ = self.scrape(november_site(**{HOME: home}))
        self.assertEqual(result["data"], NOVEMBER)

    def test_the_success_path_logs_nothing_the_deploy_log_gate_would_match(self):
        # the production deploy fails when the word "error" shows in the app logs, so the
        # normal paths must never say it: plain success, a missing page, and a probed page
        scenarios = {
            "plain": november_site(),
            "page without pdf yet": november_site(**{NOV_PAGE: "<a href='/x.pdf'>Download Press Statement</a>"}),
            "homepage lists no month": november_site(**{HOME: "<html></html>"}),
        }
        with patch("erb_scraper_final.datetime", FrozenDatetime):
            for name, routes in scenarios.items():
                with self.subTest(name):
                    result, _, records = self.scrape(routes)
                    self.assertEqual(result["status"], "success")
                    for record in records:
                        self.assertNotIn("error", record.getMessage().lower())
                        self.assertLess(record.levelno, 40)

    # ---------------------------------------------------------------- fallbacks

    def test_a_month_page_without_the_pump_build_up_falls_back_to_the_previous_month(self):
        press_only = '<a href="/wp-content/uploads/PressStatements/CurrentFuelPumpPricesNovember2026.pdf">Download Press Statement</a>'
        result, erb, records = self.scrape(november_site(**{NOV_PAGE: press_only}))
        self.assertEqual(result["data"], OCTOBER)
        self.assertEqual(result["source"]["period"], "October 2026")
        self.assertEqual(erb.calls, [HOME, NOV_PAGE, OCT_PAGE, OCT_PDF])
        self.assertTrue(any("no pump price build-up PDF" in r.getMessage() for r in records if r.levelname == "WARNING"))

    def test_homepage_without_month_links_tries_the_expected_page_urls(self):
        # the news widget only shows the latest four posts, so the month page can drop off it
        routes = november_site(**{HOME: fixture("erb_home_2026_11.html").replace("-petroleum-pump-prices-", "-other-")})
        with patch("erb_scraper_final.datetime", FrozenDatetime):
            result, erb, records = self.scrape(routes)
        self.assertEqual(result["data"], NOVEMBER)
        # next month (not published yet: 404) is tried first, then this month
        self.assertEqual(erb.calls, [HOME, DEC_PAGE, NOV_PAGE, NOV_PDF])
        self.assertTrue(any("HTTP 404" in r.getMessage() for r in records))

    def test_a_listed_page_that_fails_to_load_is_an_error_and_not_a_quiet_fallback(self):
        result, erb, records = self.scrape(november_site(**{NOV_PAGE: (500, "boom")}))
        self.assertEqual(result["status"], "error")
        self.assertEqual(result["data"], {})
        self.assertNotIn(OCT_PDF, erb.calls)
        self.assertIn("Network error", self.assertOnlyOneErrorLogged(records))

    # ---------------------------------------------------------------- failures

    def test_no_build_up_anywhere_is_one_clear_error(self):
        routes = {HOME: "<html><body>no prices here</body></html>"}
        with patch("erb_scraper_final.datetime", FrozenDatetime):
            result, _, records = self.scrape(routes)
        self.assertEqual(result["status"], "error")
        message = self.assertOnlyOneErrorLogged(records)
        self.assertIn("no pump price build-up PDF found", message)
        self.assertIn("December 2026, November 2026, October 2026", message)
        self.assertEqual(result["message"], message)

    def test_a_pdf_in_an_unexpected_format_is_one_clear_error_and_saves_its_text(self):
        routes = november_site(**{NOV_PDF: make_pdf(["PUMP PRICES", "Petrol 33.06 Diesel 34.45"])})
        result, _, records = self.scrape(routes)
        self.assertEqual(result["status"], "error")
        self.assertIn("Uniform Pump Price", self.assertOnlyOneErrorLogged(records))
        with open(os.path.join(self.tmp, "erb_page_dump.txt"), encoding="utf-8") as f:
            self.assertIn("Petrol 33.06 Diesel 34.45", f.read())

    def test_a_scanned_pdf_is_reported_as_having_no_text_layer(self):
        result, _, records = self.scrape(november_site(**{NOV_PDF: make_pdf([])}))
        self.assertEqual(result["status"], "error")
        self.assertIn("no text layer", self.assertOnlyOneErrorLogged(records))

    def test_last_months_pdf_on_the_new_page_is_refused(self):
        routes = november_site(**{NOV_PDF: pdf_of("pump_build_up_2026_10.pypdf.txt")})
        result, _, records = self.scrape(routes)
        self.assertEqual(result["status"], "error")
        self.assertIn("October 2026 but the monthly page is for November 2026", self.assertOnlyOneErrorLogged(records))

    def test_a_network_failure_is_returned_not_raised(self):
        result, _, records = self.scrape({HOME: requests.exceptions.ConnectionError("no route")})
        self.assertEqual(result["status"], "error")
        self.assertIn("Network/HTTP error occurred", result["message"])
        self.assertOnlyOneErrorLogged(records)

    def test_an_unexpected_exception_is_returned_not_raised(self):
        with patch("erb_scraper_final.find_monthly_pages", side_effect=RuntimeError("boom")):
            result, _, records = self.scrape(november_site())
        self.assertEqual(result["status"], "error")
        self.assertIn("unexpected error", result["message"])
        self.assertOnlyOneErrorLogged(records)

    def test_an_unwritable_debug_dump_does_not_stop_the_error_being_reported(self):
        routes = november_site(**{NOV_PDF: make_pdf(["nothing useful"])})
        with patch("erb_scraper_final.open", side_effect=OSError("read-only file system"), create=True):
            result, _, records = self.scrape(routes)
        self.assertEqual(result["status"], "error")
        self.assertNotIn("text saved", self.assertOnlyOneErrorLogged(records))

    # ---------------------------------------------------------------- TLS policy (unchanged behaviour)

    def test_insecure_retry_still_happens_when_certificate_verification_fails(self):
        erb = FakeErb(november_site())
        seen = []

        def get(url, headers=None, timeout=None, verify=None):
            seen.append(verify)
            if verify:
                raise requests.exceptions.SSLError("certificate verify failed")
            return erb(url)

        with patch("erb_scraper_final.requests.get", side_effect=get):
            result = self.monitor.scrape_erb_prices()
        self.assertEqual(result["status"], "success")
        self.assertEqual(seen[:2], [True, False])

    def test_no_insecure_retry_when_the_fallback_is_switched_off(self):
        def get(url, headers=None, timeout=None, verify=None):
            raise requests.exceptions.SSLError("certificate verify failed")

        with patch.object(Config, "SSL_ALLOW_INSECURE_FALLBACK", False):
            with patch("erb_scraper_final.requests.get", side_effect=get) as mocked:
                result = self.monitor.scrape_erb_prices()
        self.assertEqual(result["status"], "error")
        self.assertEqual(mocked.call_count, 1)


if __name__ == "__main__":
    unittest.main()
