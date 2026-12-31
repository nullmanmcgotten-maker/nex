import json
import os
import sys
import threading
import unittest
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from gate import tradeable  # noqa: E402
from parser import parse_message  # noqa: E402
from poster import (  # noqa: E402
    EngineClient,
    HubClient,
    PosterError,
    TelegramPoster,
    build_hub_record,
    build_signal,
    check_loopback,
    engine_symbol,
    signal_id,
)

FULL = """BTC/USDT LONG
Entry Zone: 65,000 - 65,200
TP1: 67,500
TP2: 72,000
Stop Loss: 64,000
"""


def parsed(text=FULL, chat_id=-100123, message_id=7, posted_at=1766793600000, edited_at=None):
    return parse_message(text, message_id=message_id, chat_id=chat_id, posted_at=posted_at, edited_at=edited_at)


class RecordingClient(EngineClient):
    def __init__(self, response=None, error=None):
        super().__init__(base_url="http://127.0.0.1:8787", secret="s3cret")
        self.calls = []
        self.response = response if response is not None else {"id": "x", "status": "SHADOW"}
        self.error = error

    def post_signal(self, signal):
        self.calls.append(signal)
        if self.error:
            raise self.error
        return self.response


class PosterTests(unittest.TestCase):
    def test_build_signal_uses_string_prices_and_engine_contract(self):
        p = parsed()
        g = tradeable(p)
        self.assertTrue(g.ok, g.reason)
        sig = build_signal(p, g, venue="binance-perp", now_ms=999)
        self.assertEqual(sig["id"], "telegram:-100123:7")
        self.assertEqual(sig["source"], "telegram:-100123")
        self.assertEqual(sig["venue"], "binance-perp")
        self.assertEqual(sig["symbol"], "BTCUSDT")
        self.assertEqual(sig["side"], "LONG")
        self.assertEqual(sig["entry"], {"type": "limit", "price": "65200"})
        self.assertEqual(sig["stop"], "64000")
        self.assertEqual(sig["take_profit"], "67500")
        self.assertEqual(sig["created_at"], 1766793600000)
        self.assertEqual(sig["expires_at"], 1766793600000 + 15 * 60 * 1000)
        for k in ("stop", "take_profit"):
            self.assertIsInstance(sig[k], str)
        self.assertIsInstance(sig["entry"]["price"], str)
        json.dumps(sig)  # serializable

    def test_short_signal_and_venue_symbol_mapping(self):
        p = parsed(
            "EUR/USD SHORT Entry: 1.1000 Stop: 1.1050 TP1: 1.0900",
            chat_id=-1009,
            message_id=3,
            posted_at=1000,
        )
        g = tradeable(p)
        self.assertTrue(g.ok, g.reason)
        sig = build_signal(p, g, venue="oanda", now_ms=5000)
        self.assertEqual(sig["symbol"], "EUR_USD")
        self.assertEqual(sig["side"], "SHORT")
        self.assertEqual(sig["entry"], {"type": "limit", "price": "1.1"})
        self.assertEqual(sig["stop"], "1.105")
        self.assertEqual(sig["take_profit"], "1.09")
        self.assertEqual(engine_symbol("BTC/USDT", "binance-perp"), "BTCUSDT")
        self.assertEqual(engine_symbol("eth/usdt", "binance-perp"), "ETHUSDT")

    def test_edited_signal_id_is_deterministic(self):
        self.assertEqual(signal_id(-100, 5), "telegram:-100:5")
        self.assertEqual(signal_id(-100, 5, edit_ms=2000), "telegram:-100:5:e2000")
        p = parsed(edited_at=2000)
        g = tradeable(p)
        sig = build_signal(p, g, edit_ms=2000, now_ms=999)
        self.assertEqual(sig["id"], "telegram:-100123:7:e2000")
        self.assertEqual(build_signal(p, g, edit_ms=2000, now_ms=1)["id"], sig["id"])

    def test_rejected_gate_never_hits_the_network(self):
        client = RecordingClient()
        poster = TelegramPoster(client, now_fn=lambda: 5000)
        p = parsed("BTC/USDT LONG Entry: 100 Stop: 105 TP1: 130", message_id=8)
        res = poster.submit(p)
        self.assertFalse(res["sent"])
        self.assertEqual(res["reason"], "stop_wrong_side")
        self.assertEqual(client.calls, [])

    def test_submit_posts_gated_signal_with_secret(self):
        client = RecordingClient()
        poster = TelegramPoster(client, now_fn=lambda: 5000)
        res = poster.submit(parsed())
        self.assertTrue(res["sent"])
        self.assertEqual(len(client.calls), 1)
        self.assertEqual(client.secret, "s3cret")
        self.assertEqual(client.calls[0]["id"], "telegram:-100123:7")

    def test_engine_error_is_reported_with_payload_for_idempotent_retry(self):
        client = RecordingClient(error=PosterError("boom", status=503))
        poster = TelegramPoster(client, now_fn=lambda: 5000)
        res = poster.submit(parsed())
        self.assertFalse(res["sent"])
        self.assertEqual(res["reason"], "engine_error")
        self.assertIn("payload", res)
        self.assertEqual(res["payload"]["id"], "telegram:-100123:7")

    def test_loopback_enforcement(self):
        self.assertEqual(check_loopback("http://127.0.0.1:8787/"), "http://127.0.0.1:8787")
        self.assertEqual(check_loopback("http://localhost:8787"), "http://localhost:8787")
        with self.assertRaises(ValueError):
            EngineClient(base_url="http://192.168.1.5:8787", secret="x")
        with self.assertRaises(ValueError):
            EngineClient(base_url="https://example.com", secret="x")
        with self.assertRaises(ValueError):
            check_loopback("http://127.0.0.1.evil.com:8787")

    def test_http_transport_sends_json_and_secret_header(self):
        seen = {}

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length).decode()
                seen["path"] = self.path
                seen["secret"] = self.headers.get("X-Nexus-Secret")
                seen["ctype"] = self.headers.get("Content-Type")
                seen["body"] = json.loads(body)
                if self.path == "/signals" and seen["body"].get("id") == "bad":
                    self.send_response(400)
                    self.end_headers()
                    self.wfile.write(b'{"error":"bad request"}')
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"id": seen["body"].get("id"), "status": "SHADOW", "duplicate": False}).encode())

            def log_message(self, *args):
                return

        srv = HTTPServer(("127.0.0.1", 0), Handler)
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            port = srv.server_address[1]
            client = EngineClient(base_url=f"http://127.0.0.1:{port}", secret="topsecret", timeout=3)
            poster = TelegramPoster(client, now_fn=lambda: 1)
            res = poster.submit(parsed())
            self.assertTrue(res["sent"])
            self.assertEqual(res["response"]["status"], "SHADOW")
            self.assertEqual(seen["path"], "/signals")
            self.assertEqual(seen["secret"], "topsecret")
            self.assertEqual(seen["ctype"], "application/json")
            self.assertEqual(seen["body"]["id"], "telegram:-100123:7")
            self.assertEqual(seen["body"]["stop"], "64000")
            self.assertIsInstance(seen["body"]["stop"], str)
            self.assertNotIn("s3cret", json.dumps(seen["body"]))

            with self.assertRaises(PosterError) as ctx:
                client.post_signal({"id": "bad"})
            self.assertEqual(ctx.exception.status, 400)
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()


