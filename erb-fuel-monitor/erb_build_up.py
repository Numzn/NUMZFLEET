#!/usr/bin/env python3
"""
ERB pump-price build-up: find the latest monthly page and read its PDF.

The ERB homepage no longer shows pump prices inline. Instead ERB publishes one page a
month, ``/<month>-<year>-petroleum-pump-prices-press-statement-and-price-build-ups/``,
which links a "Pump Price Build-up" PDF. That PDF has a text layer whose last table row,
"Uniform Pump Price", holds the national pump price per product in ZMW per cubic metre;
dividing by 1000 gives the ZMW-per-litre figure printed on ERB's press statement.

The press statement itself is a scanned image (it would need OCR), and Jet A-1 only
appears there, so Jet A-1 is reported only if a build-up ever lists it.

Everything here is pure (no network, no files) so it can be tested with small saved
fixtures. ``ERBParseError`` messages are written to be logged as-is.
"""
from __future__ import annotations

import io
import os
import re
from decimal import ROUND_HALF_UP, Decimal
from typing import Dict, List, NamedTuple, Optional, Tuple
from urllib.parse import urljoin, urlparse

from bs4 import BeautifulSoup

MONTH_NAMES = (
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
)
_MONTH_NUMBER = {name: number for number, name in enumerate(MONTH_NAMES, start=1)}

MONTHLY_PAGE_SLUG = "{month}-{year}-petroleum-pump-prices-press-statement-and-price-build-ups"

# The real build-up PDFs are ~50 KB and one page; anything far bigger is not what we expect.
MAX_PDF_BYTES = 5 * 1024 * 1024
MAX_PDF_PAGES = 3

# A pump price outside this ZMW/litre range means a unit mix-up (e.g. a per-m3 figure
# read as per-litre, or divided twice), not a real price: refuse it rather than publish it.
MIN_PRICE_PER_LITRE = Decimal("1")
MAX_PRICE_PER_LITRE = Decimal("500")

_PRICE_QUANTUM = Decimal("0.01")
_LITRES_PER_M3 = Decimal(1000)


class ERBParseError(Exception):
    """The ERB site or build-up PDF did not have the expected shape.

    ``dump`` optionally carries the text that could not be parsed, for a debug file.
    """

    def __init__(self, message: str, dump: Optional[str] = None):
        super().__init__(message)
        self.dump = dump


class MonthlyPage(NamedTuple):
    year: int
    month: int
    url: str

    @property
    def label(self) -> str:
        return f"{MONTH_NAMES[self.month - 1].title()} {self.year}"


class BuildUp(NamedTuple):
    prices: Dict[str, str]  # fuel -> ZMW per litre, two decimals, e.g. {"Petrol": "33.06"}
    period: Optional[Tuple[int, int]]  # (year, month) the PDF names, if it names one


# --------------------------------------------------------------------------- discovery

_MONTHLY_PATH_RE = re.compile(
    r"^/(?P<month>[a-z]+)-(?P<year>20\d{2})-petroleum-pump-prices(?:-[a-z0-9-]+)?/?$",
    re.IGNORECASE,
)


def _host(url: str) -> str:
    host = (urlparse(url).hostname or "").lower()
    return host[4:] if host.startswith("www.") else host


def is_same_site(url: str, base_url: str) -> bool:
    """True for http(s) URLs on the same host as ``base_url`` (``www.`` is ignored).

    Links found on a page are only followed on the ERB site itself.
    """
    return urlparse(url).scheme in ("http", "https") and _host(url) == _host(base_url)


def _without_query(url: str) -> str:
    return urlparse(url)._replace(query="", fragment="").geturl()


def parse_monthly_page_url(url: str) -> Optional[MonthlyPage]:
    """``.../november-2026-petroleum-pump-prices-...`` -> MonthlyPage(2026, 11, url)."""
    match = _MONTHLY_PATH_RE.match(urlparse(url).path)
    if not match:
        return None
    month = _MONTH_NUMBER.get(match.group("month").lower())
    if month is None:
        return None
    return MonthlyPage(int(match.group("year")), month, _without_query(url))


