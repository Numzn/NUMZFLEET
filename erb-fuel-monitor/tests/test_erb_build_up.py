"""ERB pump-price build-up: finding the latest monthly page and reading its PDF text.

Fixtures are small saved copies of what the live ERB site served on 2026-11-10 (HTML excerpts
and the build-up PDF text as three different extractors return it). The expected figures are
the ones on ERB's own November 2026 press statement ("NEW" column) and, for October, the cache
this system published on 2026-10-02 ("CURRENT" column).
"""
import os
import unittest

from config import Config
from erb_build_up import (
    ERBParseError,
    candidate_monthly_pages,
    extract_pdf_text,
    find_monthly_pages,
    find_pump_build_up_pdf,
    is_same_site,
    parse_monthly_page_url,
    parse_pump_build_up,
)
from pdf_helpers import make_pdf

FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")
BASE = "https://www.erb.org.zm/"
NOV_PAGE = "https://www.erb.org.zm/november-2026-petroleum-pump-prices-press-statement-and-price-build-ups/"
OCT_PAGE = "https://www.erb.org.zm/october-2026-petroleum-pump-prices-press-statement-and-price-build-ups/"
UPLOADS = "https://www.erb.org.zm/wp-content/uploads/files/FuelPumpPrices/"

NOVEMBER = {"Petrol": "33.06", "Diesel": "34.45", "Kerosene": "32.08"}
OCTOBER = {"Petrol": "31.46", "Diesel": "33.27", "Kerosene": "29.76"}


def fixture(name):
    with open(os.path.join(FIXTURES, name), encoding="utf-8") as f:
        return f.read()


def links(*hrefs):
    return "<html><body>" + "".join(f'<a href="{h}">link</a>' for h in hrefs) + "</body></html>"


class FindMonthlyPagesTests(unittest.TestCase):
    def test_homepage_lists_both_months_newest_first(self):
        pages = find_monthly_pages(fixture("erb_home_2026_11.html"), BASE)
        self.assertEqual([p.url for p in pages], [NOV_PAGE, OCT_PAGE])
        self.assertEqual([(p.year, p.month) for p in pages], [(2026, 11), (2026, 10)])
        self.assertEqual(pages[0].label, "November 2026")

    def test_newest_month_is_decided_by_the_url_not_the_position_on_the_page(self):
        pages = find_monthly_pages(links(OCT_PAGE, NOV_PAGE, OCT_PAGE), BASE)
        self.assertEqual([p.url for p in pages], [NOV_PAGE, OCT_PAGE])

    def test_year_rollover_orders_january_after_december(self):
        dec = BASE + "december-2026-petroleum-pump-prices-press-statement-and-price-build-ups/"
        jan = BASE + "january-2027-petroleum-pump-prices-press-statement-and-price-build-ups/"
        self.assertEqual([p.url for p in find_monthly_pages(links(dec, jan), BASE)], [jan, dec])

    def test_relative_links_slug_suffixes_and_queries_are_handled(self):
        html = links(
            "/november-2026-petroleum-pump-prices-press-statement-and-price-build-ups-2/?utm=x#top",
        )
        (page,) = find_monthly_pages(html, BASE)
        self.assertEqual(
            page.url,
            BASE + "november-2026-petroleum-pump-prices-press-statement-and-price-build-ups-2/",
        )

    def test_other_links_other_hosts_and_non_months_are_ignored(self):
        html = links(
            "https://www.erb.org.zm/net-metering-pricing-framework/",
            "https://www.erb.org.zm/wp-content/uploads/PressStatements/CurrentFuelPumpPrices-1-1-1.pdf",
            "https://www.erb.org.zm/foo-2026-petroleum-pump-prices-press-statement-and-price-build-ups/",
            "https://evil.example/november-2026-petroleum-pump-prices-press-statement-and-price-build-ups/",
            "javascript:void(0)",
        )
        self.assertEqual(find_monthly_pages(html, BASE), [])

    def test_no_links_at_all(self):
        self.assertEqual(find_monthly_pages("<html><body>nothing</body></html>", BASE), [])

    def test_parse_monthly_page_url(self):
        page = parse_monthly_page_url(NOV_PAGE)
        self.assertEqual((page.year, page.month), (2026, 11))
        self.assertIsNone(parse_monthly_page_url(BASE))
        self.assertIsNone(parse_monthly_page_url(BASE + "net-metering-pricing-framework/"))

    def test_is_same_site_ignores_www_but_not_other_hosts_or_schemes(self):
        self.assertTrue(is_same_site("https://erb.org.zm/x", BASE))
        self.assertTrue(is_same_site("http://www.erb.org.zm/x", BASE))
        self.assertFalse(is_same_site("https://erb.org.zm.evil.example/x", BASE))
        self.assertFalse(is_same_site("ftp://www.erb.org.zm/x", BASE))


