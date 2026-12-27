"""talib.abstract compatible shim: functions take a DataFrame with open/high/low/close/volume columns."""
import pandas as pd
from nexus_lab import _ta as T

_OUT = {
    "MACD": ["macd", "macdsignal", "macdhist"], "BBANDS": ["upperband", "middleband", "lowerband"],
    "STOCH": ["slowk", "slowd"], "STOCHRSI": ["fastk", "fastd"],
}
# name -> (input columns, params with defaults)
_SPEC = {
    "SMA": (["close"], {"timeperiod": 30}), "EMA": (["close"], {"timeperiod": 30}), "WMA": (["close"], {"timeperiod": 30}),
    "DEMA": (["close"], {"timeperiod": 30}), "TEMA": (["close"], {"timeperiod": 30}), "RSI": (["close"], {"timeperiod": 14}),
    "MACD": (["close"], {"fastperiod": 12, "slowperiod": 26, "signalperiod": 9}),
    "BBANDS": (["close"], {"timeperiod": 5, "nbdevup": 2.0, "nbdevdn": 2.0, "matype": 0}),
    "ATR": (["high", "low", "close"], {"timeperiod": 14}), "TRANGE": (["high", "low", "close"], {}),
    "ADX": (["high", "low", "close"], {"timeperiod": 14}), "PLUS_DI": (["high", "low", "close"], {"timeperiod": 14}),
    "MINUS_DI": (["high", "low", "close"], {"timeperiod": 14}),
    "STOCH": (["high", "low", "close"], {"fastk_period": 5, "slowk_period": 3, "slowk_matype": 0, "slowd_period": 3, "slowd_matype": 0}),
    "STOCHRSI": (["close"], {"timeperiod": 14, "fastk_period": 5, "fastd_period": 3, "fastd_matype": 0}),
    "CCI": (["high", "low", "close"], {"timeperiod": 14}), "MFI": (["high", "low", "close", "volume"], {"timeperiod": 14}),
    "OBV": (["close", "volume"], {}), "WILLR": (["high", "low", "close"], {"timeperiod": 14}),
    "ROC": (["close"], {"timeperiod": 10}), "MOM": (["close"], {"timeperiod": 10}), "SAR": (["high", "low"], {"acceleration": 0.02, "maximum": 0.2}),
    "MAX": (["close"], {"timeperiod": 30}), "MIN": (["close"], {"timeperiod": 30}), "SUM": (["close"], {"timeperiod": 30}),
    "STDDEV": (["close"], {"timeperiod": 5, "nbdev": 1.0}), "TYPPRICE": (["high", "low", "close"], {}),
    "MEDPRICE": (["high", "low"], {}), "AVGPRICE": (["open", "high", "low", "close"], {}),
}


def _make(name):
    import talib as _t
    cols, defaults = _SPEC[name]
    def fn(df, *args, price=None, **kw):
        params = dict(defaults); params.update(kw)
        series = [df[price if (price and i == 0 and len(cols) == 1) else c] for i, c in enumerate(cols)]
        res = getattr(_t, name)(*series, **params)
        if isinstance(res, tuple):
            return pd.DataFrame({k: v for k, v in zip(_OUT[name], res)}, index=df.index)
        return res
    fn.__name__ = name
    return fn


def __getattr__(name):
    if name in _SPEC:
        f = _make(name); globals()[name] = f; return f
    if name.startswith("__"):
        raise AttributeError(name)
    raise AttributeError(f"talib.abstract.{name} is not available in the NEXUS built-in shim. "
                         f"Install the real library (pip install TA-Lib) or use a supported indicator.")