def find_monthly_pages(html: str, base_url: str) -> List[MonthlyPage]:
    """Monthly pump-price pages linked from ``html``, newest month first.

    Ordered by the month in the URL, not by position on the page, so the homepage news
    widget can list them in any order.
    """
    soup = BeautifulSoup(html, "html.parser")
    pages: Dict[str, MonthlyPage] = {}
    for anchor in soup.find_all("a", href=True):
        url = urljoin(base_url, anchor["href"].strip())
        if not is_same_site(url, base_url):
            continue
        page = parse_monthly_page_url(url)
        if page:
            pages.setdefault(page.url, page)
    return sorted(pages.values(), key=lambda p: (p.year, p.month), reverse=True)


def candidate_monthly_pages(base_url: str, year: int, month: int) -> List[MonthlyPage]:
    """Expected monthly pages for use when the homepage lists none: next, this, last month.

    ERB posts the next month's page on the last day of the month, so next month comes first.
    """
    pages = []
    for offset in (1, 0, -1):
        y, m0 = divmod(year * 12 + (month - 1) + offset, 12)
        slug = MONTHLY_PAGE_SLUG.format(month=MONTH_NAMES[m0], year=y)
        pages.append(MonthlyPage(y, m0 + 1, urljoin(base_url, f"/{slug}/")))
    return pages


