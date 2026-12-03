#!/usr/bin/env python3
"""
ERB Fuel Price Scraper - Zambian Fuel Price Monitoring System
Copyright (c) 2024 [Your Name] - Zambian Fuel Price Monitoring
All rights reserved.

This software is designed to monitor fuel prices from the Energy Regulation Board (ERB) of Zambia.
It fetches current prices and sends email notifications.

Author: [Your Name]
Country: Zambia
Purpose: Automated fuel price monitoring and notification system
"""

import requests
import os
from datetime import datetime
import urllib3
import logging
from logging.handlers import RotatingFileHandler
import sys
import time
from zoneinfo import ZoneInfo
from config import Config
from price_comparator import PriceComparator
from email_notifier import EmailNotifier
from scheduler import ERBScheduler
from monitor_cycle import run_monitor_tick, run_reconcile
from reliability import is_transient_status, retry_delay_seconds
from erb_build_up import (
    ERBParseError,
    MAX_PDF_BYTES,
    candidate_monthly_pages,
    extract_pdf_text,
    find_monthly_pages,
    find_pump_build_up_pdf,
    parse_monthly_page_url,
    parse_pump_build_up,
)

# Disable SSL warnings
urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

# Setup logging
Config.create_data_directory()
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    handlers=[
        # Rotated: the plain FileHandler grew to 1.4 MB in 8 days of identical failures.
        RotatingFileHandler(Config.LOG_FILE, maxBytes=2 * 1024 * 1024, backupCount=3, encoding='utf-8'),
        logging.StreamHandler(sys.stdout)
    ]
)

