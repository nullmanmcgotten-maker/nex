"""Shadow outcome tracking and per-group scorecards for Telegram signals.

Telegram starts in Shadow: every tradeable call is tracked against price
outcomes with no money involved. Group scores come only from each group's own
tracked results (never from another group's claims). Consensus across groups
is reported as a score only and is never a substitute for the hard gate.
"""

from __future__ import annotations

import json
import os
import tempfile
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Dict, List, Optional


DEFAULT_COST_R = Decimal("0.05")  # fees + slippage charged to every resolved trade, in R


def _dec(v) -> Optional[Decimal]:
    if v is None or v == "":
        return None
    if isinstance(v, Decimal):
        return v
    return Decimal(str(v))


def _s(v: Optional[Decimal]) -> Optional[str]:
    return None if v is None else format(v.normalize(), "f")


@dataclass
class ShadowSignal:
    id: str
    chat_id: str
    pair: str
    side: str
    entry: Decimal
    stop: Decimal
    targets: List[Decimal]
    rr: Decimal
    opened_at: int
    status: str = "open"  # open | tp | stop | expired | retracted | superseded
    resolved_at: Optional[int] = None
    result_r: Optional[Decimal] = None
    reason: Optional[str] = None

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "chat_id": self.chat_id,
            "pair": self.pair,
            "side": self.side,
            "entry": _s(self.entry),
            "stop": _s(self.stop),
            "targets": [_s(t) for t in self.targets],
            "rr": _s(self.rr),
            "opened_at": self.opened_at,
            "status": self.status,
            "resolved_at": self.resolved_at,
            "result_r": _s(self.result_r),
            "reason": self.reason,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "ShadowSignal":
        return cls(
            id=d["id"],
            chat_id=str(d["chat_id"]),
            pair=d["pair"],
            side=d["side"],
            entry=Decimal(d["entry"]),
            stop=Decimal(d["stop"]),
            targets=[Decimal(x) for x in d.get("targets", [])],
            rr=Decimal(d["rr"]),
            opened_at=int(d["opened_at"]),
            status=d.get("status", "open"),
            resolved_at=d.get("resolved_at"),
            result_r=_dec(d.get("result_r")),
            reason=d.get("reason"),
        )


@dataclass
class GroupStats:
    chat_id: str
    signals: int = 0
    resolved: int = 0
    open: int = 0
    wins: int = 0
    losses: int = 0
    retracted: int = 0
    expired: int = 0
    gross_r: Decimal = Decimal("0")
    total_r: Decimal = Decimal("0")

    @property
    def win_rate(self) -> Optional[Decimal]:
        if self.resolved == 0:
            return None
        return (Decimal(self.wins) / Decimal(self.resolved)) * Decimal("100")

    @property
    def avg_r(self) -> Optional[Decimal]:
        if self.resolved == 0:
            return None
        return self.total_r / Decimal(self.resolved)

    def to_dict(self) -> dict:
        return {
            "chat_id": self.chat_id,
            "signals": self.signals,
            "resolved": self.resolved,
            "open": self.open,
            "wins": self.wins,
            "losses": self.losses,
            "retracted": self.retracted,
            "expired": self.expired,
            "win_rate": None if self.win_rate is None else float(self.win_rate),
            "total_r": float(self.total_r),
            "avg_r": None if self.avg_r is None else float(self.avg_r),
        }


@dataclass
class Consensus:
    """Cross-group agreement. Reported as a score only; never an entry gate."""

    pair: str
    side: str
    groups: int
    chat_ids: List[str] = field(default_factory=list)
    weighted_score: float = 0.0
    signal_ids: List[str] = field(default_factory=list)


