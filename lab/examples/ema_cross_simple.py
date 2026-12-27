# Simple NEXUS format: constants + one populate(df) function. No classes needed.
from nexus_lab import *

TIMEFRAME = "1h"
STOPLOSS = -0.03
TAKE_PROFIT = 0.06
CAN_SHORT = True
STARTUP_CANDLES = 120


def populate(df):
    df["fast"] = ema(df["close"], 12)
    df["slow"] = ema(df["close"], 48)
    df["enter_long"] = crossed_above(df["fast"], df["slow"])
    df["enter_short"] = crossed_below(df["fast"], df["slow"])
    df["exit_long"] = crossed_below(df["fast"], df["slow"])
    df["exit_short"] = crossed_above(df["fast"], df["slow"])
    return df
