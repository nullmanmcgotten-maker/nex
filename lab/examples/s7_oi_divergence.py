# S7 Open-interest divergence (4h candles, open interest from the Data tab).
# New 20-bar HIGH while open interest FELL over the same window -> short (weak breakout).
# New 20-bar LOW while open interest FELL -> long (weak breakdown).
# Exit after 12 bars (ROI table: 2880 minutes) or at a fixed 3% stop (per-trade ATR stops are not simulated).
from freqtrade.strategy import IStrategy
from pandas import DataFrame


class OiDivergence(IStrategy):
    INTERFACE_VERSION = 3
    timeframe = "4h"
    can_short = True
    minimal_roi = {"0": 100, "2880": -1}
    stoploss = -0.03
    startup_candle_count = 40

    def populate_indicators(self, df: DataFrame, metadata: dict) -> DataFrame:
        df["hh"] = df["high"].rolling(20).max().shift(1)
        df["ll"] = df["low"].rolling(20).min().shift(1)
        df["oi_chg"] = df["open_interest"] - df["open_interest"].shift(20)
        return df

    def populate_entry_trend(self, df: DataFrame, metadata: dict) -> DataFrame:
        weak = df["oi_chg"] < 0
        df.loc[weak & (df["close"] > df["hh"]), ["enter_short", "enter_tag"]] = (1, "weak_breakout")
        df.loc[weak & (df["close"] < df["ll"]), ["enter_long", "enter_tag"]] = (1, "weak_breakdown")
        return df

    def populate_exit_trend(self, df: DataFrame, metadata: dict) -> DataFrame:
        return df
