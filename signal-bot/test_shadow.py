import os
import sys
import tempfile
import unittest
from decimal import Decimal

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from shadow import ShadowBook  # noqa: E402


def rec(book, sid, chat, side="long", entry="100", stop="95", targets=("110",), t=1000):
    return book.record(sid, chat, "BTC/USDT", side, Decimal(entry), Decimal(stop), [Decimal(x) for x in targets], t)


class ShadowTests(unittest.TestCase):
    def test_tp_win_credits_rr_minus_costs_and_stop_loss_is_minus_one_r(self):
        b = ShadowBook(cost_r=Decimal("0.05"))
        rec(b, "s1", -100)
        # target 110 entry 100 stop 95 -> rr 2
        sig = b.resolve_price("s1", Decimal("111"), Decimal("99"), 2000)
        self.assertEqual(sig.status, "tp")
        self.assertEqual(sig.result_r, Decimal("2") - Decimal("0.05"))

        rec(b, "s2", -100)
        sig2 = b.resolve_price("s2", Decimal("101"), Decimal("94"), 3000)
        self.assertEqual(sig2.status, "stop")
        self.assertEqual(sig2.result_r, Decimal("-1") - Decimal("0.05"))

    def test_short_resolution(self):
        b = ShadowBook(cost_r=Decimal("0"))
        rec(b, "s1", -100, side="short", entry="100", stop="105", targets=("90",))
        # high hits stop first -> loss
        sig = b.resolve_price("s1", Decimal("106"), Decimal("92"), 2000)
        self.assertEqual(sig.status, "stop")
        self.assertEqual(sig.result_r, Decimal("-1"))
        rec(b, "s2", -100, side="short", entry="100", stop="105", targets=("90",))
        sig = b.resolve_price("s2", Decimal("104"), Decimal("89"), 2000)
        self.assertEqual(sig.status, "tp")
        self.assertEqual(sig.result_r, Decimal("2"))

    def test_conservative_when_stop_and_target_both_in_candle(self):
        b = ShadowBook(cost_r=Decimal("0"))
        rec(b, "s1", -100)
        sig = b.resolve_price("s1", Decimal("120"), Decimal("90"), 2000)
        self.assertEqual(sig.status, "stop")

    def test_unresolved_candle_keeps_signal_open(self):
        b = ShadowBook(cost_r=Decimal("0"))
        rec(b, "s1", -100)
        sig = b.resolve_price("s1", Decimal("104"), Decimal("98"), 2000)
        self.assertEqual(sig.status, "open")
        self.assertIsNone(sig.result_r)
        self.assertIsNone(b.resolve_price("s1", Decimal("104"), Decimal("98"), 2000).result_r)

    def test_group_stats_own_results_only(self):
        b = ShadowBook(cost_r=Decimal("0.1"))
        rec(b, "a1", "A")
        b.resolve_price("a1", Decimal("111"), Decimal("99"), 2000)  # +2 - 0.1
        rec(b, "a2", "A")
        b.resolve_price("a2", Decimal("101"), Decimal("90"), 2000)  # -1 - 0.1
        rec(b, "a3", "A")  # still open
        rec(b, "a4", "A")
        b.retract("a4", "message_deleted", 2000)
        rec(b, "a5", "A")
        b.expire_stale(1000 + 10_000, max_age_ms=5_000)

        rec(b, "b1", "B")
        b.resolve_price("b1", Decimal("111"), Decimal("99"), 2000)

        a = b.group_stats("A")
        self.assertEqual(a.signals, 5)
        self.assertEqual(a.resolved, 2)
        self.assertEqual(a.wins, 1)
        self.assertEqual(a.losses, 1)
        self.assertEqual(a.retracted, 1)
        self.assertEqual(a.expired, 2)
        self.assertEqual(a.open, 0)
        self.assertEqual(a.total_r, Decimal("2") - Decimal("0.1") - Decimal("1") - Decimal("0.1"))
        self.assertEqual(a.win_rate, Decimal("50"))
        self.assertEqual(a.avg_r, a.total_r / Decimal("2"))

        bb = b.group_stats("B")
        self.assertEqual(bb.resolved, 1)
        self.assertEqual(bb.total_r, Decimal("2") - Decimal("0.1"))
        self.assertTrue(b.positive_after_costs("A", min_resolved=2))
        self.assertFalse(b.positive_after_costs("A", min_resolved=3))
        self.assertTrue(b.positive_after_costs("B", min_resolved=1))
        self.assertFalse(b.positive_after_costs("B", min_resolved=100))

    def test_retracted_and_superseded_are_excluded_from_score(self):
        b = ShadowBook(cost_r=Decimal("0"))
        rec(b, "s1", -100)
        b.retract("s1", "edited_to_non_call", 2000)
        self.assertEqual(b.resolve_price("s1", Decimal("120"), Decimal("80"), 3000).status, "retracted")
        st = b.group_stats(-100)
        self.assertEqual(st.resolved, 0)
        self.assertEqual(st.retracted, 1)
        self.assertIsNone(st.avg_r)

    def test_edit_supersedes_previous_revision(self):
        b = ShadowBook(cost_r=Decimal("0"))
        rec(b, "base", -100)
        b.supersede("base", "superseded_by_edit", 2000)
        rec(b, "base:e2000", -100, entry="100", stop="96", targets=("110",))
        st = b.group_stats(-100)
        self.assertEqual(st.signals, 2)
        self.assertEqual(st.retracted, 1)
        self.assertEqual(st.open, 1)
        self.assertEqual(b.resolve_price("base:e2000", Decimal("111"), Decimal("99"), 3000).status, "tp")
        self.assertEqual(b.group_stats(-100).resolved, 1)

    def test_consensus_is_a_group_count_and_score_not_permission(self):
        b = ShadowBook(cost_r=Decimal("0"))
        rec(b, "a1", "A")
        rec(b, "b1", "B")
        rec(b, "c1", "C", side="short")
        b.resolve_price("a1", Decimal("111"), Decimal("99"), 2000)  # A has +2R history (resolved, no longer open)
        rec(b, "a2", "A")
        c = b.consensus("btc/usdt", "long")
        self.assertEqual(c.groups, 2)
        self.assertEqual(sorted(c.chat_ids), ["A", "B"])
        self.assertIn("a2", c.signal_ids)
        self.assertIn("b1", c.signal_ids)
        # B has no resolved history -> small neutral weight; A has positive tracked R
        self.assertGreater(c.weighted_score, 0.1)
        self.assertEqual(b.consensus("BTC/USDT", "short").groups, 1)

    def test_persistence_round_trip(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "state.json")
            b = ShadowBook(path, cost_r=Decimal("0.05"))
            rec(b, "s1", -100, t=1000)
            b.resolve_price("s1", Decimal("111"), Decimal("99"), 2000)
            rec(b, "s2", -100, t=1500)
            b.save()

            b2 = ShadowBook(path, cost_r=Decimal("0.05"))
            self.assertEqual(set(b2.signals), {"s1", "s2"})
            self.assertEqual(b2.signals["s1"].status, "tp")
            self.assertEqual(b2.signals["s1"].result_r, Decimal("1.95"))
            self.assertEqual(b2.signals["s2"].status, "open")
            b2.retract("s2", "message_deleted", 3000)
            b2.save()
            b3 = ShadowBook(path, cost_r=Decimal("0.05"))
            self.assertEqual(b3.signals["s2"].status, "retracted")

    def test_record_is_idempotent(self):
        b = ShadowBook()
        s1 = rec(b, "s1", -100, entry="100", stop="95")
        s2 = rec(b, "s1", -100, entry="999", stop="1")
        self.assertIs(s1, s2)
        self.assertEqual(b.signals["s1"].entry, Decimal("100"))


if __name__ == "__main__":
    unittest.main()
