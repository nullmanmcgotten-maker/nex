"""Indicator implementations (pandas/numpy). Seeding follows TA-Lib so numbers match talib closely."""
import numpy as np
import pandas as pd


class NotSupported(Exception):
    pass


def _s(x):
    return x if isinstance(x, pd.Series) else pd.Series(np.asarray(x, dtype="float64"))


def _seeded(x, n, alpha):
    x = _s(x).astype("float64")
    out = pd.Series(np.nan, index=x.index)
    valid = x.notna().to_numpy()
    if not valid.any():
        return out
    f = int(np.argmax(valid))
    seed_pos = f + n - 1
    if seed_pos >= len(x):
        return out
    tail = x.iloc[seed_pos:].copy()
    tail.iloc[0] = x.iloc[f:f + n].mean()
    out.iloc[seed_pos:] = tail.ewm(alpha=alpha, adjust=False).mean().to_numpy()
    return out


def sma(x, n=30):
    return _s(x).rolling(int(n)).mean()


def ema(x, n=30):
    return _seeded(x, int(n), 2.0 / (int(n) + 1))


def wilder(x, n):
    return _seeded(x, int(n), 1.0 / int(n))


def wma(x, n=30):
    w = np.arange(1, int(n) + 1, dtype="float64")
    return _s(x).rolling(int(n)).apply(lambda a: float(np.dot(a, w) / w.sum()), raw=True)


def dema(x, n=30):
    e1 = ema(x, n)
    return 2 * e1 - ema(e1, n)


def tema(x, n=30):
    e1 = ema(x, n)
    e2 = ema(e1, n)
    return 3 * e1 - 3 * e2 + ema(e2, n)


def rsi(x, n=14):
    x = _s(x)
    d = x.diff()
    ag = wilder(d.clip(lower=0), n)
    al = wilder((-d).clip(lower=0), n)
    out = 100.0 - 100.0 / (1.0 + ag / al)
    out = out.where(al != 0, 100.0)
    return out.where(ag.notna())


def macd(x, fast=12, slow=26, signal=9):
    line = ema(x, fast) - ema(x, slow)
    sig = ema(line, signal)
    return line, sig, line - sig


def bbands(x, n=20, up=2.0, dn=2.0):
    x = _s(x)
    mid = x.rolling(int(n)).mean()
    sd = x.rolling(int(n)).std(ddof=0)
    return mid + up * sd, mid, mid - dn * sd


def trange(h, l, c):
    h, l, c = _s(h), _s(l), _s(c)
    pc = c.shift(1)
    return pd.concat([h - l, (h - pc).abs(), (l - pc).abs()], axis=1).max(axis=1, skipna=False).where(pc.notna())


def atr(h, l, c, n=14):
    return wilder(trange(h, l, c), n)


def dmi(h, l, c, n=14):
    h, l, c = _s(h), _s(l), _s(c)
    up, dn = h.diff(), -l.diff()
    pdm = pd.Series(np.where((up > dn) & (up > 0), up, 0.0), index=h.index).where(up.notna())
    mdm = pd.Series(np.where((dn > up) & (dn > 0), dn, 0.0), index=h.index).where(dn.notna())
    tr = wilder(trange(h, l, c), n)
    pdi = 100 * wilder(pdm, n) / tr
    mdi = 100 * wilder(mdm, n) / tr
    dx = 100 * (pdi - mdi).abs() / (pdi + mdi)
    return wilder(dx, n), pdi, mdi


def stochf_raw(h, l, c, n):
    hh, ll = _s(h).rolling(int(n)).max(), _s(l).rolling(int(n)).min()
    return 100 * (_s(c) - ll) / (hh - ll).replace(0, np.nan)


def stoch(h, l, c, fastk=5, slowk=3, slowd=3):
    k = sma(stochf_raw(h, l, c, fastk), slowk)
    return k, sma(k, slowd)


def stochrsi(x, n=14, fastk=5, fastd=3):
    r = rsi(x, n)
    k = stochf_raw(r, r, r, fastk)
    return k, sma(k, fastd)


def cci(h, l, c, n=14):
    tp = (_s(h) + _s(l) + _s(c)) / 3
    m = tp.rolling(int(n)).mean()
    mad = tp.rolling(int(n)).apply(lambda a: np.abs(a - a.mean()).mean(), raw=True)
    return (tp - m) / (0.015 * mad)


def mfi(h, l, c, v, n=14):
    tp = (_s(h) + _s(l) + _s(c)) / 3
    mf = tp * _s(v)
    pos = mf.where(tp > tp.shift(1), 0.0).rolling(int(n)).sum()
    neg = mf.where(tp < tp.shift(1), 0.0).rolling(int(n)).sum()
    return 100 - 100 / (1 + pos / neg)


def obv(c, v):
    c, v = _s(c), _s(v)
    return (np.sign(c.diff()).fillna(0) * v).where(c.diff().notna(), v).cumsum()


def willr(h, l, c, n=14):
    hh, ll = _s(h).rolling(int(n)).max(), _s(l).rolling(int(n)).min()
    return -100 * (hh - _s(c)) / (hh - ll).replace(0, np.nan)


def roc(x, n=10):
    return (_s(x) / _s(x).shift(int(n)) - 1) * 100


def mom(x, n=10):
    return _s(x) - _s(x).shift(int(n))


def sar(h, l, acceleration=0.02, maximum=0.2):
    h, l = _s(h).to_numpy(), _s(l).to_numpy()
    n = len(h)
    out = np.full(n, np.nan)
    if n < 2:
        return pd.Series(out)
    long_ = h[1] >= h[0]
    ep = h[0] if long_ else l[0]
    s = l[0] if long_ else h[0]
    af = acceleration
    out[0] = s
    for i in range(1, n):
        s = s + af * (ep - s)
        if long_:
            s = min(s, l[i - 1], l[i - 2] if i > 1 else l[i - 1])
            if l[i] < s:
                long_, s, ep, af = False, ep, l[i], acceleration
            elif h[i] > ep:
                ep, af = h[i], min(af + acceleration, maximum)
        else:
            s = max(s, h[i - 1], h[i - 2] if i > 1 else h[i - 1])
            if h[i] > s:
                long_, s, ep, af = True, ep, h[i], acceleration
            elif l[i] < ep:
                ep, af = l[i], min(af + acceleration, maximum)
        out[i] = s
    return pd.Series(out)
