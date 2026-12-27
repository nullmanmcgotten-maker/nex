"""NEXUS Lab implementation of the commonly used freqtrade.strategy surface.

Supported: IStrategy with populate_indicators / populate_entry_trend / populate_exit_trend (and the legacy
populate_buy_trend / populate_sell_trend), class-level stoploss / minimal_roi / trailing_* / timeframe /
can_short / startup_candle_count, hyperopt parameter classes (default value is used), @informative,
merge_informative_pair, dp.get_pair_dataframe.
NOT simulated (reported as a warning): custom_stoploss, custom_exit, custom_roi, custom_stake_amount,
adjust_trade_position, confirm_trade_entry/exit and other per-trade callbacks.
"""
import pandas as pd
from freqtrade.exchange import (timeframe_to_minutes, timeframe_to_seconds, timeframe_to_msecs,  # noqa: F401
                                timeframe_to_prev_date, timeframe_to_next_date)
from freqtrade.persistence import Trade, Order, PairLocks  # noqa: F401


class _Param:
    def __init__(self, default=None, **kw):
        self._default = default
        self.value = default

    @property
    def range(self):
        return [self.value]


class IntParameter(_Param):
    def __init__(self, low, high=None, *, default=None, space=None, optimize=True, load=True, **kw):
        if isinstance(low, (list, tuple)):
            low, high = low[0], low[1]
        super().__init__(default if default is not None else low)
        self.low, self.high = low, high


class RealParameter(_Param):
    def __init__(self, low, high=None, *, default=None, space=None, optimize=True, load=True, **kw):
        if isinstance(low, (list, tuple)):
            low, high = low[0], low[1]
        super().__init__(default if default is not None else low)
        self.low, self.high = low, high


class DecimalParameter(RealParameter):
    def __init__(self, low, high=None, *, default=None, decimals=3, space=None, optimize=True, load=True, **kw):
        super().__init__(low, high, default=default, space=space, optimize=optimize, load=load)


class CategoricalParameter(_Param):
    def __init__(self, categories, *, default=None, space=None, optimize=True, load=True, **kw):
        cats = list(categories)
        super().__init__(default if default is not None else cats[0])
        self.opt_range = cats

    @property
    def range(self):
        return [self.value]


class BooleanParameter(CategoricalParameter):
    def __init__(self, *, default=None, space=None, optimize=True, load=True, **kw):
        super().__init__([True, False], default=default if default is not None else True)


class _RunMode:
    value = "backtest"
    name = "BACKTEST"


class DataProvider:
    runmode = _RunMode()

    def __init__(self, loader, whitelist):
        self._loader, self._wl = loader, whitelist

    def get_pair_dataframe(self, pair, timeframe=None, candle_type=""):
        return self._loader(pair, timeframe).copy()

    def get_analyzed_dataframe(self, pair, timeframe):
        return self._loader(pair, timeframe).copy(), None

    def current_whitelist(self):
        return list(self._wl)

    def ohlcv(self, pair, timeframe=None, copy=True, candle_type=""):
        return self._loader(pair, timeframe).copy()

    def market(self, pair):
        return None

    def ticker(self, pair):
        return {}

    def orderbook(self, pair, maximum):
        return {"bids": [], "asks": []}

    def available_pairs(self):
        return []

    def refresh(self, *a, **k):
        return None


def informative(timeframe, asset="", fmt=None, *, candle_type=None, ffill=True):
    def decorator(fn):
        specs = getattr(fn, "_nx_informative", [])
        specs.append({"timeframe": timeframe, "asset": asset, "fmt": fmt, "ffill": ffill})
        fn._nx_informative = specs
        return fn
    return decorator


def merge_informative_pair(dataframe, informative, timeframe, timeframe_inf, ffill=True, append_timeframe=True,
                           date_column="date", suffix=None):
    """Same no-lookahead rule as freqtrade: informative candle values only appear on the LAST base candle
    inside the informative candle, i.e. once it has closed."""
    minutes_inf = timeframe_to_minutes(timeframe_inf)
    minutes = timeframe_to_minutes(timeframe)
    informative = informative.copy()
    if minutes == minutes_inf:
        informative["date_merge"] = informative[date_column]
    elif minutes < minutes_inf:
        informative["date_merge"] = informative[date_column] + pd.to_timedelta(minutes_inf, "m") - pd.to_timedelta(minutes, "m")
    else:
        raise ValueError("Tried to merge a faster timeframe to a slower timeframe. This would create new rows, and can throw off your regular indicators.")
    if suffix and append_timeframe:
        raise ValueError("You can not specify `append_timeframe` as True and a `suffix`.")
    if suffix:
        informative.columns = [f"{col}_{suffix}" for col in informative.columns]
    elif append_timeframe:
        informative.columns = [f"{col}_{timeframe_inf}" for col in informative.columns]
    date_merge = "date_merge" + (f"_{suffix}" if suffix else (f"_{timeframe_inf}" if append_timeframe else ""))
    left_key = date_column
    dataframe = pd.merge(dataframe, informative, left_on=left_key, right_on=date_merge, how="left")
    dataframe = dataframe.drop(date_merge, axis=1)
    if ffill:
        dataframe = dataframe.ffill()
    return dataframe


def stoploss_from_open(open_relative_stop, current_profit, is_short=False, leverage=1.0):
    if current_profit == -1 or (is_short and current_profit == 1):
        return 1
    if is_short:
        stoploss = -1 + ((1 - open_relative_stop / leverage) / (1 - current_profit))
    else:
        stoploss = 1 - ((1 + open_relative_stop / leverage) / (1 + current_profit))
    return max(stoploss * leverage, 0.0)


def stoploss_from_absolute(stop_rate, current_rate, is_short=False, leverage=1.0):
    if current_rate == 0:
        return 1
    stoploss = 1 - (stop_rate / current_rate)
    if is_short:
        stoploss = -stoploss
    return max(stoploss * leverage, 0.0)


class IStrategy:
    timeframe = "5m"
    stoploss = -0.10
    minimal_roi = {}
    trailing_stop = False
    trailing_stop_positive = None
    trailing_stop_positive_offset = 0.0
    trailing_only_offset_is_reached = False
    startup_candle_count = 0
    can_short = False
    use_exit_signal = True
    exit_profit_only = False
    ignore_roi_if_entry_signal = False
    process_only_new_candles = True
    INTERFACE_VERSION = 3
    order_types = {}
    order_time_in_force = {}
    plot_config = None

    def __init__(self, config=None):
        self.config = config or {}
        self.dp = None

    def populate_indicators(self, dataframe, metadata):
        return dataframe

    def populate_entry_trend(self, dataframe, metadata):
        return dataframe

    def populate_exit_trend(self, dataframe, metadata):
        return dataframe

    def informative_pairs(self):
        return []

    def leverage(self, pair, current_time, current_rate, proposed_leverage, max_leverage, entry_tag, side, **kwargs):
        return 1.0

    def bot_start(self, **kwargs):
        pass

    def bot_loop_start(self, **kwargs):
        pass
