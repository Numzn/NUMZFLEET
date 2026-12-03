#!/usr/bin/env python3
"""
Lean monitor cycle: Lusaka window, persisted flags, detect vs publish.
"""
from __future__ import annotations

import json
import logging
import os
import tempfile
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from typing import Any, Dict, Optional, Tuple

from zoneinfo import ZoneInfo

from config import Config
from reliability import backoff_minutes, month_relation, period_of, price_jumps

logger = logging.getLogger(__name__)


def _parse_hhmm(value: str) -> Tuple[int, int]:
    parts = value.strip().split(":")
    if len(parts) != 2:
        raise ValueError(f"Invalid time (expected HH:MM): {value!r}")
    return int(parts[0]), int(parts[1])


def _normalize_prices(prices: Dict[str, Any]) -> Dict[str, float]:
    out: Dict[str, float] = {}
    cfg = Config()
    for fuel in cfg.FUEL_TYPES:
        raw = prices.get(fuel)
        if raw is None:
            continue
        try:
            out[fuel] = float(str(raw).replace(",", "").strip())
        except (TypeError, ValueError):
            continue
    return out


def prices_differ(a: Optional[Dict[str, Any]], b: Optional[Dict[str, Any]]) -> bool:
    """True if normalized fuel maps differ meaningfully."""
    if not a and not b:
        return False
    if not a or not b:
        return True
    na = _normalize_prices(a)
    nb = _normalize_prices(b)
    cfg = Config()
    for fuel in cfg.FUEL_TYPES:
        va = na.get(fuel)
        vb = nb.get(fuel)
        if va is None and vb is None:
            continue
        if va is None or vb is None:
            return True
        if abs(va - vb) > 0.0001:
            return True
    return False


@dataclass
class MonitorState:
    window_date: Optional[str] = None
    monitor_active: bool = False
    price_detected: bool = False
    intraday_baseline: Optional[Dict[str, float]] = None
    last_poll_iso: Optional[str] = None
    last_midnight_key: Optional[str] = None
    last_error: Optional[str] = None
    # Reliability bookkeeping (all optional in older state files)
    consecutive_failures: int = 0
    retry_not_before_iso: Optional[str] = None   # back-off: no scrape before this instant
    last_error_notified_iso: Optional[str] = None  # rate limit for the failure e-mail
    last_success_iso: Optional[str] = None
    last_reconcile_date: Optional[str] = None    # Lusaka date of the last successful daily reconcile

    def to_json(self) -> Dict[str, Any]:
        d = asdict(self)
        return d

    @classmethod
    def from_json(cls, data: Dict[str, Any]) -> MonitorState:
        return cls(
            window_date=data.get("window_date"),
            monitor_active=bool(data.get("monitor_active", False)),
            price_detected=bool(data.get("price_detected", False)),
            intraday_baseline=data.get("intraday_baseline"),
            last_poll_iso=data.get("last_poll_iso"),
            last_midnight_key=data.get("last_midnight_key"),
            last_error=data.get("last_error"),
            consecutive_failures=int(data.get("consecutive_failures") or 0),
            retry_not_before_iso=data.get("retry_not_before_iso"),
            last_error_notified_iso=data.get("last_error_notified_iso"),
            last_success_iso=data.get("last_success_iso"),
            last_reconcile_date=data.get("last_reconcile_date"),
        )


def _atomic_write_json(path: str, payload: Dict[str, Any]) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    fd, tmp = tempfile.mkstemp(
        dir=os.path.dirname(path) or ".", prefix=".tmp_", suffix=".json"
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2, ensure_ascii=False)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def load_monitor_state(cfg: Optional[Config] = None) -> MonitorState:
    cfg = cfg or Config()
    path = cfg.MONITOR_STATE_FILE
    if not os.path.exists(path):
        return MonitorState()
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return MonitorState()
        return MonitorState.from_json(data)
    except (json.JSONDecodeError, OSError) as e:
        logger.warning("Could not load monitor state: %s", e)
        return MonitorState()


def save_monitor_state(state: MonitorState, cfg: Optional[Config] = None) -> None:
    cfg = cfg or Config()
    _atomic_write_json(cfg.MONITOR_STATE_FILE, state.to_json())


