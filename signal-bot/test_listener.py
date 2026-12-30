import asyncio
import os
import sys
import time
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from decimal import Decimal

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from listener import (  # noqa: E402
    SignalPipeline,
    catch_up_groups,
    fetch_concurrently,
    message_to_dict,
    register_handlers,
)
from poster import EngineClient, TelegramPoster  # noqa: E402
from shadow import ShadowBook  # noqa: E402

T0 = 1_700_000_000_000

GOOD = """BTC/USDT LONG
Entry Zone: 65,000 - 65,200
TP1: 67,500
TP2: 72,000
Stop Loss: 64,000
"""

GOOD_SHORT = """ETH/USDT SHORT
Entry: 3,000
TP: 2,800
SL: 3,100
"""


def msg(text, chat_id=-100, message_id=1, posted_at=T0, edited_at=None):
    return {
        "chat_id": chat_id,
        "message_id": message_id,
        "text": text,
        "posted_at": posted_at,
        "edited_at": edited_at,
    }


def make_pipeline():
    sent = []

    def transport(url, secret, payload):
        sent.append((url, secret, payload))
        return {"id": payload["id"], "status": "SHADOW", "duplicate": False}

    client = EngineClient(base_url="http://127.0.0.1:8787", secret="sec", transport=transport)
    poster = TelegramPoster(client, venue="binance-perp", ttl_ms=900_000, now_fn=lambda: T0 + 5000)
    shadow = ShadowBook(None, cost_r=Decimal("0.05"))
    pipe = SignalPipeline(shadow, poster, now_fn=lambda: T0 + 5000)
    return pipe, shadow, sent


