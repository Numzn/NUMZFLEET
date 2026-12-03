#!/usr/bin/env python3
"""
Configuration module for ERB Fuel Price Monitoring System
Copyright (c) 2024 [Your Name] - Zambian Fuel Price Monitoring
"""

import os

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    # python-dotenv is optional at import time; os env vars still work.
    pass

class Config:
    """Configuration settings for the ERB monitoring system."""
    
    # ERB Website Configuration
    ERB_URL = "https://www.erb.org.zm"
    USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
    REQUEST_TIMEOUT = 30
    # SSL verification is controlled by environment variable and defaults to True.
    SSL_VERIFY = os.getenv('SSL_VERIFY', 'true').lower() in ('1', 'true', 'yes')
    # If certificate verification fails, optionally retry insecurely.
    SSL_ALLOW_INSECURE_FALLBACK = os.getenv('SSL_ALLOW_INSECURE_FALLBACK', 'true').lower() in ('1', 'true', 'yes')
    
    # Email Configuration
    EMAIL_ENABLED = os.getenv('EMAIL_ENABLED', 'true').lower() in ('1', 'true', 'yes')
    SMTP_SERVER = os.getenv("SMTP_SERVER", "smtp.gmail.com")
    SMTP_PORT = int(os.getenv("SMTP_PORT", "587"))
    EMAIL_FROM = os.getenv("EMAIL_FROM", "your-email@gmail.com")
    EMAIL_PASSWORD = os.getenv("EMAIL_PASSWORD", "your-app-password")
    EMAIL_TO = os.getenv("EMAIL_TO", "recipient@example.com")
    
    # File Paths
    DATA_DIR = "data"
    PRICES_FILE = os.path.join(DATA_DIR, "fuel_prices.json")
    PENDING_PRICES_FILE = os.path.join(DATA_DIR, "fuel_prices_pending.json")
    MONITOR_STATE_FILE = os.path.join(DATA_DIR, "monitor_state.json")
    LOG_FILE = os.path.join(DATA_DIR, "monitoring.log")

    # Lean monitor: Africa/Lusaka window, soft day-of-month guard, poll cadence
    MONITOR_TZ = os.getenv("MONITOR_TZ", "Africa/Lusaka")
    MONITOR_WINDOW_START = os.getenv("MONITOR_WINDOW_START", "15:00")
    MONITOR_WINDOW_END_HOUR = int(os.getenv("MONITOR_WINDOW_END_HOUR", "0"))  # midnight = 0
    MONITOR_POLL_MINUTES = int(os.getenv("MONITOR_POLL_MINUTES", "10"))
    MONITOR_MIN_DAY = int(os.getenv("MONITOR_MIN_DAY", "25"))
    # S3 / external storage configuration (optional)
    S3_ENABLED = os.getenv('S3_ENABLED', 'false').lower() in ('1', 'true', 'yes')
    S3_BUCKET = os.getenv('S3_BUCKET', '')
    S3_KEY = os.getenv('S3_KEY', 'fuel_prices.json')

    # When true (default), `--mode schedule` scrapes once at worker startup and refreshes
    # data/fuel_prices.json so erb-api serves current ERB prices after every container rebuild.
    ERB_STARTUP_REFRESH = os.getenv('ERB_STARTUP_REFRESH', 'true').lower() in ('1', 'true', 'yes')

    # --- Reliability (see README "Reliability") -------------------------------------------------
    # Transient network failures (connection errors, timeouts, HTTP 5xx/429) are retried this many times
    # in total with exponential spacing; other 4xx answers are never retried.
    ERB_HTTP_ATTEMPTS = max(1, int(os.getenv('ERB_HTTP_ATTEMPTS', '3')))
    ERB_HTTP_RETRY_SECONDS = float(os.getenv('ERB_HTTP_RETRY_SECONDS', '2'))
    # Once a day (first tick at/after this Lusaka hour, outside the evening detection window) the worker
    # re-reads ERB and publishes the prices of the CURRENT month if they differ from what is served.
    # This heals a missed window, a restart after midnight, or a mid-month publication.
    ERB_RECONCILE_HOUR = int(os.getenv('ERB_RECONCILE_HOUR', '6'))
    # A change bigger than this (percent, any fuel) against the published prices is held back as
    # suspicious instead of being published automatically. Set ERB_ACCEPT_LARGE_CHANGE=true to accept one.
    ERB_MAX_PRICE_JUMP_PCT = float(os.getenv('ERB_MAX_PRICE_JUMP_PCT', '30'))
    ERB_ACCEPT_LARGE_CHANGE = os.getenv('ERB_ACCEPT_LARGE_CHANGE', 'false').lower() in ('1', 'true', 'yes')
    # After a failed scrape the next attempt waits 2, 4, 8 ... minutes, never more than this.
    ERB_FAILURE_BACKOFF_MAX_MINUTES = int(os.getenv('ERB_FAILURE_BACKOFF_MAX_MINUTES', '120'))
    # At most one failure e-mail per this many hours (the scraper used to send one every minute).
    ERB_ERROR_NOTIFY_HOURS = float(os.getenv('ERB_ERROR_NOTIFY_HOURS', '6'))
    # Freshness reported by the API: stale if the served prices are for an earlier month and the new month
    # is more than this many days old, or if ERB has not been read successfully for this many hours.
    ERB_STALE_GRACE_DAYS = int(os.getenv('ERB_STALE_GRACE_DAYS', '3'))
    ERB_STALE_VERIFY_HOURS = int(os.getenv('ERB_STALE_VERIFY_HOURS', '72'))

    # Fuel Types to Monitor
    FUEL_TYPES = ["Petrol", "Diesel", "Kerosene", "Jet A-1"]
    
    @classmethod
    def create_data_directory(cls):
        """Create data directory if it doesn't exist."""
        if not os.path.exists(cls.DATA_DIR):
            os.makedirs(cls.DATA_DIR)
            print(f"Created data directory: {cls.DATA_DIR}")
    

