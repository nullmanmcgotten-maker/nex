"""Telegram signal parser (Python, stdlib only).

Replaces the old JS parser. Parses every field explicitly and keeps a list of
issues instead of guessing: prices with thousands separators ("65,000") and
plain integers used as targets ("TP: 110") parse correctly, and a short
integer is never coerced to 0.

The parser is deliberately permissive about *what* it reports; the hard gate
in gate.py is what decides whether a message is tradeable.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from typing import List, Optional

# A number: either grouped with thousands separators or plain, optional decimals.
NUM = r"(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?"

QUOTE_ASSETS = (
    "USDT", "USDC", "BUSD", "USD", "EUR", "GBP", "JPY", "AUD", "CAD", "CHF", "NZD",
    "BTC", "ETH",
)

# Common English words that can sit in front of a quote asset ("price of USD").
COMMON_WORD_BASES = {
    "OF", "TO", "IN", "ON", "AT", "IS", "IT", "BE", "AS", "OR", "AN", "IF",
    "SO", "NO", "WE", "MY", "ME", "US", "DO", "GO", "BY", "THE", "ARE", "WAS",
    "FOR", "AND", "BUT", "NOT", "ALL", "CAN", "HAS", "HAD", "HOW", "ITS", "MAY",
    "OUR", "OUT", "SEE", "WHO", "GET", "USE", "YOU", "HIS", "HER", "ONE", "TWO",
    "NEW", "OLD", "ANY", "PER", "TP", "SL", "BUY", "SELL", "LONG", "SHORT",
    "ENTRY", "STOP", "LOSS", "TARGET", "TAKE", "PROFIT",
}

_QUOTES = "|".join(QUOTE_ASSETS)
PAIR_RE = re.compile(
    rf"(?<![A-Za-z0-9])#?([A-Za-z0-9]{{2,10}})\s*[/\-_]?\s*({_QUOTES})(?![A-Za-z0-9])",
    re.IGNORECASE,
)

# Explicit direction only. "long term" / "longer" is not a direction.
DIRECTION_RE = re.compile(r"\b(long|short|buy|sell)\b(?!\s*(?:term|run|er))", re.IGNORECASE)
# Words that hint at a direction but are NOT an explicit side. The gate rejects
# a signal whose side can only be inferred from these.
SIDE_HINT_RE = re.compile(
    r"\b(bullish|bearish|uptrend|downtrend|moon|dump|pump)\b", re.IGNORECASE
)

ENTRY_RANGE_RE = re.compile(
    rf"\b(?:entry|entries|enter|buy|sell)\s*(?:zone|range|area|price|at)?\s*[:=@\-]?\s*\$?\s*({NUM})\s*(?:-|–|—|to)\s*\$?\s*({NUM})",
    re.IGNORECASE,
)
ENTRY_SINGLE_RE = re.compile(
    rf"\b(?:entry|entries|enter|buy\s*(?:zone|range|area|price|at)|buy)\s*(?:zone|range|area|price|at)?\s*[:=@\-]?\s*\$?\s*({NUM})",
    re.IGNORECASE,
)
AT_ENTRY_RE = re.compile(rf"(?:^|\s)@\s*\$?\s*({NUM})")

# A number after TP/target is a level, not a celebration index ("target 2 hit").
_CELEBRATION_AHEAD = r"(?!\s*(?:hit|achieved|secured|reached|done|completed?|✅|🎯|✔))"
TP_LABELED_RE = re.compile(
    rf"\b(?:tp\s*\d*|take[\s\-]*profits?\s*\d*|targets?\s*\d*|tps?\s*\d*)\b\s*[:=@\-]?\s*\$?\s*({NUM}){_CELEBRATION_AHEAD}",
    re.IGNORECASE,
)
TP_LIST_RE = re.compile(
    rf"\b(?:take[\s\-]*profits?|targets?|tps?)\b\s*\d*\s*[:=]?\s*((?:{NUM})(?:\s*(?:,|;|/|\||-|–)\s*\$?(?:{NUM}))+)",
    re.IGNORECASE,
)
NUM_RE = re.compile(NUM)

STOP_RE = re.compile(
    rf"\b(?:stop[\s\-]*loss|stoploss|stop|sl)\b\s*[:=@\-]?\s*\$?\s*({NUM})",
    re.IGNORECASE,
)
LEVERAGE_RE = re.compile(r"\b(?:leverage\s*[:=]?\s*(\d{1,3})\s*x?|(\d{1,3})\s*x)\b", re.IGNORECASE)
TIMEFRAME_RE = re.compile(r"\b(\d{1,3})\s*(min(?:ute)?s?|m|h(?:our)?s?|d(?:ay)?s?|w(?:eek)?s?)\b", re.IGNORECASE)


def parse_decimal(raw: str) -> Optional[Decimal]:
    """Parse a number written with optional $, commas or underscores. Never returns 0 on failure."""
    if raw is None:
        return None
    s = str(raw).strip().replace("$", "").replace(",", "").replace("_", "")
    if not s:
        return None
    try:
        d = Decimal(s)
    except InvalidOperation:
        return None
    if not d.is_finite():
        return None
    return d


def extract_pair(text: str) -> Optional[str]:
    """Return the first plausible BASE/QUOTE pair, or None."""
    for m in PAIR_RE.finditer(text):
        base = m.group(1).upper()
        quote = m.group(2).upper()
        if base == quote or base in COMMON_WORD_BASES:
            continue
        if not base.isalnum():
            continue
        return f"{base}/{quote}"
    return None


def extract_side(text: str):
    """Return (side, explicit, hint). side is 'long'/'short'/None."""
    # Prefer explicit long/short over buy/sell.
    m = re.search(r"\b(long|short)\b(?!\s*(?:term|run|er))", text, re.IGNORECASE)
    if not m:
        m = re.search(r"\b(buy|sell)\b", text, re.IGNORECASE)
    if m:
        w = m.group(1).lower()
        side = "long" if w in ("long", "buy") else "short"
        return side, True, None
    hint_m = SIDE_HINT_RE.search(text)
    hint = hint_m.group(1).lower() if hint_m else None
    return None, False, hint


def extract_entry(text: str):
    """Return (entry_min, entry_max) or (None, None)."""
    m = ENTRY_RANGE_RE.search(text)
    if m:
        a = parse_decimal(m.group(1))
        b = parse_decimal(m.group(2))
        if a is not None and b is not None and a > 0 and b > 0:
            if a > b:
                a, b = b, a
            return a, b
    m = ENTRY_SINGLE_RE.search(text)
    if m:
        v = parse_decimal(m.group(1))
        if v is not None and v > 0:
            return v, v
    m = AT_ENTRY_RE.search(text)
    if m:
        v = parse_decimal(m.group(1))
        if v is not None and v > 0:
            return v, v
    return None, None


def extract_targets(text: str) -> List[Decimal]:
    out: List[Decimal] = []
    seen = set()

    def add(v: Optional[Decimal]):
        if v is not None and v > 0 and v not in seen:
            seen.add(v)
            out.append(v)

    for m in TP_LABELED_RE.finditer(text):
        add(parse_decimal(m.group(1)))
    for m in TP_LIST_RE.finditer(text):
        for n in NUM_RE.findall(m.group(1)):
            add(parse_decimal(n))
    return out


def extract_stop(text: str) -> Optional[Decimal]:
    m = STOP_RE.search(text)
    if not m:
        return None
    v = parse_decimal(m.group(1))
    if v is None or v <= 0:
        return None
    return v


def extract_leverage(text: str) -> Optional[int]:
    m = LEVERAGE_RE.search(text)
    if not m:
        return None
    raw = m.group(1) or m.group(2)
    try:
        n = int(raw)
    except (TypeError, ValueError):
        return None
    return n if 1 <= n <= 200 else None


def extract_timeframe(text: str) -> Optional[str]:
    m = TIMEFRAME_RE.search(text)
    return m.group(0).strip() if m else None


@dataclass
class ParsedSignal:
    text: str
    pair: Optional[str] = None
    side: Optional[str] = None
    side_explicit: bool = False
    side_hint: Optional[str] = None
    entry_min: Optional[Decimal] = None
    entry_max: Optional[Decimal] = None
    targets: List[Decimal] = field(default_factory=list)
    stop: Optional[Decimal] = None
    leverage: Optional[int] = None
    timeframe: Optional[str] = None
    message_id: Optional[int] = None
    chat_id: Optional[int] = None
    posted_at: Optional[int] = None  # epoch ms
    edited_at: Optional[int] = None  # epoch ms
    revision: int = 0
    issues: List[str] = field(default_factory=list)

    @property
    def has_entry(self) -> bool:
        return self.entry_min is not None and self.entry_max is not None

    @property
    def has_stop(self) -> bool:
        return self.stop is not None

    @property
    def has_targets(self) -> bool:
        return len(self.targets) > 0

    def is_call_candidate(self) -> bool:
        """A message worth classifying as a trading call (new call only).

        Requires a pair plus at least one of entry / stop / targets. Plain
        chatter, target-hit celebrations and macro commentary never reach the
        gate or the shadow book.
        """
        return bool(self.pair) and (self.has_entry or self.has_stop or self.has_targets)

    def levels_signature(self):
        """Fields that matter for a call; used to detect edits that change a call."""
        return (
            self.pair,
            self.side,
            self.side_explicit,
            str(self.entry_min) if self.entry_min is not None else None,
            str(self.entry_max) if self.entry_max is not None else None,
            tuple(str(t) for t in self.targets),
            str(self.stop) if self.stop is not None else None,
        )

    def fingerprint(self) -> str:
        """Cross-group copy fingerprint: identical call content posted in several groups."""
        sig = self.levels_signature()
        return "|".join("" if x is None else str(x) for x in sig)


def parse_message(
    text: str,
    *,
    message_id: Optional[int] = None,
    chat_id: Optional[int] = None,
    posted_at: Optional[int] = None,
    edited_at: Optional[int] = None,
) -> ParsedSignal:
    raw = (text or "").replace("\u00a0", " ").replace("\r\n", "\n")
    pair = extract_pair(raw)
    side, explicit, hint = extract_side(raw)
    entry_min, entry_max = extract_entry(raw)
    targets = extract_targets(raw)
    stop = extract_stop(raw)
    leverage = extract_leverage(raw)
    timeframe = extract_timeframe(raw)

    issues: List[str] = []
    if not pair:
        issues.append("pair_missing")
    if side is None:
        issues.append("side_inferred" if hint else "side_missing")
    if entry_min is None:
        issues.append("entry_missing")
    if stop is None:
        issues.append("stop_missing")
    if not targets:
        issues.append("target_missing")
    if side == "long" and stop is not None and entry_min is not None and stop >= entry_min:
        issues.append("stop_wrong_side")
    if side == "short" and stop is not None and entry_max is not None and stop <= entry_max:
        issues.append("stop_wrong_side")
    if side == "long" and targets and entry_max is not None and targets[0] <= entry_max:
        issues.append("target_wrong_side")
    if side == "short" and targets and entry_min is not None and targets[0] >= entry_min:
        issues.append("target_wrong_side")

    return ParsedSignal(
        text=raw,
        pair=pair,
        side=side,
        side_explicit=explicit,
        side_hint=hint,
        entry_min=entry_min,
        entry_max=entry_max,
        targets=targets,
        stop=stop,
        leverage=leverage,
        timeframe=timeframe,
        message_id=message_id,
        chat_id=chat_id,
        posted_at=posted_at,
        edited_at=edited_at,
        issues=issues,
    )
