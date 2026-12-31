"""Hard gate for Telegram signals.

`tradeable(parsed)` is the structural gate: every field must be present and
explicit, levels must be on the correct side, and the nearest target - the
exact level sent to the engine as `take_profit` - must pay at least 1.5x the
risk. Judging TP2 while sending only TP1 would let a single-target order exit
below 1.5R, so the gate never accepts that. No confidence score can bypass it
and a side is never inferred.

`passes_market(gate, market)` is the second stage once real market data is
available: the symbol must exist, have enough volume, and price must be near
the entry zone (no chasing).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal
from typing import List, Optional

from parser import ParsedSignal

MIN_RISK_REWARD = Decimal("1.5")
DEFAULT_MAX_ENTRY_DEVIATION_PCT = Decimal("1.5")


@dataclass
class MarketInfo:
    """What the gate needs to know about the live market for a symbol."""

    symbol_exists: bool
    last_price: Optional[Decimal] = None
    volume_24h: Optional[Decimal] = None
    min_volume_24h: Decimal = Decimal("0")
    max_entry_deviation_pct: Decimal = DEFAULT_MAX_ENTRY_DEVIATION_PCT


@dataclass
class GateResult:
    ok: bool
    reason: str = "ok"
    side: Optional[str] = None
    entry_limit: Optional[Decimal] = None  # limit price used for the order
    entry_min: Optional[Decimal] = None
    entry_max: Optional[Decimal] = None
    stop: Optional[Decimal] = None
    take_profit: Optional[Decimal] = None  # nearest target (sent to engine and judged)
    reward_target: Optional[Decimal] = None  # same as take_profit; kept for callers/logging
    targets: List[Decimal] = field(default_factory=list)
    risk_reward: Optional[Decimal] = None
    checks: List[str] = field(default_factory=list)

    def __bool__(self) -> bool:
        return self.ok


def _fail(reason: str, checks: List[str], **kw) -> GateResult:
    return GateResult(ok=False, reason=reason, checks=checks, **kw)


def tradeable(parsed: ParsedSignal) -> GateResult:
    """Hard gate. Returns a GateResult (truthy when tradeable)."""
    checks: List[str] = []

    if not parsed.pair:
        return _fail("pair_missing", checks + ["pair"])
    checks.append("pair")

    # 1. Explicit side required. "bullish" / "bearish" is not a side.
    if parsed.side not in ("long", "short"):
        reason = "side_inferred" if parsed.side_hint else "side_missing"
        return _fail(reason, checks)
    if not parsed.side_explicit:
        return _fail("side_inferred", checks)
    side = parsed.side
    checks.append("side_explicit")

    # 2. Entry required and positive.
    if parsed.entry_min is None or parsed.entry_max is None:
        return _fail("entry_missing", checks)
    if parsed.entry_min <= 0 or parsed.entry_max <= 0:
        return _fail("entry_invalid", checks)
    entry_min, entry_max = parsed.entry_min, parsed.entry_max
    if entry_min > entry_max:
        entry_min, entry_max = entry_max, entry_min
    checks.append("entry")

    # 3. Stop required and positive.
    if parsed.stop is None or parsed.stop <= 0:
        return _fail("stop_missing", checks)
    stop = parsed.stop
    checks.append("stop")

    # 4. At least one target, all positive.
    if not parsed.targets:
        return _fail("target_missing", checks)
    if any(t <= 0 for t in parsed.targets):
        return _fail("target_invalid", checks)
    targets = list(parsed.targets)
    checks.append("targets")

    # 5. Levels on the correct side.
    if side == "long":
        if stop >= entry_min:
            return _fail("stop_wrong_side", checks)
        # Limit at the top of the zone: fills at or below the stated entry max.
        entry_limit = entry_max
        if any(t <= entry_max for t in targets):
            return _fail("target_wrong_side", checks)
    else:
        if stop <= entry_max:
            return _fail("stop_wrong_side", checks)
        entry_limit = entry_min
        if any(t >= entry_min for t in targets):
            return _fail("target_wrong_side", checks)
    checks.append("levels_correct_side")

    # Nearest target first. That exact level is what the single-target engine
    # order receives and what the reward/risk gate judges, so a farther TP2 can
    # never make a sub-1.5R TP1 pass.
    targets.sort(key=lambda t: abs(t - entry_limit))
    take_profit = targets[0]
    reward_target = take_profit

    # 6. Reward/risk judged on the target actually sent, using the least
    # favourable zone edge.
    risk = abs(entry_limit - stop)
    reward = abs(reward_target - entry_limit)
    if risk <= 0:
        return _fail("stop_wrong_side", checks)
    rr = reward / risk
    if rr < MIN_RISK_REWARD:
        return _fail(
            "reward_to_risk_below_min",
            checks,
            side=side,
            entry_limit=entry_limit,
            entry_min=entry_min,
            entry_max=entry_max,
            stop=stop,
            take_profit=take_profit,
            reward_target=reward_target,
            targets=targets,
            risk_reward=rr,
        )
    checks.append("reward_risk")

    return GateResult(
        ok=True,
        reason="ok",
        side=side,
        entry_limit=entry_limit,
        entry_min=entry_min,
        entry_max=entry_max,
        stop=stop,
        take_profit=take_profit,
        reward_target=reward_target,
        targets=targets,
        risk_reward=rr,
        checks=checks,
    )


def is_tradeable(parsed: ParsedSignal) -> bool:
    return tradeable(parsed).ok


def passes_market(gate: GateResult, market: MarketInfo) -> tuple[bool, str]:
    """Second stage: symbol exists, enough volume, price near the entry zone."""
    if not gate.ok:
        return False, gate.reason
    if not market.symbol_exists:
        return False, "symbol_unknown"
    if market.min_volume_24h > 0:
        if market.volume_24h is None or market.volume_24h < market.min_volume_24h:
            return False, "low_volume"
    if market.last_price is not None and gate.entry_min is not None and gate.entry_max is not None:
        dev = market.max_entry_deviation_pct / Decimal("100")
        low = gate.entry_min * (Decimal("1") - dev)
        high = gate.entry_max * (Decimal("1") + dev)
        if market.last_price < low or market.last_price > high:
            return False, "price_too_far_from_entry"
    return True, "ok"
