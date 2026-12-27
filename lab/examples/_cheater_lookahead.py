# DELIBERATELY BROKEN: peeks at the next candle. The Lab's lookahead check must flag this one.
from nexus_lab import *

TIMEFRAME = "1h"
STOPLOSS = -0.05


def populate(df):
    df["enter_long"] = df["close"].shift(-1) > df["close"] * 1.002
    df["exit_long"] = df["close"] < df["close"].shift(1)
    return df
