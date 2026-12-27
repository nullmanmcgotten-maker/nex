"""Small subset of freqtrade's vendored qtpylib.indicators."""
import numpy as np
import pandas as pd
from nexus_lab import _ta as T


def _p(x):
    return x if isinstance(x, pd.Series) else pd.Series(x)

def typical_price(bars):
    return (bars["high"] + bars["low"] + bars["close"]) / 3

def hlc3(bars):
    return typical_price(bars)

def ohlc4(bars):
    return (bars["open"] + bars["high"] + bars["low"] + bars["close"]) / 4

def rolling_mean(series, window=14, min_periods=None):
    return _p(series).rolling(window=window, min_periods=min_periods or window).mean()

def rolling_std(series, window=14, min_periods=None):
    return _p(series).rolling(window=window, min_periods=min_periods or window).std()

def sma(series, window=14):
    return rolling_mean(series, window)

def ema(series, window=14):
    return _p(series).ewm(span=window, min_periods=window, adjust=False).mean()

def ewma(series, windows, min_periods=None):
    return _p(series).ewm(span=windows, min_periods=min_periods or windows).mean()

def rsi(series, window=14):
    return T.rsi(series, window)

def bollinger_bands(series, window=20, stds=2):
    s = _p(series)
    ma = rolling_mean(s, window, window)
    sd = rolling_std(s, window, window)
    return ma - sd * stds, ma, ma + sd * stds

def crossed_above(series1, series2):
    a, b = _p(series1), (_p(series2) if not np.isscalar(series2) else pd.Series(series2, index=_p(series1).index))
    return (a > b) & (a.shift(1) <= b.shift(1))

def crossed_below(series1, series2):
    a, b = _p(series1), (_p(series2) if not np.isscalar(series2) else pd.Series(series2, index=_p(series1).index))
    return (a < b) & (a.shift(1) >= b.shift(1))

def atr(bars, window=14):
    return T.atr(bars["high"], bars["low"], bars["close"], window)

def vwap(bars, window=0):
    tp = typical_price(bars)
    if window:
        return (tp * bars["volume"]).rolling(window).sum() / bars["volume"].rolling(window).sum()
    return (tp * bars["volume"]).cumsum() / bars["volume"].cumsum()