def _words(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", text.lower())


def find_pump_build_up_pdf(html: str, base_url: str) -> Optional[str]:
    """URL of the "Pump Price Build-up" PDF linked from a monthly page, or None.

    The press statement ("pump prices", image only) and the wholesale / Jet A-1 build-ups
    are skipped. ERB's file names are not consistent from month to month, so this goes by
    the link text and file name together: a "pump ... build-up" that is neither wholesale
    nor Jet A-1.
    """
    soup = BeautifulSoup(html, "html.parser")
    for anchor in soup.find_all("a", href=True):
        url = urljoin(base_url, anchor["href"].strip())
        path = urlparse(url).path
        if not path.lower().endswith(".pdf") or not is_same_site(url, base_url):
            continue
        label = _words(anchor.get_text(" ") + " " + os.path.basename(path))
        if "pump" in label and "build" in label and "wholesale" not in label and "jet" not in label:
            return url
    return None


# --------------------------------------------------------------------------- PDF text


def extract_pdf_text(pdf_bytes: bytes) -> str:
    """Text layer of a PDF, using pypdf (pure Python, so the image needs no poppler)."""
    if b"%PDF-" not in pdf_bytes[:1024]:
        raise ERBParseError("the build-up download is not a PDF file")
    try:
        from pypdf import PdfReader  # imported here so a stale image fails with a clear message
    except ImportError as exc:
        raise ERBParseError(
            "the 'pypdf' package is not installed (run: pip install -r requirements.txt)"
        ) from exc
    try:
        reader = PdfReader(io.BytesIO(pdf_bytes), strict=False)
        pages = [page.extract_text() or "" for page in reader.pages[:MAX_PDF_PAGES]]
    except Exception as exc:  # pypdf raises many exception types for damaged files
        raise ERBParseError(f"could not read the build-up PDF: {exc}") from exc
    text = "\n".join(pages).strip()
    if not text:
        raise ERBParseError("the build-up PDF has no text layer (is it a scanned image now?)")
    return text


# --------------------------------------------------------------------------- parsing

_NUMBER = r"\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?"
# "Uniform Pump Price" followed by one number (or "-") per product. Whitespace includes
# newlines, so this reads both one-row-per-line and run-together text extractions.
_PRICE_ROW_RE = re.compile(r"uniform\s+pump\s+price((?:\s+(?:%s|-))+)" % _NUMBER, re.IGNORECASE)
_TOKEN_RE = re.compile(r"%s|-" % _NUMBER)
# No \b: some pypdf versions run neighbouring cells together ("KEROSENEZMW/ M3").
_FUEL_RE = re.compile(r"petrol(?!eum)|diesel|kerosene|jet\s*a\s*-?\s*1", re.IGNORECASE)
_PER_M3_RE = re.compile(r"/\s*m\s*3|m³|m\^3|cubic", re.IGNORECASE)
_PER_LITRE_RE = re.compile(r"litre|liter|/\s*l\b", re.IGNORECASE)
_PERIOD_RE = re.compile(r"(%s)\s+(20\d{2})" % "|".join(MONTH_NAMES), re.IGNORECASE)


def _canonical_fuel(token: str) -> str:
    token = token.lower()
    if token.startswith("jet"):
        return "Jet A-1"
    return token.title()


def _fuels_in_order(text: str) -> List[str]:
    """Product names in order of first appearance: the table header's column order."""
    fuels: List[str] = []
    for match in _FUEL_RE.finditer(text):
        fuel = _canonical_fuel(match.group(0))
        if fuel not in fuels:
            fuels.append(fuel)
    return fuels


def _litres_divisor(header: str, sample: Decimal) -> Decimal:
    """What to divide the table figures by to get ZMW per litre."""
    if _PER_M3_RE.search(header):
        return _LITRES_PER_M3
    if _PER_LITRE_RE.search(header):
        return Decimal(1)
    # No unit text at all: a pump price is never 1000 ZMW/litre, but is always >1000 ZMW/m3.
    return _LITRES_PER_M3 if sample >= _LITRES_PER_M3 else Decimal(1)


def periods_named_in(text: str) -> List[Tuple[int, int]]:
    """(year, month) for every "<Month> <year>" in ``text``, in order."""
    return [(int(year), _MONTH_NUMBER[month.lower()]) for month, year in _PERIOD_RE.findall(text)]


def parse_pump_build_up(
    text: str, expected_period: Optional[Tuple[int, int]] = None
) -> BuildUp:
    """Read the "Uniform Pump Price" row of a build-up PDF's text into ZMW-per-litre prices.

    The table header names the products in column order and the row gives one figure per
    column, so figures are matched to products by position. If ``expected_period`` is given
    and the PDF names months but never that one, it is an older or wrong file and is refused.
    """
    row = _PRICE_ROW_RE.search(text)
    if not row:
        raise ERBParseError(
            "no 'Uniform Pump Price' row with prices found in the pump price build-up text",
            dump=text,
        )
    tokens = _TOKEN_RE.findall(row.group(1))
    header = text[: row.start()]
    fuels = _fuels_in_order(header)
    if len(fuels) < len(tokens):
        raise ERBParseError(
            f"the 'Uniform Pump Price' row has {len(tokens)} figures but the table header "
            f"names {len(fuels)} products ({', '.join(fuels) or 'none'})",
            dump=text,
        )

    numbers = [Decimal(token.replace(",", "")) for token in tokens if token != "-"]
    if not numbers:
        raise ERBParseError("the 'Uniform Pump Price' row has no figures", dump=text)
    divisor = _litres_divisor(header, numbers[0])

    prices: Dict[str, str] = {}
    for fuel, token in zip(fuels, tokens):
        if token == "-":
            continue
        price = (Decimal(token.replace(",", "")) / divisor).quantize(
            _PRICE_QUANTUM, rounding=ROUND_HALF_UP
        )
        if not MIN_PRICE_PER_LITRE <= price <= MAX_PRICE_PER_LITRE:
            raise ERBParseError(
                f"{fuel} came out at {price} ZMW/litre from '{token}', which is not a plausible "
                "pump price (unit change in the PDF?)",
                dump=text,
            )
        prices[fuel] = format(price, "f")

    period = None
    named = periods_named_in(text)
    if named:
        if expected_period is not None and expected_period not in named:
            wanted = MonthlyPage(expected_period[0], expected_period[1], "").label
            found = MonthlyPage(named[0][0], named[0][1], "").label
            raise ERBParseError(
                f"the build-up PDF is for {found} but the monthly page is for {wanted}",
                dump=text,
            )
        period = expected_period if expected_period in named else named[0]
    return BuildUp(prices, period)
