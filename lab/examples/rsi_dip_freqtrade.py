# Freqtrade-style strategy: buy oversold dips that happen inside a 4h uptrend, exit on RSI recovery.
# Works with the NEXUS Lab as-is. Dynamic callbacks (custom_stoploss etc.) are NOT simulated.
import talib.abstract as ta
from freqtrade.strategy import IStrategy, informative, IntParameter


class RsiDipUptrend(IStrategy):
    timeframe = "1h"
    can_short = False
    stoploss = -0.04
    minimal_roi = {"0": 0.08, "720": 0.03}
    trailing_stop = False
    startup_candle_count = 250

    rsi_buy = IntParameter(20, 40, default=32)

    @informative("4h")
    def populate_indicators_4h(self, dataframe, metadata):
        dataframe["ema_fast"] = ta.EMA(dataframe, timeperiod=21)
        dataframe["ema_slow"] = ta.EMA(dataframe, timeperiod=55)
        return dataframe

    def populate_indicators(self, dataframe, metadata):
        dataframe["rsi"] = ta.RSI(dataframe, timeperiod=14)
        return dataframe

    def populate_entry_trend(self, dataframe, metadata):
        dataframe.loc[(dataframe["ema_fast_4h"] > dataframe["ema_slow_4h"]) & (dataframe["rsi"] < self.rsi_buy.value), "enter_long"] = 1
        return dataframe

    def populate_exit_trend(self, dataframe, metadata):
        dataframe.loc[dataframe["rsi"] > 62, "exit_long"] = 1
        return dataframe