class CandidateMonthlyPagesTests(unittest.TestCase):
    def labels(self, year, month):
        return [(p.year, p.month) for p in candidate_monthly_pages(BASE, year, month)]

    def test_next_this_and_last_month(self):
        self.assertEqual(self.labels(2026, 11), [(2026, 12), (2026, 11), (2026, 10)])

    def test_year_boundaries(self):
        self.assertEqual(self.labels(2026, 12), [(2027, 1), (2026, 12), (2026, 11)])
        self.assertEqual(self.labels(2026, 1), [(2026, 2), (2026, 1), (2025, 12)])

    def test_urls_follow_the_real_slug(self):
        urls = [p.url for p in candidate_monthly_pages(BASE, 2026, 10)]
        self.assertEqual(urls[1], OCT_PAGE)
        self.assertEqual(urls[0], NOV_PAGE)
        # and what we generate is recognised by the finder
        self.assertEqual(parse_monthly_page_url(urls[0]).month, 11)


class FindPumpBuildUpPdfTests(unittest.TestCase):
    def test_november_page_picks_the_pump_build_up_only(self):
        url = find_pump_build_up_pdf(fixture("erb_month_2026_11.html"), NOV_PAGE)
        self.assertEqual(url, UPLOADS + "NOVEMBER-2026-PUMP-PRICE-BUILD-UP.pdf")

    def test_october_page_uses_different_file_names_but_still_resolves(self):
        url = find_pump_build_up_pdf(fixture("erb_month_2026_10.html"), OCT_PAGE)
        self.assertEqual(url, UPLOADS + "OCTOBER-2026-PUMP-PRICE-BUILD-UP.pdf")

    def test_link_text_is_enough_when_the_file_name_says_nothing(self):
        html = '<a href="/wp-content/uploads/files/x/Nov26-uniform.PDF">Pump Price Build-up for November 2026</a>'
        self.assertEqual(
            find_pump_build_up_pdf(html, NOV_PAGE), BASE + "wp-content/uploads/files/x/Nov26-uniform.PDF"
        )

    def test_file_name_is_enough_when_the_link_text_says_nothing(self):
        html = f'<a href="{UPLOADS}DECEMBER-2026-PUMP-PRICE-BUILD-UP.pdf">Download</a>'
        self.assertEqual(find_pump_build_up_pdf(html, NOV_PAGE), UPLOADS + "DECEMBER-2026-PUMP-PRICE-BUILD-UP.pdf")

    def test_press_statement_and_wholesale_pdfs_are_never_chosen(self):
        html = links(
            BASE + "wp-content/uploads/PressStatements/CurrentFuelPumpPricesNovember2026.pdf",
            UPLOADS + "NOVEMBER-2026-WHOLESALE-PRICE-BUILD-UP-FOR-JET-A-1.pdf",
            UPLOADS + "WHOLESALE-PRICE-BUILD-UP-FOR-NOVEMBER-2026.pdf",
        )
        self.assertIsNone(find_pump_build_up_pdf(html, NOV_PAGE))

    def test_pdf_on_another_host_is_ignored(self):
        html = links("https://evil.example/NOVEMBER-2026-PUMP-PRICE-BUILD-UP.pdf")
        self.assertIsNone(find_pump_build_up_pdf(html, NOV_PAGE))


