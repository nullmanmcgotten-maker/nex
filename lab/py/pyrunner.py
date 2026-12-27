"""NEXUS Lab Python strategy runner.  Usage: python pyrunner.py job.json

job = { mode: 'inspect'|'signals'|'lookahead', file, className?, out,
        pairs:[{pair:'BTC/USDT:USDT', key:'BTCUSDT', file:'<bin>'}], timeframe:'1h', manifest:{'BTCUSDT|4h':'<bin>'},
        toMs?: int }
Candle .bin files are little-endian float64 rows of (t_ms, open, high, low, close, volume).
Always exits 0 after writing `out`; strategy problems are reported in the JSON ({ok:false,error:{...}})."""
import hashlib
import importlib.util
import inspect
import json
import os
import re
import sys
import time
import traceback
import warnings

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
if importlib.util.find_spec("talib") is None:          # real TA-Lib wins when the user has it installed
    sys.path.append(os.path.join(HERE, "..", "py_talib"))
warnings.simplefilter("ignore")

import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402

pd.options.mode.chained_assignment = None
UNSUPPORTED_CALLBACKS = ["custom_stoploss", "custom_exit", "custom_roi", "custom_stake_amount", "adjust_trade_position",
                         "confirm_trade_entry", "confirm_trade_exit", "custom_entry_price", "custom_exit_price",
                         "adjust_entry_price", "adjust_exit_price", "check_entry_timeout", "check_exit_timeout"]