def load_published_prices_dict(cfg: Optional[Config] = None) -> Optional[Dict[str, Any]]:
    cfg = cfg or Config()
    path = cfg.PRICES_FILE
    if not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            doc = json.load(f)
        if isinstance(doc, dict) and isinstance(doc.get("data"), dict):
            return doc["data"]
    except (json.JSONDecodeError, OSError) as e:
        logger.warning("Could not load published prices: %s", e)
    return None


def load_published_payload(cfg: Optional[Config] = None) -> Optional[Dict[str, Any]]:
    """The whole served prices document (data + timestamp + source ...), or None."""
    cfg = cfg or Config()
    path = cfg.PRICES_FILE
    if not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            doc = json.load(f)
        if isinstance(doc, dict) and isinstance(doc.get("data"), dict):
            return doc
    except (json.JSONDecodeError, OSError) as e:
        logger.warning("Could not load published prices document: %s", e)
    return None


def _parse_aware(value: Optional[str], tz: ZoneInfo) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=tz)


def save_pending_prices(
    prices: Dict[str, Any],
    cfg: Optional[Config] = None,
    extra: Optional[Dict[str, Any]] = None,
) -> None:
    cfg = cfg or Config()
    normalized = _normalize_prices(prices)
    payload: Dict[str, Any] = {
        "status": "success",
        "data": normalized,
        "timestamp": datetime.now().isoformat(),
        "message": "Pending detection (not yet published to API)",
    }
    if extra:
        payload["_meta"] = extra
    _atomic_write_json(cfg.PENDING_PRICES_FILE, payload)


def promote_pending_to_published(
    price_comparator: Any,
    cfg: Optional[Config] = None,
) -> bool:
    """
    Copy pending file payload into published prices via PriceComparator.save_current_prices.
    Returns True if a promotion occurred.
    """
    cfg = cfg or Config()
    pending_path = cfg.PENDING_PRICES_FILE
    if not os.path.exists(pending_path):
        return False
    try:
        with open(pending_path, "r", encoding="utf-8") as f:
            doc = json.load(f)
    except (json.JSONDecodeError, OSError) as e:
        logger.error("Cannot read pending prices: %s", e)
        return False
    if not isinstance(doc, dict) or not isinstance(doc.get("data"), dict):
        return False
    data = doc["data"]
    # save_current_prices expects stringy or numeric values
    as_strings = {k: str(v) for k, v in data.items()}
    source = (doc.get("_meta") or {}).get("source") if isinstance(doc.get("_meta"), dict) else None
    ok = price_comparator.save_current_prices(as_strings, source=source) if source else price_comparator.save_current_prices(as_strings)
    if ok:
        try:
            os.remove(pending_path)
        except OSError:
            logger.warning("Could not remove pending file after promotion")
    return ok