class HubClientTests(unittest.TestCase):
    def test_build_hub_record_uses_gated_values_and_hub_contract(self):
        p = parsed()
        g = tradeable(p)
        rec = build_hub_record(p, g, sig_id="telegram:-100123:7", now_ms=5000, ttl_ms=1000)
        self.assertEqual(rec["id"], "telegram:-100123:7")
        self.assertEqual(rec["type"], "signal")
        self.assertEqual(rec["source"], "telegram:-100123")
        self.assertEqual(rec["symbol"], "BTCUSDT")
        self.assertEqual(rec["side"], "long")
        self.assertEqual(rec["price"], "65200")
        self.assertEqual(rec["expiresAt"], 6000)
        self.assertTrue(any("Stop 64000" in r for r in rec["reasons"]))
        # Gate judges the target actually sent (TP1 67500 vs entry 65200 / stop 64000).
        self.assertTrue(any("Reward/risk to TP1" in r and "target sent" in r for r in rec["reasons"]))
        self.assertEqual(rec["setup"], "call")
        self.assertEqual(rec["entry"], "65200")
        self.assertEqual(rec["entryType"], "limit")
        self.assertEqual(rec["exitPlan"], "single")
        self.assertEqual(rec["takeProfit"], "67500")
        self.assertEqual(rec["stop"], "64000")
        self.assertEqual(rec["targets"], ["67500", "72000"])
        with self.assertRaises(ValueError):
            build_hub_record(p, tradeable(parse_message("BTC/USDT LONG Entry: 100 Stop: 105 TP: 130")), sig_id="x")

    def test_hub_client_posts_to_loopback_hub(self):
        seen = {}
        def transport(url, record):
            seen["url"] = url
            seen["record"] = record
            return {"ok": True, "accepted": True}
        hub = HubClient(base_url="http://127.0.0.1:3000/", transport=transport)
        self.assertEqual(hub.base_url, "http://127.0.0.1:3000")
        hub.report({"id": "x"})
        self.assertEqual(seen["url"], "http://127.0.0.1:3000/api/hub/publish")
        self.assertEqual(seen["record"]["id"], "x")
        with self.assertRaises(ValueError):
            HubClient(base_url="http://example.com")
