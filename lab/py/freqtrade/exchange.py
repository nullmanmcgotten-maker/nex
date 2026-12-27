import re
from datetime import timedelta

def timeframe_to_seconds(timeframe):
    m = re.fullmatch(r"(\d+)([smhdwM])", timeframe)
    if not m:
        raise ValueError(f"bad timeframe {timeframe!r}")
    n, u = int(m.group(1)), m.group(2)
    return n * {"s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800, "M": 2592000}[u]

def timeframe_to_minutes(timeframe):
    return timeframe_to_seconds(timeframe) // 60

def timeframe_to_msecs(timeframe):
    return timeframe_to_seconds(timeframe) * 1000

def timeframe_to_prev_date(timeframe, date=None):
    s = timeframe_to_seconds(timeframe)
    ts = int(date.timestamp()) // s * s
    from datetime import datetime, timezone
    return datetime.fromtimestamp(ts, tz=timezone.utc)

def timeframe_to_next_date(timeframe, date=None):
    return timeframe_to_prev_date(timeframe, date) + timedelta(seconds=timeframe_to_seconds(timeframe))