class ListenerTests(unittest.IsolatedAsyncioTestCase):
    async def test_new_tradeable_call_sent_and_shadow_tracked(self):
        pipe, shadow, sent = make_pipeline()
        res = await pipe.handle_message(msg(GOOD))
        self.assertEqual(res["action"], "sent")
        self.assertEqual(res["id"], "telegram:-100:1")
        self.assertEqual(len(sent), 1)
        url, secret, payload = sent[0]
        self.assertTrue(url.endswith("/signals"))
        self.assertEqual(secret, "sec")
        self.assertEqual(payload["source"], "telegram:-100")
        self.assertEqual(payload["symbol"], "BTCUSDT")
        self.assertEqual(payload["side"], "LONG")
        self.assertEqual(payload["entry"], {"type": "limit", "price": "65200"})
        self.assertEqual(payload["stop"], "64000")
        self.assertEqual(payload["take_profit"], "67500")
        # Entry in shadow: target 67500 from 65200, stop 64000 -> rr 23/12
        self.assertEqual(shadow.signals["telegram:-100:1"].status, "open")
        self.assertEqual(shadow.signals["telegram:-100:1"].pair, "BTC/USDT")
        self.assertEqual(shadow.signals["telegram:-100:1"].side, "long")
        st = shadow.group_stats(-100)
        self.assertEqual(st.signals, 1)
        self.assertEqual(st.open, 1)

    async def test_short_call_works_too(self):
        pipe, shadow, sent = make_pipeline()
        res = await pipe.handle_message(msg(GOOD_SHORT, message_id=2))
        self.assertEqual(res["action"], "sent")
        self.assertEqual(sent[0][2]["side"], "SHORT")
        self.assertEqual(sent[0][2]["entry"], {"type": "limit", "price": "3000"})
        self.assertEqual(shadow.signals["telegram:-100:2"].side, "short")

    async def test_rejected_calls_never_reach_the_engine(self):
        pipe, shadow, sent = make_pipeline()
        cases = [
            ("BTC/USDT LONG Entry: 100 Stop: 105 TP: 130", "stop_wrong_side"),
            ("BTC/USDT LONG Entry: 100 TP: 130", "stop_missing"),
            ("BTC/USDT LONG Entry: 100 Stop: 90", "target_missing"),
            ("BTC/USDT LONG Entry: 100 Stop: 90 TP: 110", "reward_to_risk_below_min"),
            ("BTC/USDT bullish Entry: 100 Stop: 90 TP: 130", "side_inferred"),
        ]
        for i, (text, reason) in enumerate(cases):
            res = await pipe.handle_message(msg(text, message_id=10 + i))
            self.assertEqual(res["action"], "rejected", (text, res))
            self.assertEqual(res["reason"], reason)
            self.assertFalse(res.get("sent", False))
        self.assertEqual(sent, [])
        self.assertEqual(shadow.signals, {})

    async def test_non_calls_and_chatter_never_reach_the_gate(self):
        pipe, shadow, sent = make_pipeline()
        r1 = await pipe.handle_message(msg("Good morning everyone! How are you all doing today?"))
        self.assertEqual(r1["action"], "non_call")
        r2 = await pipe.handle_message(msg("BTC/USDT target 2 hit! +45% profit secured"))
        self.assertEqual(r2["action"], "non_call")
        self.assertEqual(sent, [])
        self.assertEqual(shadow.signals, {})

    async def test_cross_group_copy_counts_once(self):
        pipe, shadow, sent = make_pipeline()
        r1 = await pipe.handle_message(msg(GOOD, chat_id=-100, message_id=1, posted_at=T0))
        self.assertEqual(r1["action"], "sent")
        r2 = await pipe.handle_message(msg(GOOD, chat_id=-200, message_id=9, posted_at=T0 + 60_000))
        self.assertEqual(r2["action"], "duplicate_copy")
        self.assertEqual(r2["original_chat"], "-100")
        self.assertEqual(len(sent), 1)
        self.assertEqual(len(shadow.signals), 1)
        self.assertEqual(shadow.group_stats(-200).signals, 0)
        self.assertEqual(shadow.group_stats(-100).signals, 1)

    async def test_old_copy_outside_window_is_not_deduped(self):
        pipe, shadow, sent = make_pipeline()
        await pipe.handle_message(msg(GOOD, chat_id=-100, message_id=1, posted_at=T0))
        r2 = await pipe.handle_message(msg(GOOD, chat_id=-200, message_id=9, posted_at=T0 + 48 * 3600 * 1000))
        self.assertEqual(r2["action"], "sent")
        self.assertEqual(len(sent), 2)

    async def test_resend_and_restart_replay_are_deduped(self):
        pipe, shadow, sent = make_pipeline()
        r1 = await pipe.handle_message(msg(GOOD))
        self.assertEqual(r1["action"], "sent")
        r2 = await pipe.handle_message(msg(GOOD))
        self.assertEqual(r2["action"], "duplicate_resend")
        self.assertEqual(r2["id"], "telegram:-100:1")
        self.assertEqual(len(sent), 1)
        # New process over the persisted book: same message is already recorded.
        pipe2, _, sent2 = make_pipeline()
        pipe2.shadow = shadow
        r3 = await pipe2.handle_message(msg(GOOD))
        self.assertEqual(r3["action"], "duplicate_resend")
        self.assertEqual(r3["id"], "telegram:-100:1")
        self.assertEqual(sent2, [])

    async def test_edit_with_changed_levels_gets_new_id_and_supersedes_old(self):
        pipe, shadow, sent = make_pipeline()
        await pipe.handle_message(msg(GOOD, message_id=5))
        edited = GOOD.replace("67,500", "68,500")
        r = await pipe.handle_message(msg(edited, message_id=5, edited_at=T0 + 2000), edited=True)
        self.assertEqual(r["action"], "sent")
        self.assertEqual(r["id"], "telegram:-100:5:e1700000002000")
        self.assertEqual(len(sent), 2)
        self.assertEqual(sent[1][2]["take_profit"], "68500")
        self.assertEqual(shadow.signals["telegram:-100:5"].status, "superseded")
        self.assertEqual(shadow.signals["telegram:-100:5:e1700000002000"].status, "open")
        st = shadow.group_stats(-100)
        self.assertEqual(st.signals, 2)
        self.assertEqual(st.retracted, 1)  # superseded counted as not counted toward score
        self.assertEqual(st.open, 1)
        # Re-delivery of the same edited event is deduped.
        r2 = await pipe.handle_message(msg(edited, message_id=5, edited_at=T0 + 2000), edited=True)
        self.assertEqual(r2["action"], "ignored")
        self.assertEqual(len(sent), 2)

    async def test_edit_with_same_levels_is_ignored(self):
        pipe, shadow, sent = make_pipeline()
        await pipe.handle_message(msg(GOOD, message_id=5))
        r = await pipe.handle_message(msg(GOOD + "\nEdited typo", message_id=5, edited_at=T0 + 2000), edited=True)
        self.assertEqual(r["action"], "ignored")
        self.assertEqual(len(sent), 1)
        self.assertEqual(len(shadow.signals), 1)

    async def test_edit_to_non_call_or_invalid_retracts(self):
        pipe, shadow, sent = make_pipeline()
        await pipe.handle_message(msg(GOOD, message_id=5))
        r = await pipe.handle_message(msg("sorry everyone, disregard this call", message_id=5, edited_at=T0 + 3000), edited=True)
        self.assertEqual(r["action"], "retracted")
        self.assertEqual(shadow.signals["telegram:-100:5"].status, "retracted")
        self.assertEqual(shadow.group_stats(-100).resolved, 0)
        self.assertEqual(len(sent), 1)

    async def test_edit_of_rejected_call_into_valid_call_is_sent(self):
        pipe, shadow, sent = make_pipeline()
        bad = "BTC/USDT LONG Entry: 100 Stop: 90 TP: 110"
        r1 = await pipe.handle_message(msg(bad, message_id=6))
        self.assertEqual(r1["action"], "rejected")
        good = "BTC/USDT LONG Entry: 100 Stop: 90 TP: 130"
        r2 = await pipe.handle_message(msg(good, message_id=6, edited_at=T0 + 4000), edited=True)
        self.assertEqual(r2["action"], "sent")
        self.assertEqual(r2["id"], "telegram:-100:6:e1700000004000")
        self.assertEqual(len(sent), 1)

    async def test_edit_revising_a_rejected_edit_still_produces_id(self):
        pipe, shadow, sent = make_pipeline()
        await pipe.handle_message(msg(GOOD, message_id=7))
        edited1 = GOOD.replace("67,500", "68,500")
        await pipe.handle_message(msg(edited1, message_id=7, edited_at=T0 + 2000), edited=True)
        edited2 = edited1.replace("72,000", "75,000")
        r = await pipe.handle_message(msg(edited2, message_id=7, edited_at=T0 + 5000), edited=True)
        self.assertEqual(r["action"], "sent")
        self.assertEqual(r["id"], "telegram:-100:7:e1700000005000")
        self.assertEqual(shadow.signals["telegram:-100:7:e1700000002000"].status, "superseded")
        self.assertEqual(shadow.signals["telegram:-100:7:e1700000005000"].status, "open")
        self.assertEqual(len(sent), 3)

    async def test_delete_retracts_open_signal(self):
        pipe, shadow, sent = make_pipeline()
        await pipe.handle_message(msg(GOOD, chat_id=-100, message_id=5))
        r = await pipe.handle_delete(-100, 5, now=T0 + 9000)
        self.assertEqual(r["action"], "deleted")
        self.assertEqual(r["retracted"], ["telegram:-100:5"])
        self.assertEqual(shadow.signals["telegram:-100:5"].status, "retracted")
        self.assertEqual(shadow.resolve_price("telegram:-100:5", Decimal("70000"), Decimal("60000"), T0 + 10000).status, "retracted")
        self.assertEqual(shadow.group_stats(-100).resolved, 0)

    async def test_delete_event_without_chat_id_retracts_matching_open_signal(self):
        pipe, shadow, sent = make_pipeline()
        await pipe.handle_message(msg(GOOD, chat_id=-100, message_id=5))
        event = SimpleNamespace(chat_id=None, deleted_ids=[5])
        await pipe.handle_deleted_event(event)
        self.assertEqual(shadow.signals["telegram:-100:5"].status, "retracted")

    async def test_edit_event_supersedes_and_delete_event_known_chat(self):
        pipe, shadow, sent = make_pipeline()
        pipe.last_seen_ms = 0
        dt = datetime.fromtimestamp(T0 / 1000, tz=timezone.utc)
        ev = SimpleNamespace(
            chat_id=-100,
            message=SimpleNamespace(id=8, message=GOOD, date=dt, edit_date=None),
        )
        r = await pipe.handle_event(ev, edited=False)
        self.assertEqual(r["action"], "sent")
        self.assertEqual(r["id"], "telegram:-100:8")
        dt2 = datetime.fromtimestamp((T0 + 1000) / 1000, tz=timezone.utc)
        ev2 = SimpleNamespace(
            chat_id=-100,
            message=SimpleNamespace(id=8, message=GOOD.replace("67,500", "69,000"), date=dt, edit_date=dt2),
        )
        r2 = await pipe.handle_event(ev2, edited=True)
        self.assertEqual(r2["action"], "sent")
        self.assertEqual(r2["id"], "telegram:-100:8:e1700000001000")
        r3 = await pipe.handle_deleted_event(SimpleNamespace(chat_id=-100, deleted_ids=[8]))
        self.assertEqual(r3[0]["action"], "deleted")
        self.assertEqual(shadow.signals["telegram:-100:8:e1700000001000"].status, "retracted")

    async def test_engine_error_keeps_shadow_signal_and_reports_retryable_payload(self):
        pipe, shadow, sent = make_pipeline()

        def failing(url, secret, payload):
            sent.append((url, secret, payload))
            from poster import PosterError

            raise PosterError("engine down")

        pipe.poster.client = EngineClient(base_url="http://127.0.0.1:8787", secret="sec", transport=failing)
        res = await pipe.handle_message(msg(GOOD, message_id=9))
        self.assertEqual(res["action"], "engine_error")
        self.assertEqual(res["payload"]["id"], "telegram:-100:9")
        self.assertIn("telegram:-100:9", shadow.signals)
        self.assertEqual(shadow.signals["telegram:-100:9"].status, "open")


