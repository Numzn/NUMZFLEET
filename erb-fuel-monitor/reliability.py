"""
Pure helpers for scraper reliability: retry/back-off timing, sanity checks, month logic and freshness.

Nothing in here does I/O, reads the clock on its own, or imports the scraper, so every rule can be unit-tested
with plain values. See README "Reliability" for how monitor_cycle.py, the scraper and the API use them.
"""
from __future__ import annotations

import calendar
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Mapping, Optional, Tuple

Period = Tuple[int, int]  # (year, month)


def backoff_minutes(consecutive_failures: int, max_minutes: int) -> int:
    """Minutes to wait after the Nth consecutive failure: 2, 4, 8, 16 ... capped at ``max_minutes``."""
    if consecutive_failures <= 0:
        return 0
    return min(int(max_minutes), 2 ** min(consecutive_failures, 16))


def retry_delay_seconds(failed_attempts: int, base_seconds: float) -> float:
    """Pause before the next HTTP attempt after ``failed_attempts`` (1-based) failures: base, 2*base, 4*base ..."""
    return float(base_seconds) * (2 ** max(0, failed_attempts - 1))


def is_transient_status(status: Optional[int]) -> bool:
    """HTTP answers worth retrying: server errors and 'slow down'. A 404 or 403 will not change by asking again."""
    return status is not None and (status == 429 or 500 <= status <= 599)


def month_label(period: Period) -> str:
    return f"{calendar.month_name[period[1]]} {period[0]}"


def period_of(source: Optional[Mapping[str, Any]]) -> Optional[Period]:
    """(year, month) recorded in a scrape result's ``source`` block, if it has one."""
    if not isinstance(source, Mapping):
        return None
    try:
        year, month = int(source["year"]), int(source["month"])
    except (KeyError, TypeError, ValueError):
        return None
    return (year, month) if 1 <= month <= 12 and year >= 2000 else None


def month_relation(period: Optional[Period], now: datetime) -> str:
    """'current', 'future', 'past' or 'unknown' for a price period compared with ``now`` (already in Lusaka time)."""
    if period is None:
        return "unknown"
    here = (now.year, now.month)
    if period == here:
        return "current"
    return "future" if period > here else "past"


def _as_float(value: Any) -> Optional[float]:
    try:
        return float(str(value).replace(",", "").strip())
    except (TypeError, ValueError):
        return None


def price_jumps(
    new: Mapping[str, Any],
    old: Optional[Mapping[str, Any]],
    max_pct: float,
    fuels: Iterable[str],
) -> List[str]:
    """One readable line per fuel whose price moved by more than ``max_pct`` percent against ``old``.

    A fuel missing from either side is not a jump (the build-up simply may not list it); an empty ``old``
    (first ever publication) has nothing to compare with, so nothing is reported.
    """
    problems: List[str] = []
    if not old:
        return problems
    for fuel in fuels:
        a, b = _as_float(old.get(fuel)), _as_float(new.get(fuel))
        if a is None or b is None or a <= 0:
            continue
        pct = (b - a) / a * 100.0
        if abs(pct) > max_pct:
            problems.append(f"{fuel} {a:g} -> {b:g} ({pct:+.0f}%, limit {max_pct:g}%)")
    return problems


def _parse_iso(value: Any) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)  # naive stamps were written in container time (UTC)


def freshness(
    payload: Optional[Mapping[str, Any]],
    now: datetime,
    grace_days: int,
    verify_hours: float,
) -> Dict[str, Any]:
    """How trustworthy the served prices are right now. ``now`` must be timezone-aware (Lusaka).

    stale when: nothing is cached; or the prices are for an earlier month and the new month is more than
    ``grace_days`` old (ERB normally publishes before the month starts); or ERB has not been read
    successfully for ``verify_hours``. ``stale_reason`` says which, in words.
    """
    if not isinstance(payload, Mapping) or not isinstance(payload.get("data"), Mapping) or not payload["data"]:
        return {"present": False, "stale": True, "stale_reason": "no prices cached yet", "period": None,
                "published_at": None, "verified_at": None, "age_hours": None}

    published = _parse_iso(payload.get("timestamp"))
    verified = _parse_iso(payload.get("verified_at")) or published
    period = period_of(payload.get("source"))
    if period is None and published is not None:
        local = published.astimezone(now.tzinfo) if now.tzinfo else published
        period = (local.year, local.month)  # old cache files carry no source block: assume the month it was written

    reasons: List[str] = []
    if period is not None and month_relation(period, now) == "past" and now.day > grace_days:
        reasons.append(f"prices are for {month_label(period)}; {month_label((now.year, now.month))} not read yet")
    age_hours = None
    if verified is not None:
        age_hours = round((now - verified.astimezone(now.tzinfo)).total_seconds() / 3600.0, 1)
        if age_hours > verify_hours:
            reasons.append(f"ERB not read successfully for {age_hours:g} hours")
    return {
        "present": True,
        "period": month_label(period) if period else None,
        "period_year": period[0] if period else None,
        "period_month": period[1] if period else None,
        "published_at": payload.get("timestamp"),
        "verified_at": payload.get("verified_at") or payload.get("timestamp"),
        "age_hours": age_hours,
        "stale": bool(reasons),
        "stale_reason": "; ".join(reasons) or None,
    }