class MonitorCycle:
    """One decision step for the lean monitor (call from scheduler or --mode once)."""

    def __init__(self, monitor: Any):
        self.monitor = monitor
        self.cfg = Config()
        self.logger = logging.getLogger(__name__)

    def _now_lusaka(self) -> datetime:
        return datetime.now(tz=ZoneInfo(self.cfg.MONITOR_TZ))

    def _window_start_today(self, d: date) -> datetime:
        h, m = _parse_hhmm(self.cfg.MONITOR_WINDOW_START)
        tz = ZoneInfo(self.cfg.MONITOR_TZ)
        return datetime(d.year, d.month, d.day, h, m, 0, tzinfo=tz)

    def _in_monitoring_evening(self, now: datetime) -> bool:
        """15:00–23:59:59 Lusaka (hour 0 handled separately for midnight)."""
        start = self._window_start_today(now.date())
        return now >= start

    def tick(self) -> Dict[str, Any]:
        """
        Returns a small result dict for logging (status, action).
        """
        force = str(os.getenv("MONITOR_FORCE", "")).strip().lower() in ("1", "true", "yes", "on")
        now = self._now_lusaka()
        today_str = now.date().isoformat()
        state = load_monitor_state(self.cfg)

        # --- Midnight (full hour 0 Lusaka): finalize once per calendar date ---
        if now.hour == self.cfg.MONITOR_WINDOW_END_HOUR:
            if state.last_midnight_key != today_str:
                self._midnight_finalize(state, now)
                state.last_midnight_key = today_str
                state.window_date = None
                state.monitor_active = False
                state.intraday_baseline = None
                state.last_poll_iso = None
                state.price_detected = False
                save_monitor_state(state, self.cfg)
                return {"status": "ok", "action": "midnight_finalize"}

            save_monitor_state(state, self.cfg)
            return {"status": "ok", "action": "midnight_idle"}

        # --- Back-off after a failed scrape: retry after 2, 4, 8 ... minutes, not every minute ---
        if not force and self._in_backoff(state, now):
            return {"status": "ok", "action": "backoff"}

        # --- Morning / before the evening window: the daily reconcile runs here, otherwise idle ---
        if not force and not self._in_monitoring_evening(now):
            return self._idle_or_reconcile(state, now, today_str, "outside_window")

        # --- Soft day-of-month guard (same: reconcile once a day, otherwise idle) ---
        if not force and now.day < self.cfg.MONITOR_MIN_DAY:
            return self._idle_or_reconcile(state, now, today_str, "guard_skip")

        # --- Already detected this window; wait for midnight ---
        if state.price_detected and not state.monitor_active:
            save_monitor_state(state, self.cfg)
            return {"status": "ok", "action": "await_midnight"}

        published = load_published_prices_dict(self.cfg)

        # --- Open window: first scrape for this Lusaka calendar date ---
        if state.window_date != today_str:
            return self._window_open(state, now, today_str, published)

        # --- Active polling ---
        if state.monitor_active:
            return self._monitor_poll(state, now, published)

        save_monitor_state(state, self.cfg)
        return {"status": "ok", "action": "noop"}

    # ------------------------------------------------------------------ reliability

    def _tz(self) -> ZoneInfo:
        return ZoneInfo(self.cfg.MONITOR_TZ)

    def _in_backoff(self, state: MonitorState, now: datetime) -> bool:
        until = _parse_aware(state.retry_not_before_iso, self._tz())
        return until is not None and now < until

    def _register_failure(self, state: MonitorState, now: datetime, message: str) -> None:
        """Count a failed scrape, set the back-off and send at most one error e-mail per ERB_ERROR_NOTIFY_HOURS."""
        state.consecutive_failures += 1
        state.last_error = message
        wait = backoff_minutes(state.consecutive_failures, self.cfg.ERB_FAILURE_BACKOFF_MAX_MINUTES)
        state.retry_not_before_iso = (now + timedelta(minutes=wait)).isoformat()
        self.logger.warning(
            "ERB scrape failed (%d in a row); next attempt in %d min: %s", state.consecutive_failures, wait, message
        )
        last = _parse_aware(state.last_error_notified_iso, self._tz())
        if self.cfg.EMAIL_ENABLED and (
            last is None or now - last >= timedelta(hours=self.cfg.ERB_ERROR_NOTIFY_HOURS)
        ):
            try:
                self.monitor.email_notifier.send_error_notification(message)
            except Exception:  # an e-mail problem must never break the monitor loop
                self.logger.exception("Could not send the ERB error e-mail")
            state.last_error_notified_iso = now.isoformat()

    def _register_success(self, state: MonitorState, now: datetime) -> None:
        state.consecutive_failures = 0
        state.retry_not_before_iso = None
        state.last_error = None
        state.last_success_iso = now.isoformat()

    def _held_back(self, new_prices: Dict[str, Any], published: Optional[Dict[str, Any]]) -> str:
        """Non-empty message if the new prices jump suspiciously far from the published ones."""
        if self.cfg.ERB_ACCEPT_LARGE_CHANGE or not published:
            return ""
        jumps = price_jumps(new_prices, published, self.cfg.ERB_MAX_PRICE_JUMP_PCT, self.cfg.FUEL_TYPES)
        if not jumps:
            return ""
        return "suspicious price change held back (set ERB_ACCEPT_LARGE_CHANGE=true to accept it): " + "; ".join(jumps)

    def _idle_or_reconcile(self, state: MonitorState, now: datetime, today_str: str, idle_action: str) -> Dict[str, Any]:
        due = (
            now.hour >= self.cfg.ERB_RECONCILE_HOUR
            and state.last_reconcile_date != today_str
            and getattr(self.monitor, "price_comparator", None) is not None
        )
        if due:
            return self._reconcile(state, now, today_str, startup=False)
        save_monitor_state(state, self.cfg)
        return {"status": "ok", "action": idle_action}

    def reconcile(self, startup: bool = False) -> Dict[str, Any]:
        """Read ERB now and bring the served prices in line with it (daily check, worker start, `--mode reconcile`)."""
        now = self._now_lusaka()
        state = load_monitor_state(self.cfg)
        return self._reconcile(state, now, now.date().isoformat(), startup=startup)

    def _reconcile(self, state: MonitorState, now: datetime, today_str: str, startup: bool) -> Dict[str, Any]:
        """
        Decision table (the evening detection window still owns the end-of-month hand-over):
          nothing served yet         -> publish whatever ERB shows (an API with prices beats a 404)
          ERB older than what we serve -> keep what we serve
          ERB shows a FUTURE month   -> keep what we serve; the evening window publishes it at midnight
          same prices and period     -> only record that ERB was checked (verified_at)
          otherwise                  -> publish, unless a price jumped suspiciously (then hold and report)
        """
        result = self.monitor.scrape_erb_prices()
        cur = result.get("data") if result.get("status") == "success" else None
        if not cur:
            msg = result.get("message") or "ERB scrape returned no price data"
            self._register_failure(state, now, msg)
            save_monitor_state(state, self.cfg)
            return {"status": "error", "action": "reconcile_scrape", "message": msg}

        source = result.get("source") or {}
        period = period_of(source)
        doc = load_published_payload(self.cfg)
        published = doc["data"] if doc else None
        served_period = period_of(doc.get("source")) if doc else None
        relation = month_relation(period, now)
        comparator = self.monitor.price_comparator

        def finish(action: str, **extra: Any) -> Dict[str, Any]:
            self._register_success(state, now)
            state.last_reconcile_date = today_str
            save_monitor_state(state, self.cfg)
            self.logger.info("ERB reconcile: %s", action)
            out: Dict[str, Any] = {"status": "ok", "action": action, "data": cur}
            out.update(extra)
            return out

        def publish(action: str) -> Dict[str, Any]:
            as_strings = {k: str(v) for k, v in cur.items()}
            if not comparator.save_current_prices(as_strings, source=source or None):
                self._register_failure(state, now, "save_current_prices failed")
                save_monitor_state(state, self.cfg)
                return {"status": "error", "action": "reconcile_save", "message": "save_current_prices failed"}
            if self.cfg.EMAIL_ENABLED and not startup:
                try:
                    self.monitor.email_notifier.send_publish_notification(as_strings)
                except Exception:
                    self.logger.exception("Could not send the price-published e-mail")
            return finish(action)

        if published is None:
            return publish("reconcile_published_first")
        if period is not None and served_period is not None and period < served_period:
            return finish("reconcile_older_than_served")
        if relation == "future":
            return finish("reconcile_future_hold")
        changed = prices_differ(cur, published) or (
            period is not None and served_period is not None and period != served_period
        )
        if not changed:
            comparator.touch_verified(source or None)
            return finish("reconcile_verified")
        held = self._held_back(cur, published)
        if held:
            self._register_failure(state, now, held)
            save_monitor_state(state, self.cfg)
            return {"status": "error", "action": "held_back", "message": held}
        return publish("reconcile_published")

    def _midnight_finalize(self, state: MonitorState, now: datetime) -> None:
        from storage import download_file

        if self.cfg.S3_ENABLED:
            try:
                download_file(self.cfg.PRICES_FILE)
            except Exception:
                self.logger.debug("S3 download at midnight skipped or failed")

        if os.path.exists(self.cfg.PENDING_PRICES_FILE):
            promoted = promote_pending_to_published(
                self.monitor.price_comparator, self.cfg
            )
            if promoted and self.cfg.EMAIL_ENABLED:
                self.monitor.email_notifier.send_publish_notification(
                    load_published_prices_dict(self.cfg) or {}
                )
            elif not promoted:
                self.logger.error("Midnight finalize: promotion failed")
        # If nothing pending, fail-safe no-op for API

    def _window_open(
        self,
        state: MonitorState,
        now: datetime,
        today_str: str,
        published: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        result = self.monitor.scrape_erb_prices()
        if result.get("status") != "success":
            msg = result.get("message", "scrape failed")
            self._register_failure(state, now, msg)
            save_monitor_state(state, self.cfg)
            return {"status": "error", "action": "scrape", "message": msg}

        cur = result["data"]

        if prices_differ(cur, published):
            held = self._held_back(cur, published)
            if held:
                self._register_failure(state, now, held)
                save_monitor_state(state, self.cfg)
                return {"status": "error", "action": "held_back", "message": held}
        self._register_success(state, now)
        state.window_date = today_str

        if prices_differ(cur, published):
            self._on_detection(
                cur, {k: (published or {}).get(k) for k in self.cfg.FUEL_TYPES}, state, "window_open_vs_published",
                source=result.get("source"),
            )
            save_monitor_state(state, self.cfg)
            return {"status": "ok", "action": "detected_at_open"}

        baseline = _normalize_prices(cur)
        state.intraday_baseline = baseline
        state.monitor_active = True
        state.last_poll_iso = now.isoformat()
        save_monitor_state(state, self.cfg)
        return {"status": "ok", "action": "window_open_monitor"}

    def _monitor_poll(
        self,
        state: MonitorState,
        now: datetime,
        published: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        last = state.last_poll_iso
        if last:
            try:
                last_dt = datetime.fromisoformat(last.replace("Z", "+00:00"))
                if last_dt.tzinfo is None:
                    last_dt = last_dt.replace(tzinfo=ZoneInfo(self.cfg.MONITOR_TZ))
            except ValueError:
                last_dt = now - timedelta(minutes=self.cfg.MONITOR_POLL_MINUTES)
        else:
            last_dt = now - timedelta(minutes=self.cfg.MONITOR_POLL_MINUTES)

        if (now - last_dt) < timedelta(minutes=self.cfg.MONITOR_POLL_MINUTES):
            save_monitor_state(state, self.cfg)
            return {"status": "ok", "action": "poll_wait"}

        result = self.monitor.scrape_erb_prices()
        if result.get("status") != "success":
            msg = result.get("message", "scrape failed")
            self._register_failure(state, now, msg)
            save_monitor_state(state, self.cfg)
            return {"status": "error", "action": "scrape", "message": msg}

        cur = result["data"]
        self._register_success(state, now)
        state.last_poll_iso = now.isoformat()
        if not state.intraday_baseline:
            state.intraday_baseline = _normalize_prices(cur)
            save_monitor_state(state, self.cfg)
            return {"status": "ok", "action": "poll_rebaseline"}

        baseline = state.intraday_baseline

        if prices_differ(_normalize_prices(cur), baseline):
            held = self._held_back(cur, published)
            if held:
                self._register_failure(state, now, held)
                save_monitor_state(state, self.cfg)
                return {"status": "error", "action": "held_back", "message": held}
            old_for_email = {k: baseline.get(k) for k in self.cfg.FUEL_TYPES}
            self._on_detection(cur, old_for_email, state, "intraday_vs_baseline", source=result.get("source"))
            save_monitor_state(state, self.cfg)
            return {"status": "ok", "action": "detected_poll"}

        save_monitor_state(state, self.cfg)
        return {"status": "ok", "action": "poll_no_change"}

    def _on_detection(
        self,
        new_prices: Dict[str, Any],
        old_prices: Dict[str, Any],
        state: MonitorState,
        reason: str,
        source: Optional[Dict[str, Any]] = None,
    ) -> None:
        extra: Dict[str, Any] = {"reason": reason, "detected_at": datetime.now().isoformat()}
        if source:
            extra["source"] = source
        save_pending_prices(new_prices, self.cfg, extra=extra)
        state.monitor_active = False
        state.price_detected = True
        state.intraday_baseline = None
        if self.cfg.EMAIL_ENABLED:
            self.monitor.email_notifier.send_price_change_notification(
                old_prices, new_prices
            )


def run_monitor_tick(monitor: Any) -> Dict[str, Any]:
    return MonitorCycle(monitor).tick()


def run_reconcile(monitor: Any, startup: bool = False) -> Dict[str, Any]:
    return MonitorCycle(monitor).reconcile(startup=startup)