class ParseBuildUpTests(unittest.TestCase):
    def test_every_text_extractor_gives_the_figures_on_the_erb_poster(self):
        # pdftotext -layout, pypdf >= 6.21 (a text block per line), pypdf <= 6.0 (blocks run together)
        for name in (
            "pump_build_up_2026_11.pdftotext.txt",
            "pump_build_up_2026_11.pypdf.txt",
            "pump_build_up_2026_11.pypdf_runon.txt",
        ):
            with self.subTest(name):
                result = parse_pump_build_up(fixture(name), expected_period=(2026, 11))
                self.assertEqual(result.prices, NOVEMBER)
                self.assertEqual(result.period, (2026, 11))

    def test_october_matches_what_was_published_on_2026_10_02(self):
        result = parse_pump_build_up(fixture("pump_build_up_2026_10.pypdf.txt"), expected_period=(2026, 10))
        self.assertEqual(result.prices, OCTOBER)

    def test_prices_use_the_keys_and_format_the_rest_of_the_monitor_expects(self):
        prices = parse_pump_build_up(fixture("pump_build_up_2026_11.pypdf.txt")).prices
        self.assertTrue(set(prices) <= set(Config.FUEL_TYPES))
        for value in prices.values():
            self.assertRegex(value, r"^\d+\.\d{2}$")  # two decimals, like the old scraper's strings

    def test_per_cubic_metre_to_litre_rounds_half_up(self):
        text = "PETROL DIESEL KEROSENE\nZMW/ M3\nUniform Pump Price 33,065.00 34,444.99 32,081.50"
        self.assertEqual(
            parse_pump_build_up(text).prices, {"Petrol": "33.07", "Diesel": "34.44", "Kerosene": "32.08"}
        )

    def test_a_per_litre_table_is_not_divided(self):
        text = "PETROL DIESEL KEROSENE\nK/LITRE\nUniform Pump Price 33.06 34.45 32.08"
        self.assertEqual(parse_pump_build_up(text).prices, NOVEMBER)

    def test_unit_is_inferred_from_the_size_of_the_figures_when_unlabelled(self):
        per_m3 = "PETROL DIESEL KEROSENE\nUniform Pump Price 33,061.35 34,446.72 32,081.51"
        per_litre = "PETROL DIESEL KEROSENE\nUniform Pump Price 33.06 34.45 32.08"
        self.assertEqual(parse_pump_build_up(per_m3).prices, NOVEMBER)
        self.assertEqual(parse_pump_build_up(per_litre).prices, NOVEMBER)

    def test_figures_follow_the_header_order_and_petroleum_is_not_petrol(self):
        text = (
            "NOVEMBER 2026 PETROLEUM PUMP PRICES\n"
            "DIESEL PETROL KEROSENE\nZMW/ M3\n"
            "Uniform Pump Price 34,446.72 33,061.35 32,081.51"
        )
        self.assertEqual(parse_pump_build_up(text).prices, NOVEMBER)

    def test_a_dash_column_is_left_out(self):
        text = "PETROL DIESEL KEROSENE\nZMW/ M3\nUniform Pump Price 33,061.35 34,446.72 -"
        self.assertEqual(parse_pump_build_up(text).prices, {"Petrol": "33.06", "Diesel": "34.45"})

    def test_jet_a1_is_returned_only_if_the_table_has_a_column_for_it(self):
        text = "PETROL DIESEL KEROSENE JET A-1\nZMW/ M3\nUniform Pump Price 33,061.35 34,446.72 32,081.51 34,510.00"
        self.assertEqual(parse_pump_build_up(text).prices["Jet A-1"], "34.51")
        self.assertNotIn("Jet A-1", parse_pump_build_up(fixture("pump_build_up_2026_11.pypdf.txt")).prices)

    def test_a_per_litre_figure_in_a_per_m3_table_is_refused_not_published(self):
        text = "PETROL DIESEL KEROSENE\nZMW/ M3\nUniform Pump Price 33.06 34.45 32.08"
        with self.assertRaisesRegex(ERBParseError, "not a plausible pump price"):
            parse_pump_build_up(text)

    def test_missing_row_is_an_error_that_carries_the_text_for_the_debug_dump(self):
        text = "WHOLESALE PRICE BUILD UP FOR JET A-1\nWholesale Price to the OMCs K/M3 28,189.02"
        with self.assertRaisesRegex(ERBParseError, "Uniform Pump Price") as caught:
            parse_pump_build_up(text)
        self.assertEqual(caught.exception.dump, text)

    def test_more_figures_than_products_is_an_error_not_a_guess(self):
        text = "PETROL DIESEL\nZMW/ M3\nUniform Pump Price 33,061.35 34,446.72 32,081.51"
        with self.assertRaisesRegex(ERBParseError, "3 figures but the table header names 2"):
            parse_pump_build_up(text)

    def test_last_months_pdf_on_this_months_page_is_refused(self):
        text = fixture("pump_build_up_2026_10.pypdf.txt")
        with self.assertRaisesRegex(ERBParseError, "October 2026 but the monthly page is for November 2026"):
            parse_pump_build_up(text, expected_period=(2026, 11))

    def test_a_pdf_that_names_no_month_is_accepted(self):
        text = "PETROL DIESEL KEROSENE\nZMW/ M3\nUniform Pump Price 33,061.35 34,446.72 32,081.51"
        result = parse_pump_build_up(text, expected_period=(2026, 11))
        self.assertEqual((result.prices, result.period), (NOVEMBER, None))


class ExtractPdfTextTests(unittest.TestCase):
    def test_text_layer_round_trips_through_pypdf_into_the_parser(self):
        lines = fixture("pump_build_up_2026_11.pypdf.txt").splitlines()
        text = extract_pdf_text(make_pdf(lines))
        self.assertEqual(
            parse_pump_build_up(text, expected_period=(2026, 11)).prices,
            NOVEMBER,
        )

    def test_html_instead_of_a_pdf_is_refused(self):
        with self.assertRaisesRegex(ERBParseError, "not a PDF"):
            extract_pdf_text(b"<html>Access denied</html>")

    def test_pdf_without_text_is_reported_as_missing_its_text_layer(self):
        with self.assertRaisesRegex(ERBParseError, "no text layer"):
            extract_pdf_text(make_pdf([]))

    def test_damaged_pdf_is_an_error_not_a_crash(self):
        with self.assertRaises(ERBParseError):
            extract_pdf_text(b"%PDF-1.4\nthis is not really a pdf\n")


if __name__ == "__main__":
    unittest.main()