class ERBFuelPriceMonitor:
    """Main class for ERB Fuel Price Monitoring System."""
    
    def __init__(self):
        self.config = Config()
        self.price_comparator = PriceComparator()
        self.email_notifier = EmailNotifier()
        self.logger = logging.getLogger(__name__)
        self.config.create_data_directory()
    
    def _http_get(self, url):
        """GET `url`, retrying transient failures (connection errors, timeouts, HTTP 429/5xx) with growing pauses.

        A 4xx answer (a missing page, a block) and a TLS failure are NOT retried: asking again will not change them.
        Raises the last requests exception once the attempts are used up.
        """
        attempts = self.config.ERB_HTTP_ATTEMPTS
        for attempt in range(1, attempts + 1):
            try:
                return self._http_get_once(url)
            except requests.exceptions.SSLError:
                raise
            except requests.exceptions.HTTPError as e:
                status = e.response.status_code if e.response is not None else None
                if attempt >= attempts or not is_transient_status(status):
                    raise
                problem = f"HTTP {status}"
            except (requests.exceptions.ConnectionError, requests.exceptions.Timeout) as e:
                if attempt >= attempts:
                    raise
                problem = type(e).__name__
            pause = retry_delay_seconds(attempt, self.config.ERB_HTTP_RETRY_SECONDS)
            self.logger.warning(f"ERB request failed ({problem}) for {url}; attempt {attempt}/{attempts}, retrying in {pause:g}s")
            time.sleep(pause)

    def _http_get_once(self, url):
        """One GET of `url` with the configured TLS policy. Raises requests exceptions on failure."""
        headers = {'User-Agent': self.config.USER_AGENT}
        try:
            response = requests.get(
                url,
                headers=headers,
                timeout=self.config.REQUEST_TIMEOUT,
                verify=self.config.SSL_VERIFY,
            )
        except requests.exceptions.SSLError as ssl_error:
            if self.config.SSL_VERIFY and self.config.SSL_ALLOW_INSECURE_FALLBACK:
                self.logger.warning(
                    "SSL verification failed for ERB site; retrying without certificate verification"
                )
                response = requests.get(
                    url,
                    headers=headers,
                    timeout=self.config.REQUEST_TIMEOUT,
                    verify=False,
                )
            else:
                raise ssl_error
        response.raise_for_status()
        return response

    def _find_build_up_pdf(self, homepage):
        """
        Returns (MonthlyPage, pdf_url) for the newest ERB monthly pump-price page that links
        a "Pump Price Build-up" PDF.

        Monthly pages come from the homepage news widget (newest month first). That widget
        only shows the latest few posts, so if it lists none, the expected page URLs for next,
        this and last month are tried instead. A page with no build-up PDF link (say, one posted
        before its files are attached) is skipped in favour of the previous month, but a
        listed page that fails to load is an error rather than a silent fall back to old prices.
        """
        pages = find_monthly_pages(homepage.text, homepage.url)
        probing = not pages
        if probing:
            self.logger.warning("ERB homepage lists no monthly pump-price page; trying the expected page URLs")
            now = datetime.now(ZoneInfo(self.config.MONITOR_TZ))
            pages = candidate_monthly_pages(homepage.url, now.year, now.month)

        for page in pages:
            self.logger.info(f"Fetching monthly page: {page.url}")
            try:
                response = self._http_get(page.url)
            except requests.exceptions.HTTPError as e:
                status = e.response.status_code if e.response is not None else None
                if not probing or status not in (404, 410):
                    raise
                self.logger.info(f"No {page.label} page at {page.url} (HTTP {status})")
                continue
            # A redirect can land on a different month's page: go by where we ended up.
            page = parse_monthly_page_url(response.url) or page
            pdf_url = find_pump_build_up_pdf(response.text, response.url)
            if pdf_url:
                return page, pdf_url
            self.logger.warning(f"{page.label} page has no pump price build-up PDF (yet): {page.url}")

        raise ERBParseError(
            "no pump price build-up PDF found on the ERB monthly pump-price pages ("
            + ", ".join(p.label for p in pages) + ")"
        )

    def _save_debug_dump(self, text):
        """Best-effort copy of the text that could not be parsed, for diagnosing a format change."""
        try:
            with open(os.path.join(self.config.DATA_DIR, 'erb_page_dump.txt'), 'w', encoding='utf-8') as f:
                f.write(text)
            return True
        except OSError:
            return False

    def scrape_erb_prices(self):
        """
        Reads the current fuel prices from the Energy Regulation Board (ERB) of Zambia.

        The ERB homepage no longer shows prices, so this follows homepage -> latest monthly
        pump-price page -> its "Pump Price Build-up" PDF and reads the PDF's text layer (the
        table is in ZMW per cubic metre; the result is ZMW per litre, as on the ERB poster).
        Jet A-1 is not in that table, so it is only returned if a build-up ever lists it.

        Never raises. Returns a dictionary with the status and the extracted data or error
        message; a failure is logged once, clearly, and returned with status "error".
        """
        url = self.config.ERB_URL

        result = {
            "status": "success",
            "data": {},
            "timestamp": datetime.now().isoformat(),
            "message": ""
        }

        try:
            # 1. Homepage -> newest monthly page -> build-up PDF link
            self.logger.info(f"Fetching page: {url}")
            homepage = self._http_get(url)
            page, pdf_url = self._find_build_up_pdf(homepage)

            # 2. Download the PDF and read its text layer
            self.logger.info(f"Fetching pump price build-up PDF: {pdf_url}")
            pdf_response = self._http_get(pdf_url)
            if len(pdf_response.content) > MAX_PDF_BYTES:
                raise ERBParseError(f"the build-up PDF is unexpectedly large ({len(pdf_response.content)} bytes): {pdf_url}")
            text = extract_pdf_text(pdf_response.content)

            # 3. "Uniform Pump Price" row -> ZMW per litre
            build_up = parse_pump_build_up(text, expected_period=(page.year, page.month))
            fuel_prices = build_up.prices

            result["data"] = fuel_prices
            result["source"] = {
                "period": page.label,
                "year": page.year,
                "month": page.month,
                "page_url": page.url,
                "pdf_url": pdf_url,
            }
            result["message"] = f"Successfully extracted {len(fuel_prices)} fuel prices from the {page.label} pump price build-up"
            self.logger.info(result["message"] + ": " + ", ".join(f"{fuel}={price}" for fuel, price in fuel_prices.items()))
            not_published = [fuel for fuel in self.config.FUEL_TYPES if fuel not in fuel_prices]
            if not_published:
                self.logger.info(f"Not in the pump price build-up, so not reported: {', '.join(not_published)}")

        except ERBParseError as e:
            result["status"] = "error"
            result["message"] = f"Could not read the ERB pump price build-up: {e}"
            saved = e.dump is not None and self._save_debug_dump(e.dump)
            self.logger.error(result["message"] + (" (text saved to erb_page_dump.txt in the data directory)" if saved else ""))
        except requests.exceptions.RequestException as e:
            result["status"] = "error"
            result["message"] = f"Network/HTTP error occurred: {str(e)}"
            self.logger.error(f"Network error: {e}")
        except Exception as e:
            result["status"] = "error"
            result["message"] = f"An unexpected error occurred: {str(e)}"
            self.logger.error(f"Unexpected error: {e}")

        return result

    def tick(self):
        """Single lean-monitor step (Lusaka window, detect vs publish)."""
        return run_monitor_tick(self)

    def refresh_published_cache_from_erb(self) -> dict:
        """
        Scrape ERB once and write published fuel_prices.json (erb-api reads this file).
        Bypasses the Lusaka monitoring window. Does not send email — for deploy/restart refresh.
        """
        self.logger.info("Refreshing published price cache from ERB (startup refresh)...")
        # Same decision logic as the daily reconcile (monitor_cycle.run_reconcile): current month is published,
        # a not-yet-effective future month is held pending until midnight, a suspicious jump is refused.
        outcome = run_reconcile(self, startup=True)
        if outcome.get("status") != "ok":
            self.logger.warning("Startup cache refresh did not complete: %s", outcome.get("message", outcome))
            return {"status": "error", "message": outcome.get("message", "reconcile failed")}
        self.logger.info("Startup cache refresh: %s", outcome.get("action"))
        return {"status": "success", "message": outcome.get("action"), "data": outcome.get("data")}

    def monitor_prices(self):
        """Fetch current ERB prices, save to published file, and email (legacy one-shot)."""
        try:
            self.logger.info("Fetching ERB fuel prices...")

            result = self.scrape_erb_prices()

            if result['status'] != 'success':
                self.logger.error(f"Scrape failed: {result['message']}")
                if self.config.EMAIL_ENABLED:
                    self.email_notifier.send_error_notification(result['message'])
                return result

            current_prices = result['data']
            self.price_comparator.save_current_prices(current_prices)

            if self.config.EMAIL_ENABLED:
                self.logger.info("Sending price email...")
                self.email_notifier.send_current_prices(current_prices)

            self.logger.info(self.price_comparator.get_price_summary(current_prices))
            return result

        except Exception as e:
            self.logger.error(f"Error: {e}")
            if self.config.EMAIL_ENABLED:
                self.email_notifier.send_error_notification(str(e))
            return {"status": "error", "message": str(e)}
    
    def start_scheduled_monitoring(self):
        """Start the scheduled monitoring system."""
        try:
            if self.config.ERB_STARTUP_REFRESH:
                self.refresh_published_cache_from_erb()
            else:
                self.logger.info("ERB_STARTUP_REFRESH disabled; skipping startup cache scrape")

            scheduler = ERBScheduler(self.tick)
            scheduler.start_scheduler()

            self.logger.info("Scheduled monitoring started")
            self.logger.info(f"Next run: {scheduler.get_next_run()}")

            self.logger.info("Running recovery tick on startup...")
            self.tick()

            return scheduler
            
        except Exception as e:
            self.logger.error(f"Error starting scheduled monitoring: {e}")
            return None