class ConcurrencyTests(unittest.IsolatedAsyncioTestCase):
    async def test_fetch_concurrently_runs_groups_in_parallel_and_isolates_errors(self):
        async def fetch(item):
            await asyncio.sleep(0.05)
            if item == "bad":
                raise RuntimeError("private group unavailable")
            return f"ok-{item}"

        items = list(range(48)) + ["bad"]
        start = time.monotonic()
        results = await fetch_concurrently(fetch, items, concurrency=8)
        elapsed = time.monotonic() - start
        self.assertEqual(len(results), 49)
        # Serial 49 * 50ms = 2.45s; bounded-concurrency 8 runs in about 7*50ms.
        self.assertLess(elapsed, 1.2)
        errors = [r for r in results if r[2] is not None]
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0][0], "bad")
        ok = [r[1] for r in results if r[2] is None]
        self.assertEqual(len(ok), 48)
        self.assertIn("ok-0", ok)

    async def test_catch_up_processes_groups_concurrently_oldest_first_and_dedupes_copies(self):
        dt = lambda ms: datetime.fromtimestamp(ms / 1000, tz=timezone.utc)

        class FakeClient:
            def __init__(self):
                self.calls = []

            async def iter_messages(self, chat_id, limit=100):
                self.calls.append(chat_id)
                if chat_id == -200:
                    yield SimpleNamespace(id=2, message=GOOD, date=dt(T0 + 1000), edit_date=None)
                elif chat_id == -100:
                    yield SimpleNamespace(id=1, message=GOOD, date=dt(T0), edit_date=None)
                elif chat_id == -300:
                    yield SimpleNamespace(id=3, message="BTC/USDT LONG Entry: 100 Stop: 105 TP: 130", date=dt(T0 + 2000), edit_date=None)

        pipe, shadow, sent = make_pipeline()
        client = FakeClient()
        groups = [{"id": -100}, {"id": -200}, {"id": -300}, {"id": -400, "enabled": False}]
        rep = await catch_up_groups(client, pipe, groups, since_ms=T0 - 1000)
        self.assertEqual(rep["groups"], 3)
        self.assertNotIn(-400, client.calls)
        self.assertEqual(rep["messages"], 3)
        actions = [(o["action"], o.get("id") or o.get("reason")) for o in rep["outcomes"]]
        # -100 msg1 processed first -> sent; -200 msg2 copy -> duplicate_copy; -300 bad levels -> rejected
        self.assertEqual(actions[0], ("sent", "telegram:-100:1"))
        self.assertEqual(actions[1][0], "duplicate_copy")
        self.assertEqual(actions[2][0], "rejected")
        self.assertEqual(len(sent), 1)
        self.assertEqual(len(shadow.signals), 1)

    async def test_catch_up_skips_messages_before_since(self):
        class FakeClient:
            async def iter_messages(self, chat_id, limit=100):
                yield SimpleNamespace(id=1, message=GOOD, date=datetime.fromtimestamp(1000, tz=timezone.utc), edit_date=None)

        pipe, shadow, sent = make_pipeline()
        rep = await catch_up_groups(FakeClient(), pipe, [{"id": -100}], since_ms=T0)
        self.assertEqual(rep["messages"], 0)

    async def test_register_handlers_wires_new_edit_delete_events(self):
        registered = {}

        class Marker:
            def __init__(self, kind):
                self.kind = kind

            def __call__(self, *a, **k):
                return lambda fn: fn

        class FakeEvents:
            NewMessage = staticmethod(lambda **kw: Marker("new"))
            MessageEdited = staticmethod(lambda **kw: Marker("edit"))
            MessageDeleted = staticmethod(lambda **kw: Marker("delete"))

        class FakeClient:
            def on(self, marker):
                def deco(fn):
                    registered[marker.kind] = (fn, marker)
                    return fn

                return deco

        pipe, shadow, sent = make_pipeline()
        client = FakeClient()
        register_handlers(client, pipe, [{"id": -100}], events_module=FakeEvents)
        self.assertEqual(set(registered), {"new", "edit", "delete"})
        dt = datetime.fromtimestamp(T0 / 1000, tz=timezone.utc)
        ev = SimpleNamespace(chat_id=-100, message=SimpleNamespace(id=11, message=GOOD, date=dt, edit_date=None))
        fn, marker = registered["new"]
        self.assertEqual(marker.kind, "new")
        res = await fn(ev)
        self.assertIsNone(res)
        self.assertEqual(len(sent), 1)

    def test_message_to_dict(self):
        dt = datetime.fromtimestamp(T0 / 1000, tz=timezone.utc)
        m = SimpleNamespace(id=4, message="hi", date=dt, edit_date=None)
        d = message_to_dict(m, -100)
        self.assertEqual(d["chat_id"], -100)
        self.assertEqual(d["message_id"], 4)
        self.assertEqual(d["text"], "hi")
        self.assertEqual(d["posted_at"], T0)
        self.assertIsNone(d["edited_at"])


