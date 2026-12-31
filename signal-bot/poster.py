"""Send gated Telegram signals to the Rust engine over localhost HTTP.

Every price is serialized as a string (the engine contract). The shared
secret travels in `X-Nexus-Secret`; it is never logged or written to disk.
The engine URL must be loopback.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from decimal import Decimal
from typing import Callable, Dict, Optional

from gate import GateResult, tradeable
from parser import ParsedSignal

DEFAULT_ENGINE_URL = "http://127.0.0.1:8787"
DEFAULT_HUB_URL = "http://127.0.0.1:3000"
DEFAULT_TTL_MS = 15 * 60 * 1000  # Telegram calls go stale quickly
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


class PosterError(RuntimeError):
    def __init__(self, message: str, status: Optional[int] = None, body: Optional[str] = None):
        super().__init__(message)
        self.status = status
        self.body = body


def dec_str(d: Decimal) -> str:
    """Canonical decimal string (no exponent, no trailing zeros)."""
    return format(d.normalize(), "f")


def engine_symbol(pair: str, venue: str) -> str:
    p = pair.upper()
    if venue in ("binance-perp", "binance"):
        return p.replace("/", "").replace("-", "").replace("_", "")
    if venue == "oanda":
        return p.replace("/", "_")
    return p


def signal_source(chat_id) -> str:
    return f"telegram:{chat_id}"


def signal_id(chat_id, message_id, revision: int = 0, edit_ms: Optional[int] = None) -> str:
    """Deterministic id: source + message id (+ edit timestamp for an edited call)."""
    base = f"telegram:{chat_id}:{message_id}"
    if edit_ms is not None:
        return f"{base}:e{int(edit_ms)}"
    if revision > 0:
        return f"{base}:r{revision}"
    return base


def build_signal(
    parsed: ParsedSignal,
    gate: GateResult,
    *,
    venue: str = "binance-perp",
    revision: int = 0,
    edit_ms: Optional[int] = None,
    now_ms: int = 0,
    ttl_ms: int = DEFAULT_TTL_MS,
) -> Dict:
    """Build the engine Signal JSON with string prices."""
    if not gate.ok:
        raise ValueError(f"cannot build signal from rejected gate: {gate.reason}")
    chat_id = parsed.chat_id
    msg_id = parsed.message_id
    created_at = parsed.posted_at if parsed.posted_at else now_ms
    return {
        "id": signal_id(chat_id, msg_id, revision, edit_ms),
        "source": signal_source(chat_id),
        "venue": venue,
        "symbol": engine_symbol(parsed.pair, venue),
        "side": "LONG" if gate.side == "long" else "SHORT",
        "entry": {"type": "limit", "price": dec_str(gate.entry_limit)},
        "stop": dec_str(gate.stop),
        "take_profit": dec_str(gate.take_profit),
        "created_at": int(created_at),
        "expires_at": int(created_at + ttl_ms),
    }


def check_loopback(url: str) -> str:
    u = urllib.parse.urlparse(url)
    host = (u.hostname or "").lower()
    if u.scheme != "http" or host not in LOOPBACK_HOSTS:
        raise ValueError(f"URL must be http loopback, got {url!r}")
    return url.rstrip("/")


def build_hub_record(
    parsed: ParsedSignal,
    gate: GateResult,
    *,
    sig_id: str,
    now_ms: int = 0,
    ttl_ms: int = DEFAULT_TTL_MS,
) -> Dict:
    """Build the signal-hub record for a gated Telegram call."""
    if not gate.ok:
        raise ValueError(f"cannot report rejected gate to hub: {gate.reason}")
    pair = (parsed.pair or "").upper()
    symbol = pair.replace("/", "").replace("-", "").replace("_", "")
    reasons = [
        f"Telegram {gate.side} call @ {dec_str(gate.entry_limit)}",
        f"Stop {dec_str(gate.stop)} · Target {dec_str(gate.take_profit)}",
    ]
    if len(gate.targets) > 1:
        reasons.append("Targets " + " / ".join(dec_str(t) for t in gate.targets))
    if gate.risk_reward is not None:
        label = "TP1" if len(gate.targets) > 1 else "TP"
        reasons.append(f"Reward/risk to {label} {gate.risk_reward:.2f} (target sent)")
    hub_id = sig_id if str(sig_id).startswith("telegram:") else f"telegram:{sig_id}"
    return {
        "id": hub_id,
        "type": "signal",
        "source": signal_source(parsed.chat_id) if parsed.chat_id is not None else "telegram",
        "sourceLabel": f"Telegram call · {pair}",
        "symbol": symbol,
        "side": gate.side,
        "timeframe": parsed.timeframe or "",
        "price": dec_str(gate.entry_limit),
        "reasons": reasons,
        "createdAt": int(now_ms),
        "expiresAt": int(now_ms + ttl_ms),
        # Optional levels let the agent outcome tracker grade this source later.
        "setup": "call",
        "entry": dec_str(gate.entry_limit),
        "entryType": "limit",
        "stop": dec_str(gate.stop),
        "targets": [dec_str(t) for t in gate.targets],
        # The engine order is a single take-profit at the nearest target.
        "exitPlan": "single",
        "takeProfit": dec_str(gate.take_profit),
    }


class HubError(RuntimeError):
    pass


def _default_hub_transport(url: str, payload: Dict, timeout: float = 5.0) -> Dict:
    data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Nexus-Settings": "1",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", "replace")
            return json.loads(body) if body else {}
    except urllib.error.HTTPError as e:
        body = ""
        try:
            body = e.read().decode("utf-8", "replace")
        except Exception:
            pass
        finally:
            try:
                e.close()
            except Exception:
                pass
        raise HubError(f"hub HTTP {e.code}: {body[:200]}") from e
    except urllib.error.URLError as e:
        raise HubError(f"hub unreachable: {e.reason}") from e


class HubClient:
    """Report gated Telegram calls to the local NEXUS signal hub."""

    def __init__(
        self,
        base_url: str = DEFAULT_HUB_URL,
        transport: Optional[Callable[[str, Dict], Dict]] = None,
        timeout: float = 5.0,
    ):
        self.base_url = check_loopback(base_url)
        self.timeout = timeout
        self._transport = transport

    def report(self, record: Dict) -> Dict:
        url = f"{self.base_url}/api/hub/publish"
        if self._transport is not None:
            return self._transport(url, record)
        return _default_hub_transport(url, record, self.timeout)


def _default_transport(url: str, secret: str, payload: Dict, timeout: float = 5.0) -> Dict:
    data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Nexus-Secret": secret,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", "replace")
            return json.loads(body) if body else {}
    except urllib.error.HTTPError as e:
        body = ""
        try:
            body = e.read().decode("utf-8", "replace")
        except Exception:
            pass
        finally:
            try:
                e.close()
            except Exception:
                pass
        raise PosterError(f"engine HTTP {e.code}: {body[:200]}", status=e.code, body=body) from e
    except urllib.error.URLError as e:
        raise PosterError(f"engine unreachable: {e.reason}") from e


class EngineClient:
    def __init__(
        self,
        base_url: str = DEFAULT_ENGINE_URL,
        secret: str = "",
        transport: Optional[Callable[[str, str, Dict], Dict]] = None,
        timeout: float = 5.0,
    ):
        self.base_url = check_loopback(base_url)
        self.secret = secret
        self.timeout = timeout
        self._transport = transport

    def post_signal(self, signal: Dict) -> Dict:
        return self._post("/signals", signal)

    def approve(self, trade_id: str) -> Dict:
        return self._post(f"/approve/{urllib.parse.quote(trade_id, safe='')}", {})

    def kill(self, reason: str) -> Dict:
        return self._post("/kill", {"reason": reason})

    def _post(self, path: str, payload: Dict) -> Dict:
        url = f"{self.base_url}{path}"
        if self._transport is not None:
            return self._transport(url, self.secret, payload)
        return _default_transport(url, self.secret, payload, self.timeout)


class TelegramPoster:
    """Gate + send. A rejected gate never touches the network."""

    def __init__(
        self,
        client: EngineClient,
        *,
        venue: str = "binance-perp",
        ttl_ms: int = DEFAULT_TTL_MS,
        now_fn: Optional[Callable[[], int]] = None,
        gate_fn: Callable[[ParsedSignal], GateResult] = tradeable,
    ):
        self.client = client
        self.venue = venue
        self.ttl_ms = ttl_ms
        self.now_fn = now_fn or (lambda: 0)
        self.gate_fn = gate_fn

    def submit(self, parsed: ParsedSignal, revision: int = 0, edit_ms: Optional[int] = None) -> Dict:
        gate = self.gate_fn(parsed)
        if not gate.ok:
            return {"sent": False, "reason": gate.reason, "gate": gate}
        payload = build_signal(
            parsed,
            gate,
            venue=self.venue,
            revision=revision,
            edit_ms=edit_ms,
            now_ms=self.now_fn(),
            ttl_ms=self.ttl_ms,
        )
        try:
            response = self.client.post_signal(payload)
        except PosterError as e:
            # Caller may retry with the same deterministic id; the engine dedupes.
            return {"sent": False, "reason": "engine_error", "error": str(e), "payload": payload, "gate": gate}
        return {"sent": True, "reason": "ok", "payload": payload, "response": response, "gate": gate}
