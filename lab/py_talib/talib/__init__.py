"""Minimal TA-Lib compatible shim (function API). Used only when the real `talib` package is not installed."""
import numpy as np
import pandas as pd
from nexus_lab import _ta as T

_SHIM = True


def _wrap(fn):
    def inner(*arrays, **kw):
        was_series = any(isinstance(a, pd.Series) for a in arrays)
        idx = next((a.index for a in arrays if isinstance(a, pd.Series)), None)
        ser = [a if isinstance(a, pd.Series) else pd.Series(np.asarray(a, dtype="float64")) for a in arrays]
        res = fn(*ser, **kw)
        def conv(r):
            if was_series:
                r = r.copy(); r.index = idx; return r
            return r.to_numpy()
        return tuple(conv(r) for r in res) if isinstance(res, tuple) else conv(res)
    return inner


SMA = _wrap(lambda real, timeperiod=30: T.sma(real, timeperiod))
EMA = _wrap(lambda real, timeperiod=30: T.ema(real, timeperiod))
WMA = _wrap(lambda real, timeperiod=30: T.wma(real, timeperiod))
DEMA = _wrap(lambda real, timeperiod=30: T.dema(real, timeperiod))
TEMA = _wrap(lambda real, timeperiod=30: T.tema(real, timeperiod))
RSI = _wrap(lambda real, timeperiod=14: T.rsi(real, timeperiod))
MACD = _wrap(lambda real, fastperiod=12, slowperiod=26, signalperiod=9: T.macd(real, fastperiod, slowperiod, signalperiod))
BBANDS = _wrap(lambda real, timeperiod=5, nbdevup=2.0, nbdevdn=2.0, matype=0: T.bbands(real, timeperiod, nbdevup, nbdevdn))
TRANGE = _wrap(lambda high, low, close: T.trange(high, low, close))
ATR = _wrap(lambda high, low, close, timeperiod=14: T.atr(high, low, close, timeperiod))
ADX = _wrap(lambda high, low, close, timeperiod=14: T.dmi(high, low, close, timeperiod)[0])
PLUS_DI = _wrap(lambda high, low, close, timeperiod=14: T.dmi(high, low, close, timeperiod)[1])
MINUS_DI = _wrap(lambda high, low, close, timeperiod=14: T.dmi(high, low, close, timeperiod)[2])
STOCH = _wrap(lambda high, low, close, fastk_period=5, slowk_period=3, slowk_matype=0, slowd_period=3, slowd_matype=0: T.stoch(high, low, close, fastk_period, slowk_period, slowd_period))
STOCHRSI = _wrap(lambda real, timeperiod=14, fastk_period=5, fastd_period=3, fastd_matype=0: T.stochrsi(real, timeperiod, fastk_period, fastd_period))
CCI = _wrap(lambda high, low, close, timeperiod=14: T.cci(high, low, close, timeperiod))
MFI = _wrap(lambda high, low, close, volume, timeperiod=14: T.mfi(high, low, close, volume, timeperiod))
OBV = _wrap(lambda real, volume: T.obv(real, volume))
WILLR = _wrap(lambda high, low, close, timeperiod=14: T.willr(high, low, close, timeperiod))
ROC = _wrap(lambda real, timeperiod=10: T.roc(real, timeperiod))
MOM = _wrap(lambda real, timeperiod=10: T.mom(real, timeperiod))
SAR = _wrap(lambda high, low, acceleration=0.02, maximum=0.2: T.sar(high, low, acceleration, maximum))
MAX = _wrap(lambda real, timeperiod=30: pd.Series(real).rolling(int(timeperiod)).max())
MIN = _wrap(lambda real, timeperiod=30: pd.Series(real).rolling(int(timeperiod)).min())
SUM = _wrap(lambda real, timeperiod=30: pd.Series(real).rolling(int(timeperiod)).sum())
STDDEV = _wrap(lambda real, timeperiod=5, nbdev=1.0: pd.Series(real).rolling(int(timeperiod)).std(ddof=0) * nbdev)
TYPPRICE = _wrap(lambda high, low, close: (high + low + close) / 3)
MEDPRICE = _wrap(lambda high, low: (high + low) / 2)
AVGPRICE = _wrap(lambda open, high, low, close: (open + high + low + close) / 4)


def __getattr__(name):
    if name.startswith("__"):
        raise AttributeError(name)
    raise AttributeError(f"talib.{name} is not available in the NEXUS built-in shim. "
                         f"Install the real library (pip install TA-Lib) or use a supported indicator.")