PIP = {"ta": "ta", "pandas_ta": "pandas-ta", "technical": "technical", "talib": "TA-Lib", "scipy": "scipy", "sklearn": "scikit-learn"}
TF_SECONDS = {"s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800}


class RunnerError(Exception):
    pass


def tf_ms(tf):
    m = re.fullmatch(r"(\d+)([mhdw])", tf)
    if not m:
        raise RunnerError(f"bad timeframe {tf!r}")
    return int(m.group(1)) * TF_SECONDS[m.group(2)] * 1000


def load_bin(path, to_ms=None, flow_path=None):
    """Load candles plus optional taker-buy flow sidecar (t, takerBuyBase, takerBuyQuote, quoteVolume).
    Attaches Volume Lab columns: delta, cvd, rvol, absorption_flag, vwap_anchor, poc, vah, val.
    delta/cvd/absorption_flag are NaN when no Binance taker-buy flow exists for a bar."""
    arr = np.fromfile(path, dtype="<f8")
    if arr.size % 6:
        raise RunnerError(f"corrupt candle file {os.path.basename(path)}")
    arr = arr.reshape(-1, 6)
    if to_ms is not None:
        arr = arr[arr[:, 0] <= to_ms]
    t_ms = arr[:, 0].astype("int64")
    df = pd.DataFrame(arr, columns=["t", "open", "high", "low", "close", "volume"])
    df.insert(0, "date", pd.to_datetime(df["t"].astype("int64"), unit="ms", utc=True))
    df = df.drop(columns=["t"]).reset_index(drop=True)
    n = len(df)
    if n == 0:
        return df
    tb = np.zeros(n); tbq = np.zeros(n); qv = np.zeros(n)
    if flow_path is None and path.endswith(".bin"):
        cand = path[:-4] + ".flow.bin"
        if os.path.exists(cand):
            flow_path = cand
    if flow_path and os.path.exists(flow_path):
        f = np.fromfile(flow_path, dtype="<f8")
        if f.size and f.size % 4 == 0:
            fa = f.reshape(-1, 4)
            idx = np.searchsorted(fa[:, 0], t_ms)
            idx_c = np.clip(idx, 0, len(fa) - 1)
            ok = (idx < len(fa)) & (fa[idx_c, 0] == t_ms)
            tb[ok] = fa[idx_c[ok], 1]; tbq[ok] = fa[idx_c[ok], 2]; qv[ok] = fa[idx_c[ok], 3]
    df["taker_buy_base"] = tb
    df["taker_buy_quote"] = tbq
    df["quote_volume"] = qv
    _attach_volume_cols(df, t_ms, qv > 0)
    return df


def _attach_volume_cols(df, t_ms, flow_ok):
    """Volume Lab columns (idea.txt). flow_ok marks bars with real Binance taker-buy flow."""
    n = len(df)
    v = df["volume"].to_numpy(float)
    delta = np.full(n, np.nan)
    cvd = np.full(n, np.nan)
    if flow_ok.any():
        tb = df["taker_buy_base"].to_numpy(float)
        delta[flow_ok] = 2.0 * tb[flow_ok] - v[flow_ok]
        run = 0.0
        for i in range(n):
            if flow_ok[i]:
                run += delta[i]
                cvd[i] = run
    df["delta"] = delta
    df["cvd"] = cvd

    # Relative volume: current volume vs average volume at the same time-of-day slot over prior sessions.
    rvol = np.full(n, np.nan)
    slots = {}
    for i in range(n):
        if not (v[i] > 0):
            continue
        slot = int(t_ms[i] % 86400000)
        arr = slots.setdefault(slot, [])
        if len(arr) >= 2:
            rvol[i] = v[i] / float(np.mean(arr))
        arr.append(v[i])
        if len(arr) > 20:
            arr.pop(0)
    df["rvol"] = rvol

    # Effort vs result flag: high volume + one-sided taker flow + unusually small range.
    s = pd.Series(v, index=df.index)
    va = s.rolling(20).mean().to_numpy()
    rng = (df["high"] - df["low"]).to_numpy(float)
    ra = pd.Series(rng, index=df.index).rolling(20).mean().to_numpy()
    absorp = np.full(n, np.nan)
    for i in range(n):
        if flow_ok[i] and va[i] > 0 and ra[i] > 0 and v[i] > 1.5 * va[i] and abs(delta[i]) / v[i] > 0.3 and rng[i] < 0.6 * ra[i]:
            absorp[i] = 1.0 if delta[i] > 0 else -1.0
    df["absorption_flag"] = absorp

    # Anchored VWAP stack: resets when volume > 2x its 20-bar average.
    vwap_anchor = np.full(n, np.nan)
    pv = 0.0; vv = 0.0
    h = df["high"].to_numpy(float); l = df["low"].to_numpy(float); c = df["close"].to_numpy(float)
    for i in range(n):
        if va[i] > 0 and v[i] > 2.0 * va[i]:
            pv = 0.0; vv = 0.0
        if v[i] > 0:
            pv += ((h[i] + l[i] + c[i]) / 3.0) * v[i]; vv += v[i]
        if vv > 0:
            vwap_anchor[i] = pv / vv
    df["vwap_anchor"] = vwap_anchor

    # Rolling volume profile: point of control and 70% value-area high/low (24 price buckets, 20-bar window).
    period, buckets = 20, 24
    poc = np.full(n, np.nan); vah = np.full(n, np.nan); val = np.full(n, np.nan)
    for i in range(period - 1, n):
        a = i - period + 1
        lo = float(np.min(l[a:i + 1])); hi = float(np.max(h[a:i + 1]))
        win_v = v[a:i + 1]
        total = float(win_v.sum())
        if not (total > 0) or not (hi > lo):
            continue
        tp = (h[a:i + 1] + l[a:i + 1] + c[a:i + 1]) / 3.0
        bins = np.zeros(buckets)
        k = np.clip(((tp - lo) / (hi - lo) * buckets).astype(int), 0, buckets - 1)
        np.add.at(bins, k, win_v)
        peak = int(np.argmax(bins))
        left = right = peak
        acc = bins[peak]
        while acc < 0.7 * total and (left > 0 or right < buckets - 1):
            lv = bins[left - 1] if left > 0 else -1.0
            rv = bins[right + 1] if right < buckets - 1 else -1.0
            if rv >= lv:
                right += 1; acc += bins[right]
            else:
                left -= 1; acc += bins[left]
        step = (hi - lo) / buckets
        poc[i] = lo + (peak + 0.5) * step; val[i] = lo + left * step; vah[i] = lo + (right + 1) * step
    df["poc"] = poc; df["vah"] = vah; df["val"] = val


def resample(df, ms):
    # unit-independent epoch milliseconds (pandas 2 stores ns, pandas 3 stores ms)
    t = (df["date"] - pd.Timestamp("1970-01-01", tz="UTC")) // pd.Timedelta(milliseconds=1)
    bucket = (t // ms) * ms
    g = df.groupby(bucket, sort=True)
    out = pd.DataFrame({"open": g["open"].first(), "high": g["high"].max(), "low": g["low"].min(),
                        "close": g["close"].last(), "volume": g["volume"].sum()})
    for colname in ("taker_buy_base", "taker_buy_quote", "quote_volume"):
        if colname in df.columns:
            out[colname] = g[colname].sum()
    out.insert(0, "date", pd.to_datetime(np.asarray(out.index, dtype="int64"), unit="ms", utc=True))
    out = out.reset_index(drop=True)
    if "taker_buy_base" in out.columns:
        ok = out["quote_volume"].to_numpy(float) > 0
        v = out["volume"].to_numpy(float)
        delta = np.full(len(out), np.nan); cvd = np.full(len(out), np.nan)
        d = np.where(ok, 2.0 * out["taker_buy_base"].to_numpy(float) - v, np.nan)
        delta[ok] = d[ok]
        run = 0.0
        for i in range(len(out)):
            if ok[i]:
                run += d[i]; cvd[i] = run
        out["delta"] = delta; out["cvd"] = cvd
    return out


def norm_key(pair):
    return re.sub(r"[^A-Za-z0-9]", "", pair.split(":")[0]).upper()


class Loader:
    def __init__(self, manifest, base_tf, to_ms):
        self.manifest, self.base_tf, self.to_ms = manifest, base_tf, to_ms
        self.cur_pair, self.cur_df = None, None
        self.cache = {}

    def __call__(self, pair, tf=None):
        tf = tf or self.base_tf
        key = norm_key(pair)
        same = self.cur_pair is not None and key == norm_key(self.cur_pair)
        if same and tf == self.base_tf:
            return self.cur_df
        for cand in (key, key + "USDT", key + "USD"):
            path = self.manifest.get(f"{cand}|{tf}")
            if path:
                ck = (path, self.to_ms if not same else None)
                if ck not in self.cache:
                    self.cache[ck] = load_bin(path, self.to_ms)
                return self.cache[ck]
        if same and tf_ms(tf) % tf_ms(self.base_tf) == 0 and tf_ms(tf) > tf_ms(self.base_tf):
            return resample(self.cur_df, tf_ms(tf))
        raise RunnerError(f"The strategy asked for {pair} {tf} candles, which are not downloaded. "
                          f"Add that dataset in the Data tab (or use a timeframe that is a multiple of {self.base_tf}).")


def friendly_import(e):
    name = (getattr(e, "name", "") or "").split(".")[0]
    return RunnerError(f"The strategy imports '{name}', which is not installed. Try: pip install {PIP.get(name, name)}")


def load_module(path):
    name = "nx_strategy_" + hashlib.md5(path.encode()).hexdigest()[:10]
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    try:
        spec.loader.exec_module(mod)
    except ModuleNotFoundError as e:
        raise friendly_import(e)
    return mod


def discover(mod):
    from freqtrade.strategy import IStrategy
    found = [(n, c) for n, c in inspect.getmembers(mod, inspect.isclass)
             if issubclass(c, IStrategy) and c is not IStrategy and c.__module__ == mod.__name__]
    out = [{"kind": "freqtrade", "className": n, "cls": c} for n, c in found]
    if not out and callable(getattr(mod, "populate", None)):
        out.append({"kind": "simple", "className": "populate", "cls": None})
    return out


def overrides(cls, name):
    from freqtrade.strategy import IStrategy
    for k in cls.__mro__:
        if k is IStrategy:
            return False
        if name in k.__dict__:
            return True
    return False


def config_of(entry, mod):
    if entry["kind"] == "simple":
        g = lambda k, d=None: getattr(mod, k, d)  # noqa: E731
        roi = g("ROI", None)
        cfg = {"timeframe": g("TIMEFRAME", "1h"), "stoploss": g("STOPLOSS", None), "takeProfit": g("TAKE_PROFIT", None),
               "minimal_roi": roi or {}, "trailing_stop": bool(g("TRAILING_STOP", False)),
               "trailing_stop_positive": g("TRAILING_STOP_POSITIVE", None),
               "trailing_stop_positive_offset": g("TRAILING_STOP_POSITIVE_OFFSET", 0.0),
               "trailing_only_offset_is_reached": bool(g("TRAILING_ONLY_OFFSET", False)),
               "timeExitBars": g("TIME_EXIT_BARS", None), "can_short": bool(g("CAN_SHORT", False)),
               "startup_candle_count": int(g("STARTUP_CANDLES", 0)), "use_exit_signal": bool(g("USE_EXIT_SIGNAL", True)),
               "suggestedLeverage": g("LEVERAGE", None)}
        return cfg, [], []
    cls = entry["cls"]
    inst = cls({})
    a = lambda k, legacy=None, d=None: getattr(inst, k, getattr(inst, legacy, d) if legacy else d)  # noqa: E731
    cfg = {"timeframe": inst.timeframe, "stoploss": inst.stoploss, "takeProfit": None,
           "minimal_roi": dict(inst.minimal_roi or {}), "trailing_stop": bool(inst.trailing_stop),
           "trailing_stop_positive": inst.trailing_stop_positive, "trailing_stop_positive_offset": inst.trailing_stop_positive_offset or 0.0,
           "trailing_only_offset_is_reached": bool(inst.trailing_only_offset_is_reached),
           "can_short": bool(inst.can_short), "startup_candle_count": int(inst.startup_candle_count or 0),
           "use_exit_signal": bool(a("use_exit_signal", "use_sell_signal", True)),
           "exit_profit_only": bool(a("exit_profit_only", "sell_profit_only", False))}
    try:
        lev = inst.leverage("BTC/USDT:USDT", None, 1.0, 1.0, 125.0, None, "long")
        cfg["suggestedLeverage"] = float(lev) if lev and float(lev) > 1 else None
    except Exception:
        cfg["suggestedLeverage"] = None
    warnings_ = [f"{n}() is defined but per-trade callbacks are not simulated by the Lab — results ignore it."
                 for n in UNSUPPORTED_CALLBACKS if overrides(cls, n)]
    params = []
    from freqtrade.strategy import _Param
    for k in dir(cls):
        v = getattr(cls, k, None)
        if isinstance(v, _Param):
            params.append({"name": k, "default": v.value if isinstance(v.value, (int, float, bool, str)) else None,
                           "low": getattr(v, "low", None), "high": getattr(v, "high", None), "type": type(v).__name__})
    return cfg, warnings_, params


def informative_methods(inst):
    out = []
    for n in dir(type(inst)):
        f = getattr(type(inst), n, None)
        if callable(f) and getattr(f, "_nx_informative", None):
            for spec in f._nx_informative:
                out.append((n, spec))
    return out


def advise(entry, mod, df, pair, loader):
    from freqtrade.strategy import DataProvider, merge_informative_pair
    meta = {"pair": pair}
    n0 = len(df)
    if entry["kind"] == "simple":
        out = mod.populate(df.copy())
    else:
        cls = entry["cls"]
        inst = cls({})
        inst.dp = DataProvider(loader, [pair])
        out = df.copy()
        for mname, spec in informative_methods(inst):
            asset = spec["asset"] or pair
            inf = getattr(inst, mname)(loader(asset, spec["timeframe"]).copy(), {"pair": asset})
            tf = spec["timeframe"]
            if spec["fmt"]:
                base = norm_key(asset)
                inf = inf.rename(columns={c: spec["fmt"].format(asset=asset, base=base, quote="", column=c, timeframe=tf) for c in inf.columns if c != "date"})
                out = merge_informative_pair(out, inf, loader.base_tf, tf, ffill=spec["ffill"], append_timeframe=False)
            elif spec["asset"]:
                inf = inf.rename(columns={c: f"{norm_key(asset)}_{c}" for c in inf.columns if c != "date"})
                out = merge_informative_pair(out, inf, loader.base_tf, tf, ffill=spec["ffill"])
            else:
                out = merge_informative_pair(out, inf, loader.base_tf, tf, ffill=spec["ffill"])
        out = inst.populate_indicators(out, meta)
        if overrides(cls, "populate_entry_trend"):
            out = inst.populate_entry_trend(out, meta)
        elif hasattr(inst, "populate_buy_trend"):
            out = inst.populate_buy_trend(out, meta)
        if overrides(cls, "populate_exit_trend"):
            out = inst.populate_exit_trend(out, meta)
        elif hasattr(inst, "populate_sell_trend"):
            out = inst.populate_sell_trend(out, meta)
    if out is None or len(out) != n0:
        raise RunnerError(f"The strategy returned {0 if out is None else len(out)} rows but it was given {n0}. "
                          "Strategies must return the same dataframe (do not drop or add rows).")
    return out


def col(out, *names):
    for n in names:
        if n in out.columns:
            return out[n].fillna(0).astype(bool).to_numpy()
    return np.zeros(len(out), dtype=bool)


def signals_of(out):
    sig = {"enterLong": col(out, "enter_long", "buy"), "exitLong": col(out, "exit_long", "sell"),
           "enterShort": col(out, "enter_short"), "exitShort": col(out, "exit_short")}
    return sig


def _epoch_ms(df):
    return ((df["date"] - pd.Timestamp("1970-01-01", tz="UTC")) // pd.Timedelta(milliseconds=1)).to_numpy().astype("int64")


def _asof(t, known_at, values):
    """Value of the latest row whose `known_at` <= candle open time t (NaN before the first row)."""
    out = np.full(len(t), np.nan)
    if len(known_at) == 0:
        return out
    idx = np.searchsorted(known_at, t, side="right") - 1
    ok = idx >= 0
    out[ok] = values[idx[ok]]
    return out


def attach_extras(df, p):
    """Adds funding_rate and open_interest columns (NaN where no data was downloaded).
    funding_rate: last funding print at or before the candle open (rate per funding interval, e.g. 0.0001 = 0.01%).
    open_interest: last open-interest reading, only visible one full period AFTER its timestamp (conservative, no lookahead).
    Also adds volume_proxy (True for forex tick volume, which is only a proxy for real volume)."""
    t = _epoch_ms(df)
    cov = {"funding": 0.0, "oi": 0.0, "flow": 0.0}
    rows = []
    if p.get("fundingFile") and os.path.exists(p["fundingFile"]):
        rows = json.load(open(p["fundingFile"]))
    ft = np.array([r["t"] for r in rows], dtype="int64")
    fr = np.array([r["rate"] for r in rows], dtype="float64")
    df["funding_rate"] = _asof(t, ft, fr)
    rows = []
    if p.get("oiFile") and os.path.exists(p["oiFile"]):
        rows = json.load(open(p["oiFile"]))
    ot = np.array([r["t"] for r in rows], dtype="int64") + int(p.get("oiPeriodMs") or 0)
    ov = np.array([r["v"] for r in rows], dtype="float64")
    df["open_interest"] = _asof(t, ot, ov)
    df["volume_proxy"] = bool(p.get("volumeKind") == "proxy")
    if len(df):
        cov["funding"] = float(df["funding_rate"].notna().mean())
        cov["oi"] = float(df["open_interest"].notna().mean())
        if "delta" in df.columns:
            cov["flow"] = float(df["delta"].notna().mean())
    return cov


def run_pair(entry, mod, loader, pair, key, path, to_ms, extras=None):
    extras = extras or {}
    df = load_bin(path, to_ms, extras.get("flowFile"))
    cov = attach_extras(df, extras)
    loader.coverage = cov
    loader.cur_pair, loader.cur_df = pair, df
    out = advise(entry, mod, df, pair, loader)
    return df, signals_of(out)


def pick(entries, class_name):
    if not entries:
        raise RunnerError("No strategy found. Define a class that inherits IStrategy, or a function populate(df).")
    if class_name:
        for e in entries:
            if e["className"] == class_name:
                return e
        raise RunnerError(f"Class {class_name} not found in the file.")
    return entries[0]


def main(job_path):
    job = json.load(open(job_path))
    res = {"ok": True}
    t0 = time.time()
    try:
        mod = load_module(job["file"])
        entries = discover(mod)
        if job["mode"] == "inspect":
            res["strategies"] = []
            for e in entries:
                cfg, warns, params = config_of(e, mod)
                res["strategies"].append({"kind": e["kind"], "className": e["className"], "config": cfg, "warnings": warns, "params": params})
            if not entries:
                raise RunnerError("No strategy found. Define a class that inherits IStrategy, or a function populate(df).")
        else:
            entry = pick(entries, job.get("className"))
            for pname, pval in (job.get("paramOverrides") or {}).items():
                target = getattr(entry["cls"], pname, None) if entry["kind"] != "simple" else None
                if target is None or not hasattr(target, "value"):
                    raise RunnerError(f"Parameter {pname} does not exist on the strategy (parameters are IntParameter / DecimalParameter / RealParameter / CategoricalParameter attributes).")
                target.value = pval
            cfg, warns, params = config_of(entry, mod)
            res["config"], res["warnings"] = cfg, warns
            tf = job["timeframe"]
            loader = Loader(job.get("manifest", {}), tf, job.get("toMs"))
            res["pairs"] = {}
            for p in job["pairs"]:
                df, sig = run_pair(entry, mod, loader, p["pair"], p["key"], p["file"], job.get("toMs"), p)
                item = {"coverage": loader.coverage, "n": len(df), "signals": {k: np.flatnonzero(v).tolist() for k, v in sig.items()}}
                if job["mode"] == "lookahead":
                    problems = []
                    for frac in (0.4, 0.6, 0.8):
                        k = int(len(df) * frac)
                        if k < 50:
                            continue
                        loader.cur_pair, loader.cur_df = p["pair"], df.iloc[:k].reset_index(drop=True)
                        part = signals_of(advise(entry, mod, loader.cur_df, p["pair"], loader))
                        for name, arr in sig.items():
                            diff = np.flatnonzero(arr[:k] != part[name][:k])
                            if diff.size:
                                problems.append({"key": name, "cutAt": k, "differingBars": int(diff.size), "firstBar": int(diff[0])})
                    item["lookahead"] = {"ok": not problems, "problems": problems}
                res["pairs"][p["pair"]] = item
    except RunnerError as e:
        res = {"ok": False, "error": {"type": "RunnerError", "message": str(e)}}
    except Exception as e:
        tb = traceback.format_exc().strip().splitlines()
        user_lines = [l for l in tb if job["file"] in l]
        res = {"ok": False, "error": {"type": type(e).__name__, "message": str(e)[:500], "where": (user_lines[-1].strip() if user_lines else ""), "trace": tb[-6:]}}
    res["seconds"] = round(time.time() - t0, 2)
    with open(job["out"], "w") as f:
        json.dump(res, f)


if __name__ == "__main__":
    main(sys.argv[1])
