# S5 Funding-rate fade (1h candles, funding from the Data tab).
# Funding in the top 5% of its trailing 90-day distribution -> short; bottom 5% -> long.
# Signal fires on the bar where a NEW funding print appears; the Lab fills at the next candle's open.
# Exit after 24h (ROI table: after 1440 minutes any result exits) or at the -2% stop.
from freqtrade.strategy import IStrategy
from pandas import DataFrame


class FundingFade(IStrategy):
    INTERFACE_VERSION = 3
    timeframe = "1h"
    can_short = True
    minimal_roi = {"0": 100, "1440": -1}
    stoploss = -0.02
    startup_candle_count = 90 * 24

    def populate_indicators(self, df: DataFrame, metadata: dict) -> DataFrame:
        win = 90 * 24
        df["fr_hi"] = df["funding_rate"].rolling(win, min_periods=win).quantile(0.95)
        df["fr_lo"] = df["funding_rate"].rolling(win, min_periods=win).quantile(0.05)
        df["new_print"] = df["funding_rate"].ne(df["funding_rate"].shift(1)) & df["funding_rate"].notna()
        return df

    def populate_entry_trend(self, df: DataFrame, metadata: dict) -> DataFrame:
        df.loc[df["new_print"] & (df["funding_rate"] >= df["fr_hi"]), ["enter_short", "enter_tag"]] = (1, "funding_high")
        df.loc[df["new_print"] & (df["funding_rate"] <= df["fr_lo"]), ["enter_long", "enter_tag"]] = (1, "funding_low")
        return df

    def populate_exit_trend(self, df: DataFrame, metadata: dict) -> DataFrame:
        return df
