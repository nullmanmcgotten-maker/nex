"""nexus_lab — helpers for the simple strategy format.

    from nexus_lab import *

    TIMEFRAME = "1h"
    STOPLOSS = -0.04            # fraction of price move (negative or positive both fine)
    TAKE_PROFIT = 0.08
    CAN_SHORT = False

    def populate(df):           # df has: date, open, high, low, close, volume
        df["rsi"] = rsi(df["close"], 14)
        df["enter_long"] = df["rsi"] < 30
        df["exit_long"] = df["rsi"] > 60
        return df
"""
from ._ta import (sma, ema, wma, dema, tema, rsi, macd, bbands, atr, trange, stoch, stochrsi, cci, mfi, obv,
                  willr, roc, mom, sar, wilder)  # noqa: F401
from ._ta import dmi as _dmi


def adx(h, l, c, n=14):
    return _dmi(h, l, c, n)[0]


def plus_di(h, l, c, n=14):
    return _dmi(h, l, c, n)[1]


def minus_di(h, l, c, n=14):
    return _dmi(h, l, c, n)[2]


def crossed_above(a, b):
    import pandas as pd
    a = a if isinstance(a, pd.Series) else pd.Series(a)
    b = b if isinstance(b, pd.Series) else (b if hasattr(b, "shift") else pd.Series([b] * len(a), index=a.index))
    return (a > b) & (a.shift(1) <= b.shift(1))


def crossed_below(a, b):
    import pandas as pd
    a = a if isinstance(a, pd.Series) else pd.Series(a)
    b = b if isinstance(b, pd.Series) else (b if hasattr(b, "shift") else pd.Series([b] * len(a), index=a.index))
    return (a < b) & (a.shift(1) >= b.shift(1))
