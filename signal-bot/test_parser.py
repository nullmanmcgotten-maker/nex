import os
import sys
import unittest
from decimal import Decimal

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from parser import (  # noqa: E402
    extract_entry,
    extract_pair,
    extract_side,
    extract_stop,
    extract_targets,
    parse_decimal,
    parse_message,
)

FULL = """🚀 BTC/USDT LONG
Entry Zone: 65,000 - 65,200
TP1: 67,500
TP2: 72,000
Stop Loss: 64,000
Leverage: 10x
Timeframe: 4h
"""


class ParserTests(unittest.TestCase):
    def test_thousands_separator_is_one_number(self):
        self.assertEqual(parse_decimal("65,000"), Decimal("65000"))
        self.assertEqual(parse_decimal("65,000.50"), Decimal("65000.50"))
        p = parse_message("BTC/USDT LONG\nEntry: 65,000\nTP1: 68,000\nSL: 63,000")
        self.assertEqual(p.entry_min, Decimal("65000"))
        self.assertEqual(p.entry_max, Decimal("65000"))
        self.assertEqual(p.targets, [Decimal("68000")])
        self.assertEqual(p.stop, Decimal("63000"))

    def test_integer_target_110_is_not_zero(self):
        p = parse_message("BTC/USDT LONG Entry: 100 TP: 110 SL: 95")
        self.assertEqual(p.targets, [Decimal("110")])
        self.assertEqual(p.stop, Decimal("95"))
        self.assertEqual(p.entry_min, Decimal("100"))
        self.assertNotIn(Decimal("0"), p.targets)

    def test_parse_decimal_rejects_garbage_and_never_defaults_to_zero(self):
        self.assertIsNone(parse_decimal("abc"))
        self.assertIsNone(parse_decimal(""))
        self.assertIsNone(parse_decimal("NaN"))
        self.assertEqual(parse_decimal("$1,234.5"), Decimal("1234.5"))

    def test_full_setup_extracts_all_fields(self):
        p = parse_message(FULL, message_id=42, chat_id=-100123, posted_at=1766793600000)
        self.assertEqual(p.pair, "BTC/USDT")
        self.assertEqual(p.side, "long")
        self.assertTrue(p.side_explicit)
        self.assertEqual(p.entry_min, Decimal("65000"))
        self.assertEqual(p.entry_max, Decimal("65200"))
        self.assertEqual(p.targets, [Decimal("67500"), Decimal("72000")])
        self.assertEqual(p.stop, Decimal("64000"))
        self.assertEqual(p.leverage, 10)
        self.assertEqual(p.timeframe, "4h")
        self.assertEqual(p.issues, [])
        self.assertTrue(p.is_call_candidate())

    def test_missing_fields_are_reported_not_silently_accepted(self):
        p = parse_message("BTC/USDT LONG Entry: 100")
        self.assertIsNone(p.stop)
        self.assertEqual(p.targets, [])
        self.assertIn("stop_missing", p.issues)
        self.assertIn("target_missing", p.issues)

        p2 = parse_message("BTC/USDT LONG TP1: 130 TP2: 140 SL: 90")
        self.assertIsNone(p2.entry_min)
        self.assertIn("entry_missing", p2.issues)

        p3 = parse_message("BTC/USDT LONG Entry: 100 TP1: 130")
        self.assertIn("stop_missing", p3.issues)

    def test_wrong_side_stop_and_target_flagged(self):
        long_bad = parse_message("BTC/USDT LONG Entry: 100 SL: 105 TP: 120")
        self.assertIn("stop_wrong_side", long_bad.issues)
        short_bad = parse_message("BTC/USDT SHORT Entry: 100 SL: 95 TP: 80")
        self.assertIn("stop_wrong_side", short_bad.issues)
        long_target = parse_message("BTC/USDT LONG Entry: 100 SL: 90 TP: 95")
        self.assertIn("target_wrong_side", long_target.issues)

    def test_side_must_be_explicit_not_inferred(self):
        p = parse_message("BTC/USDT looks bullish, entry 100 tp 130 sl 90")
        self.assertIsNone(p.side)
        self.assertFalse(p.side_explicit)
        self.assertEqual(p.side_hint, "bullish")
        self.assertIn("side_inferred", p.issues)

        p2 = parse_message("BTC/USDT looking good, entry 100 tp 130 sl 90")
        self.assertIsNone(p2.side)
        self.assertIn("side_missing", p2.issues)

    def test_long_term_is_not_a_direction(self):
        p = parse_message("BTC/USDT long term outlook: entry 100 tp 150 sl 90")
        self.assertIsNone(p.side)

    def test_long_term_outlook_buy_word_sets_side(self):
        # "buy" is an explicit side even in prose.
        side, explicit, hint = extract_side("You can buy BTC/USDT at 100")
        self.assertEqual(side, "long")
        self.assertTrue(explicit)
        self.assertIsNone(hint)

    def test_short_and_sell_parse_as_short(self):
        self.assertEqual(extract_side("ETH/USDT SHORT")[0], "short")
        self.assertEqual(extract_side("ETH/USDT SELL")[0], "short")

    def test_entry_variants_and_at_symbol(self):
        self.assertEqual(extract_entry("BTC/USDT Entry: 100")[0:2], (Decimal("100"), Decimal("100")))
        self.assertEqual(extract_entry("BTC/USDT Buy Zone: 90 - 100")[0:2], (Decimal("90"), Decimal("100")))
        self.assertEqual(extract_entry("BTC/USDT LONG @ 65000")[0:2], (Decimal("65000"), Decimal("65000")))
        # reversed range is normalised
        self.assertEqual(extract_entry("BTC/USDT Entry: 105 - 100")[0:2], (Decimal("100"), Decimal("105")))

    def test_targets_labeled_list_and_lowercase(self):
        self.assertEqual(
            extract_targets("TP1: 110\nTP2: 120\ntp3 130"),
            [Decimal("110"), Decimal("120"), Decimal("130")],
        )
        self.assertEqual(
            extract_targets("Targets: 1.20, 1.30 / 1.50"),
            [Decimal("1.20"), Decimal("1.30"), Decimal("1.50")],
        )
        self.assertEqual(extract_targets("Take-Profit: 110"), [Decimal("110")])

    def test_stop_variants(self):
        self.assertEqual(extract_stop("Stop Loss: 95"), Decimal("95"))
        self.assertEqual(extract_stop("SL: 0.300"), Decimal("0.300"))
        self.assertEqual(extract_stop("Stop: $1,234.5"), Decimal("1234.5"))
        self.assertIsNone(extract_stop("no stop here"))

    def test_pair_detection_guards_plain_words(self):
        self.assertEqual(extract_pair("the price of USD is going up"), None)
        self.assertEqual(extract_pair("BTC/USDT LONG"), "BTC/USDT")
        self.assertEqual(extract_pair("btcusdt long"), "BTC/USDT")
        self.assertEqual(extract_pair("EUR/USD Long"), "EUR/USD")
        self.assertEqual(extract_pair("STORJ/USDT LONG"), "STORJ/USDT")

    def test_target_hit_celebration_is_not_a_call(self):
        p = parse_message("BTC/USDT target 2 hit! +45% profit secured 🎉")
        self.assertFalse(p.is_call_candidate())

    def test_plain_chatter_is_not_a_call(self):
        self.assertFalse(parse_message("Good morning everyone! How are you all doing today?").is_call_candidate())
        self.assertFalse(
            parse_message("ETH looking bullish today, might long soon if it breaks resistance").is_call_candidate()
        )

    def test_chat_and_message_metadata_and_fingerprint(self):
        p1 = parse_message(FULL, message_id=1, chat_id=-100)
        p2 = parse_message(FULL, message_id=2, chat_id=-200)
        self.assertEqual(p1.fingerprint(), p2.fingerprint())
        p3 = parse_message(FULL.replace("67,500", "67,600"), message_id=3, chat_id=-300)
        self.assertNotEqual(p1.fingerprint(), p3.fingerprint())


if __name__ == "__main__":
    unittest.main()