if __name__ == "__main__":
    unittest.main()


class HubReportTests(unittest.IsolatedAsyncioTestCase):
    def make_hub_pipeline(self, transport=None, reject_path=None):
        from poster import HubClient
        from rejects import RejectLog

        records = []

        def default_transport(url, record):
            records.append((url, record))
            return {"ok": True, "accepted": True}

        hub = HubClient(base_url="http://127.0.0.1:3000", transport=transport or default_transport)
        pipe, shadow, sent = make_pipeline()
        rejects = RejectLog(reject_path)
        pipe.hub_client = hub
        pipe.reject_log = rejects
        return pipe, shadow, sent, records, rejects

    async def test_tradeable_call_is_reported_to_hub_once(self):
        pipe, shadow, sent, records, _ = self.make_hub_pipeline()
        res = await pipe.handle_message(msg(GOOD))
        self.assertEqual(res["action"], "sent")
        await pipe.flush_reports()
        self.assertEqual(len(sent), 1, "engine still receives the signal")
        self.assertEqual(len(records), 1)
        url, rec = records[0]
        self.assertTrue(url.endswith("/api/hub/publish"))
        self.assertEqual(rec["id"], "telegram:-100:1")
        self.assertEqual(rec["type"], "signal")
        self.assertEqual(rec["source"], "telegram:-100")
        self.assertEqual(rec["symbol"], "BTCUSDT")
        self.assertEqual(rec["side"], "long")
        self.assertEqual(rec["price"], "65200")
        self.assertTrue(rec["reasons"])
        # Re-delivery is deduped and does not report again.
        await pipe.handle_message(msg(GOOD))
        await pipe.flush_reports()
        self.assertEqual(len(records), 1)

    async def test_rejected_call_is_logged_in_review_list_not_reported(self):
        import tempfile, os
        from rejects import RejectLog
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "rejects.jsonl")
            pipe, shadow, sent, records, rejects = self.make_hub_pipeline(reject_path=path)
            bad = "BTC/USDT LONG Entry: 100 Stop: 105 TP: 130"
            res = await pipe.handle_message(msg(bad, message_id=42))
            self.assertEqual(res["action"], "rejected")
            await pipe.flush_reports()
            self.assertEqual(records, [])
            self.assertEqual(len(rejects.rows), 1)
            row = rejects.rows[0]
            self.assertEqual(row["reason"], "stop_wrong_side")
            self.assertEqual(row["pair"], "BTC/USDT")
            self.assertEqual(row["message_id"], 42)
            self.assertIn("stop", row["checks"])
            # persisted and readable across restart
            loaded = RejectLog(path)
            self.assertEqual(loaded.rows[0]["reason"], "stop_wrong_side")
            # chatter is not a rejected call
            await pipe.handle_message(msg("Good morning everyone!", message_id=43))
            self.assertEqual(len(rejects.rows), 1)

    async def test_hub_report_does_not_block_listener_and_retries(self):
        import threading, time
        from poster import HubClient
        from rejects import RejectLog

        gate_event = threading.Event()
        attempts = []
        records = []

        def transport(url, record):
            attempts.append(record["id"])
            if len(attempts) == 1:
                raise RuntimeError("hub down")
            gate_event.wait(timeout=1.0)
            records.append(record)
            return {"ok": True}

        hub = HubClient(base_url="http://127.0.0.1:3000", transport=transport)
        pipe, shadow, sent = make_pipeline()
        pipe.hub_client = hub
        pipe.reject_log = RejectLog(None)
        t0 = time.monotonic()
        res = await pipe.handle_message(msg(GOOD))
        elapsed = time.monotonic() - t0
        self.assertEqual(res["action"], "sent")
        self.assertLess(elapsed, 0.2, "listener handle_message must not wait for the hub")
        gate_event.set()
        await pipe.flush_reports()
        self.assertEqual(len(records), 1)
        self.assertGreaterEqual(len(attempts), 2)
