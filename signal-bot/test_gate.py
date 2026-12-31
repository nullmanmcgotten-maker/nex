import os
import sys
import unittest
from decimal import Decimal

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from gate import MarketInfo, MIN_RISK_REWARD, passes_market, tradeable  # noqa: E402
from parser import parse_message  # noqa: E402


def t(text):
    return tradeable(parse_message(text))


class GateTests(unittest.TestCase):
    def test_valid_long_and_short_pass(self):
        g = t("BTC/USDT LONG Entry: 100 Stop: 95 TP1: 110")
        self.assertTrue(g.ok)
        self.assertEqual(g.reason, "ok")
        self.assertEqual(g.side, "long")
        self.assertEqual(g.entry_limit, Decimal("100"))
        self.assertEqual(g.stop, Decimal("95"))
        self.assertEqual(g.take_profit, Decimal("110"))
        self.assertEqual(g.risk_reward, Decimal("2"))

        gs = t("BTC/USDT SHORT Entry: 100 Stop: 105 TP1: 90")
        self.assertTrue(gs.ok)
        self.assertEqual(gs.side, "short")
        self.assertEqual(gs.entry_limit, Decimal("100"))
        self.assertEqual(gs.risk_reward, Decimal("2"))

    def test_zone_uses_least_favourable_edge_for_entry_and_rr(self):
        # Long zone 100-102, stop 97, TP 108: entry limit 102, risk 5, reward 6 -> 1.2 -> reject
        g = t("BTC/USDT LONG Entry Zone: 100 - 102 Stop: 97 TP1: 108")
        self.assertFalse(g.ok)
        self.assertEqual(g.reason, "reward_to_risk_below_min")
        self.assertEqual(g.entry_limit, Decimal("102"))
        # higher target makes it pass
        g2 = t("BTC/USDT LONG Entry Zone: 100 - 102 Stop: 97 TP1: 110")
        self.assertTrue(g2.ok)
        self.assertEqual(g2.entry_limit, Decimal("102"))
        self.assertEqual(g2.risk_reward, Decimal("8") / Decimal("5"))

        # Short zone 98-100, stop 103, TP 90: entry limit 98, risk 5, reward 8 -> 1.6
        gs = t("BTC/USDT SHORT Entry Zone: 98 - 100 Stop: 103 TP1: 90")
        self.assertTrue(gs.ok)
        self.assertEqual(gs.entry_limit, Decimal("98"))
        self.assertEqual(gs.risk_reward, Decimal("8") / Decimal("5"))

    def test_reward_risk_boundary_is_exactly_1_5(self):
        g = t("BTC/USDT LONG Entry: 100 Stop: 90 TP1: 115")
        self.assertTrue(g.ok)
        self.assertEqual(g.risk_reward, Decimal("1.5"))
        self.assertEqual(g.risk_reward, MIN_RISK_REWARD)
        g2 = t("BTC/USDT LONG Entry: 100 Stop: 90 TP1: 114.9")
        self.assertFalse(g2.ok)
        self.assertEqual(g2.reason, "reward_to_risk_below_min")

    def test_missing_side_rejected_without_inference(self):
        g = t("BTC/USDT Entry: 100 Stop: 90 TP1: 130")
        self.assertFalse(g.ok)
        self.assertEqual(g.reason, "side_missing")
        gi = t("BTC/USDT bullish Entry: 100 Stop: 90 TP1: 130")
        self.assertFalse(gi.ok)
        self.assertEqual(gi.reason, "side_inferred")

    def test_missing_entry_stop_target_each_rejected(self):
        self.assertEqual(t("BTC/USDT LONG Stop: 90 TP1: 130").reason, "entry_missing")
        self.assertEqual(t("BTC/USDT LONG Entry: 100 TP1: 130").reason, "stop_missing")
        self.assertEqual(t("BTC/USDT LONG Entry: 100 Stop: 90").reason, "target_missing")
        self.assertEqual(t("BTC/USDT LONG").reason, "entry_missing")
        self.assertEqual(t("Entry: 100 Stop: 90 TP1: 130").reason, "pair_missing")

    def test_wrong_side_levels_rejected(self):
        self.assertEqual(t("BTC/USDT LONG Entry: 100 Stop: 105 TP1: 130").reason, "stop_wrong_side")
        self.assertEqual(t("BTC/USDT SHORT Entry: 100 Stop: 95 TP1: 80").reason, "stop_wrong_side")
        self.assertEqual(t("BTC/USDT LONG Entry: 100 Stop: 90 TP1: 98").reason, "target_wrong_side")
        self.assertEqual(t("BTC/USDT SHORT Entry: 100 Stop: 110 TP1: 105").reason, "target_wrong_side")
        # multiple targets: any target on the wrong side rejects
        self.assertEqual(t("BTC/USDT LONG Entry: 100 Stop: 90 TP1: 130 TP2: 95").reason, "target_wrong_side")

    def test_market_checks(self):
        g = t("BTC/USDT LONG Entry Zone: 100 - 102 Stop: 95 TP1: 120")
        self.assertTrue(g.ok)
        good = MarketInfo(symbol_exists=True, last_price=Decimal("101"), volume_24h=Decimal("1000000"), min_volume_24h=Decimal("10000"))
        self.assertEqual(passes_market(g, good), (True, "ok"))
        # near the zone edges within 1.5% tolerance
        self.assertEqual(passes_market(g, MarketInfo(True, Decimal("103.5"), Decimal("1000000"), Decimal("10000"))), (True, "ok"))
        self.assertEqual(passes_market(g, MarketInfo(True, Decimal("99"), Decimal("1000000"), Decimal("10000"))), (True, "ok"))
        # chasing too far above / below
        self.assertEqual(passes_market(g, MarketInfo(True, Decimal("110"), Decimal("1000000"), Decimal("10000"))), (False, "price_too_far_from_entry"))
        self.assertEqual(passes_market(g, MarketInfo(True, Decimal("90"), Decimal("1000000"), Decimal("10000"))), (False, "price_too_far_from_entry"))
        # unknown symbol
        self.assertEqual(passes_market(g, MarketInfo(False, Decimal("101"), Decimal("1000000"), Decimal("10000"))), (False, "symbol_unknown"))
        # low volume
        self.assertEqual(passes_market(g, MarketInfo(True, Decimal("101"), Decimal("500"), Decimal("10000"))), (False, "low_volume"))
        self.assertEqual(passes_market(g, MarketInfo(True, Decimal("101"), None, Decimal("10000"))), (False, "low_volume"))
        # missing live price is not treated as "far" (no data, no reject here)
        self.assertEqual(passes_market(g, MarketInfo(True, None, Decimal("1000000"), Decimal("10000"))), (True, "ok"))
        # a rejected gate never passes market checks
        bad = t("BTC/USDT LONG Entry: 100 Stop: 105 TP1: 130")
        self.assertEqual(passes_market(bad, good), (False, "stop_wrong_side"))

    def test_reward_risk_is_judged_on_the_target_actually_sent(self):
        # TP1 is only 1.0R even though TP2 is 1.6R: reject because a single-target
        # engine order would be sent at TP1.
        g = t("BTC/USDT LONG Entry: 100 Stop: 90 TP1: 110 TP2: 116")
        self.assertFalse(g.ok)
        self.assertEqual(g.reason, "reward_to_risk_below_min")
        self.assertEqual(g.take_profit, Decimal("110"))
        self.assertEqual(g.risk_reward, Decimal("1"))

        # Both targets pass; the nearest target is sent and judged.
        g2 = t("BTC/USDT LONG Entry: 100 Stop: 90 TP1: 116 TP2: 125")
        self.assertTrue(g2.ok, g2.reason)
        self.assertEqual(g2.take_profit, Decimal("116"))
        self.assertEqual(g2.reward_target, Decimal("116"))
        self.assertEqual(g2.risk_reward, Decimal("1.6"))
        self.assertEqual(g2.targets, [Decimal("116"), Decimal("125")])

        # Unordered labels still send/judge the nearest target (112 is only 1.2R).
        g2b = t("BTC/USDT LONG Entry: 100 Stop: 90 TP1: 120 TP2: 112")
        self.assertFalse(g2b.ok)
        self.assertEqual(g2b.reason, "reward_to_risk_below_min")
        self.assertEqual(g2b.take_profit, Decimal("112"))
        self.assertEqual(g2b.risk_reward, Decimal("1.2"))

        # A single stated target is judged on its own.
        g3 = t("BTC/USDT LONG Entry: 100 Stop: 90 TP: 115")
        self.assertTrue(g3.ok)
        self.assertEqual(g3.reward_target, Decimal("115"))
        self.assertEqual(g3.risk_reward, Decimal("1.5"))

        # Short side sends/judges its nearest target too.
        gs_bad = t("BTC/USDT SHORT Entry: 100 Stop: 110 TP1: 95 TP2: 82")
        self.assertFalse(gs_bad.ok)
        self.assertEqual(gs_bad.reason, "reward_to_risk_below_min")
        gs = t("BTC/USDT SHORT Entry: 100 Stop: 110 TP1: 85 TP2: 82")
        self.assertTrue(gs.ok, gs.reason)
        self.assertEqual(gs.take_profit, Decimal("85"))
        self.assertEqual(gs.reward_target, Decimal("85"))
        self.assertEqual(gs.risk_reward, Decimal("1.5"))

    def test_rejected_result_carries_debug_fields(self):
        g = t("BTC/USDT LONG Entry: 100 Stop: 90 TP1: 105")
        self.assertFalse(g.ok)
        self.assertEqual(g.reason, "reward_to_risk_below_min")
        self.assertEqual(g.risk_reward, Decimal("0.5"))
        self.assertEqual(g.stop, Decimal("90"))


if __name__ == "__main__":
    unittest.main()