class ShadowBook:
    def __init__(self, path: Optional[str] = None, cost_r: Decimal = DEFAULT_COST_R):
        self.path = path
        self.cost_r = cost_r
        self.signals: Dict[str, ShadowSignal] = {}
        self.seen_fingerprints: Dict[str, dict] = {}
        if path and os.path.exists(path):
            self.load()

    # ---------- persistence ----------
    def load(self) -> None:
        if not self.path or not os.path.exists(self.path):
            return
        with open(self.path, "r", encoding="utf-8") as f:
            data = json.load(f)
        self.signals = {}
        for d in data.get("signals", []):
            sig = ShadowSignal.from_dict(d)
            self.signals[sig.id] = sig
        self.seen_fingerprints = data.get("seen_fingerprints", {})

    def save(self) -> None:
        if not self.path:
            return
        os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
        data = {
            "version": 1,
            "signals": [s.to_dict() for s in self.signals.values()],
            "seen_fingerprints": self.seen_fingerprints,
        }
        fd, tmp = tempfile.mkstemp(prefix=".shadow-", dir=os.path.dirname(os.path.abspath(self.path)))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=1, sort_keys=True)
            os.replace(tmp, self.path)
            try:
                os.chmod(self.path, 0o600)
            except OSError:
                pass
        finally:
            if os.path.exists(tmp):
                try:
                    os.unlink(tmp)
                except OSError:
                    pass

    # ---------- tracking ----------
    def record(
        self,
        signal_id: str,
        chat_id: str | int,
        pair: str,
        side: str,
        entry: Decimal,
        stop: Decimal,
        targets: List[Decimal],
        now_ms: int,
    ) -> ShadowSignal:
        if signal_id in self.signals:
            return self.signals[signal_id]
        entry_d = Decimal(entry)
        stop_d = Decimal(stop)
        target_list = [Decimal(t) for t in targets]
        tp0 = target_list[0]
        risk = abs(entry_d - stop_d)
        rr = (abs(tp0 - entry_d) / risk) if risk > 0 else Decimal("0")
        sig = ShadowSignal(
            id=signal_id,
            chat_id=str(chat_id),
            pair=pair,
            side=side,
            entry=entry_d,
            stop=stop_d,
            targets=target_list,
            rr=rr,
            opened_at=now_ms,
        )
        self.signals[signal_id] = sig
        return sig

    def supersede(self, old_id: str, reason: str, now_ms: int) -> None:
        sig = self.signals.get(old_id)
        if sig and sig.status == "open":
            sig.status = "superseded"
            sig.resolved_at = now_ms
            sig.reason = reason

    def retract(self, signal_id: str, reason: str, now_ms: int) -> Optional[ShadowSignal]:
        """Edit made a call invalid, or the message was deleted."""
        sig = self.signals.get(signal_id)
        if sig is None:
            return None
        if sig.status == "open":
            sig.status = "retracted"
            sig.resolved_at = now_ms
            sig.reason = reason
        return sig

    def expire_stale(self, now_ms: int, max_age_ms: int) -> List[ShadowSignal]:
        expired = []
        for sig in self.signals.values():
            if sig.status == "open" and now_ms - sig.opened_at > max_age_ms:
                sig.status = "expired"
                sig.resolved_at = now_ms
                sig.reason = "entry_not_touched_before_expiry"
                expired.append(sig)
        return expired

    def resolve_price(self, signal_id: str, high: Decimal, low: Decimal, now_ms: int) -> Optional[ShadowSignal]:
        """Resolve an open signal against a candle/tick range.

        Conservative ordering when both stop and target are inside the same
        range: stop is assumed to hit first.
        """
        sig = self.signals.get(signal_id)
        if sig is None or sig.status != "open":
            return sig
        high_d, low_d = Decimal(high), Decimal(low)
        tp0 = sig.targets[0]
        if sig.side == "long":
            if low_d <= sig.stop:
                sig.status = "stop"
                gross = Decimal("-1")
            elif high_d >= tp0:
                sig.status = "tp"
                gross = (tp0 - sig.entry) / (sig.entry - sig.stop)
            else:
                return sig
        else:
            if high_d >= sig.stop:
                sig.status = "stop"
                gross = Decimal("-1")
            elif low_d <= tp0:
                sig.status = "tp"
                gross = (sig.entry - tp0) / (sig.stop - sig.entry)
            else:
                return sig
        sig.result_r = gross - self.cost_r
        sig.resolved_at = now_ms
        return sig

    # ---------- scorecards ----------
    def group_stats(self, chat_id: str | int) -> GroupStats:
        cid = str(chat_id)
        st = GroupStats(chat_id=cid)
        for sig in self.signals.values():
            if sig.chat_id != cid:
                continue
            st.signals += 1
            if sig.status == "open":
                st.open += 1
            elif sig.status == "retracted" or sig.status == "superseded":
                st.retracted += 1
            elif sig.status == "expired":
                st.expired += 1
            elif sig.status in ("tp", "stop"):
                st.resolved += 1
                if sig.result_r is not None:
                    r = sig.result_r
                    st.gross_r += r + self.cost_r
                    st.total_r += r
                    if r > 0:
                        st.wins += 1
                    else:
                        st.losses += 1
        return st

    def scorecard(self) -> List[GroupStats]:
        chats = sorted({s.chat_id for s in self.signals.values()})
        return [self.group_stats(c) for c in chats]

    def positive_after_costs(self, chat_id: str | int, min_resolved: int = 100) -> bool:
        """Promotion evidence from tracked outcomes only (after costs)."""
        st = self.group_stats(chat_id)
        return st.resolved >= min_resolved and st.total_r > 0

    def consensus(self, pair: str, side: str) -> Consensus:
        """How many distinct groups currently hold the same call, weighted by own results.

        This is a score, not permission: every signal still goes through the hard gate.
        """
        cid = str(pair).upper()
        want_side = side.lower()
        groups: Dict[str, float] = {}
        ids: List[str] = []
        for sig in self.signals.values():
            if sig.status != "open":
                continue
            if sig.pair.upper() != cid or sig.side != want_side:
                continue
            groups.setdefault(sig.chat_id, 0.0)
            ids.append(sig.id)
        for g in groups:
            st = self.group_stats(g)
            weight = float(st.total_r) if st.resolved > 0 else 0.0
            # Groups with no tracked history contribute a small neutral weight.
            groups[g] = max(0.0, weight) if st.resolved > 0 else 0.1
        return Consensus(
            pair=cid,
            side=want_side,
            groups=len(groups),
            chat_ids=sorted(groups),
            weighted_score=sum(groups.values()),
            signal_ids=ids,
        )


def parse_decimal_safe(v) -> Optional[Decimal]:
    return _dec(v)