if __name__ == "__main__":
    import argparse
    
    parser = argparse.ArgumentParser(description='ERB Fuel Price Monitoring System - Zambia')
    parser.add_argument(
        '--mode',
        choices=['once', 'schedule', 'check', 'reconcile'],
        default='once',
        help=(
            'once = one lean-monitor tick; schedule = 1-min tick loop (Lusaka window in code); '
            'check = read ERB once and print what it says, writing nothing (exit 1 on failure: for cron/monitoring); '
            'reconcile = read ERB once and publish/refresh the served prices now, with the usual safety checks'
        ),
    )

    args = parser.parse_args()

    # Initialize the monitoring system
    monitor = ERBFuelPriceMonitor()

    print("ERB Fuel Price Monitoring System - Zambia")
    print("=" * 50)

    if args.mode == 'check':
        import json
        check = monitor.scrape_erb_prices()
        print(json.dumps({k: check.get(k) for k in ('status', 'data', 'source', 'message')}, indent=2))
        sys.exit(0 if check.get('status') == 'success' else 1)

    if args.mode == 'reconcile':
        outcome = run_reconcile(monitor, startup=False)
        print(f"Reconcile: {outcome}")
        sys.exit(0 if outcome.get('status') == 'ok' else 1)

    if args.mode == 'once':
        print("Running single lean-monitor tick...")
        # One-off runs should be able to scrape immediately (bypass Lusaka window guard).
        os.environ["MONITOR_FORCE"] = "true"
        result = monitor.tick()
        print(f"Tick result: {result}")
        # One-off runs should publish immediately if a pending file exists (don't wait for midnight).
        try:
            from monitor_cycle import promote_pending_to_published
            promoted = promote_pending_to_published(monitor.price_comparator)
            if promoted:
                print("✅ Published prices immediately (promoted pending → published).")
        except Exception as e:
            print(f"⚠️ Could not promote pending prices: {e}")
        if result.get('status') == 'error':
            print(f"\n❌ Error: {result.get('message', result)}")
    
    elif args.mode == 'schedule':
        print("Starting scheduled monitoring...")
        print("1-minute scheduler tick; ERB scrapes only inside Lusaka window (see README / Config)")
        print("Press Ctrl+C to stop...")
        
        scheduler = monitor.start_scheduled_monitoring()
        if scheduler:
            try:
                last_heartbeat = 0.0
                while True:
                    time.sleep(60)  # Keep running
                    now_ts = time.time()
                    if now_ts - last_heartbeat >= 300:
                        print(f"Still running. Next run: {scheduler.get_next_run()}")
                        last_heartbeat = now_ts
            except KeyboardInterrupt:
                print("\nStopping scheduled monitoring...")
                scheduler.stop_scheduler()
                print("Monitoring stopped.")
        else:
            print("Failed to start scheduled monitoring.")
    
