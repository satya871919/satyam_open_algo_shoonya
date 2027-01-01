"""Live tape for Smart Money: every F&O stock and Nifty, Bank Nifty, Sensex.

Prices: Yahoo's batch "spark" endpoint (20 symbols a call, 1-minute closes since the open and
the last price, 2-3 seconds behind NSE): the three indices every 4 seconds, every stock every
12 seconds. NSE's market-watch adds the official open, high, low, value traded and free-float
size once a minute; daily bars per stock (once a day) give the previous day's levels and a
normal day's range. Structure, order blocks and gaps are read from 5-minute bars built out of
the 1-minute closes. A broker WebSocket with your own key would give true ticks."""
import csv
import io
import json
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import UTC, datetime, timedelta

import numpy as np
import pandas as pd

from . import market as M
from . import smc

SPARK = "https://query2.finance.yahoo.com/v7/finance/spark?symbols={}&range=1d&interval=1m"
INDICES = {"NIFTY": "^NSEI", "BANKNIFTY": "^NSEBANK", "SENSEX": "^BSESN"}
ORIGIN = pd.Timestamp("2000-01-03 03:45", tz="UTC")

# trading groups for the sector chips: NSE's industry, split where one industry hides several stories
INSURANCE = {"SBILIFE", "HDFCLIFE", "ICICIPRULI", "ICICIGI", "LICI", "POLICYBZR", "NIACL", "GICRE", "STARHEALTH", "MAXHEALTH_X"}
CAP_MKTS = {"BSE", "MCX", "CDSL", "CAMS", "ANGELONE", "KFINTECH", "NUVAMA", "360ONE", "HDFCAMC", "NAM-INDIA", "MOTILALOFS", "IIFL", "UTIAMC", "ABSLAMC"}
PSU_BANK = {"SBIN", "BANKBARODA", "PNB", "CANBK", "UNIONBANK", "INDIANB", "BANKINDIA", "IOB", "UCOBANK", "CENTRALBK", "MAHABANK"}
DEFENCE = {"HAL", "BEL", "BDL", "MAZDOCK", "COCHINSHIP", "GRSE", "BEML", "DATAPATTNS", "SOLARINDS", "ASTRAMICRO", "PARAS", "MIDHANI"}
NEW_AGE = {"ETERNAL", "ZOMATO", "PAYTM", "NYKAA", "SWIGGY", "DELHIVERY_X", "IXIGO", "CARTRADE", "NAUKRI"}
LOGISTICS = {"DELHIVERY", "CONCOR", "BLUEDART", "TCI", "ADANIPORTS", "GMRAIRPORT", "JSWINFRA", "INDIGO"}
TELECOM = {"BHARTIARTL", "IDEA", "INDUSTOWER", "TATACOMM", "HFCL", "TEJASNET"}
GROUP = {"Oil Gas & Consumable Fuels": "OIL & GAS", "Consumer Durables": "CONSUMER", "Consumer Services": "CONSUMER", "Textiles": "CONSUMER",
         "Capital Goods": "CAP GOODS", "Construction": "CAP GOODS", "Metals & Mining": "METAL", "Construction Materials": "CEMENT",
         "Power": "POWER", "Automobile and Auto Components": "AUTO", "Healthcare": "HEALTHCARE", "Chemicals": "CHEM", "Realty": "REALTY",
         "Information Technology": "IT", "Fast Moving Consumer Goods": "FMCG", "Telecommunication": "TELECOM", "Services": "LOGISTICS",
         "Media Entertainment & Publication": "OTHERS", "Diversified": "OTHERS", "Forest Materials": "OTHERS"}
PHARMA_HINT = {"SUNPHARMA", "CIPLA", "DRREDDY", "DIVISLAB", "LUPIN", "AUROPHARMA", "ZYDUSLIFE", "ALKEM", "TORNTPHARM", "BIOCON",
               "GLENMARK", "LAURUSLABS", "MANKIND", "IPCALAB", "GRANULES", "PPLPHARMA", "AJANTPHARM", "NATCOPHARM", "ABBOTINDIA"}


def sector_of(sym, industry):
    for s, g in ((INSURANCE, "INSURANCE"), (CAP_MKTS, "CAP MKTS"), (PSU_BANK, "PSU BANK"), (DEFENCE, "DEFENCE"),
                 (NEW_AGE, "NEW-AGE"), (LOGISTICS, "LOGISTICS"), (TELECOM, "TELECOM")):
        if sym in s:
            return g
    if industry == "Financial Services":
        return "BANK" if sym.endswith("BANK") or sym in {"HDFCBANK", "ICICIBANK", "AXISBANK", "KOTAKBANK", "INDUSINDBK", "FEDERALBNK",
                                                         "IDFCFIRSTB", "BANDHANBNK", "AUBANK", "RBLBANK", "YESBANK", "CUB"} else "NBFC"
    if industry == "Healthcare":
        return "PHARMA" if sym in PHARMA_HINT else "HEALTHCARE"
    return GROUP.get(industry, "OTHERS")


STATE = {"stocks": {}, "indices": {}, "meta": {}, "daily": {}, "daily_idx": {}, "industry": {}, "trail": {},
         "time": None, "errors": 0, "slow_until": 0}
GOT, LOCK = {}, threading.Lock()


def fno_list():
    """Return Nifty 500 + F&O stocks (~500 symbols) with NSE market-watch fields."""
    out = {}
    for idx_name in ("NIFTY 500", "SECURITIES IN F&O"):
        try:
            q = urllib.parse.quote(idx_name)
            rows = M.get_json(f"https://www.nseindia.com/api/NextApi/apiClient/marketWatchApi?functionName=getIndicesData&symbol={q}")["data"]["data"]
            for r in rows:
                if r.get("series") == "EQ" and r.get("symbol"):
                    sym = r["symbol"]
                    if sym not in out:
                        out[sym] = {
                            "name": (r.get("companyName") or sym).title(),
                            "open": r.get("open"),
                            "high": r.get("dayHigh"),
                            "low": r.get("dayLow"),
                            "prev": r.get("previousClose"),
                            "ltp": r.get("lastPrice"),
                            "value_cr": round((r.get("totalTradedValue") or 0) / 1e7, 1),
                            "ffmc": r.get("ffmc") or 0,
                        }
        except Exception:
            pass
    # Fallback: ensure all ind_nifty500list.csv symbols are included even if NSE API drops one
    for sym in (STATE.get("industry") or {}):
        if sym not in out:
            out[sym] = {"name": sym, "open": None, "high": None, "low": None, "prev": None, "ltp": None, "value_cr": 0, "ffmc": 0}
    return out


def industries():
    b = M.get("https://nsearchives.nseindia.com/content/indices/ind_nifty500list.csv").decode()
    return {r["Symbol"]: r["Industry"] for r in csv.DictReader(io.StringIO(b))}


def spark(symbols):
    out = {}
    d = json.loads(M.get(SPARK.format(",".join(urllib.parse.quote(s) for s in symbols))))
    for res in d["spark"]["result"]:
        r = (res.get("response") or [None])[0]
        if not r or not r.get("timestamp"):
            continue
        s = pd.Series(r["indicators"]["quote"][0]["close"], index=pd.to_datetime(r["timestamp"], unit="s", utc=True)).dropna()
        m = r["meta"]
        out[res["symbol"]] = {"closes": s, "ltp": m.get("regularMarketPrice"), "prev": m.get("chartPreviousClose"),
                              "time": m.get("regularMarketTime")}
    return out


def fetch(ysyms):
    chunks = [ysyms[i:i + 20] for i in range(0, len(ysyms), 20)]
    if not chunks:
        return
    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = [pool.submit(spark, ch) for ch in chunks]
        for fut in as_completed(futs):
            try:
                GOT.update(fut.result())
                STATE["errors"] = 0
            except Exception as e:
                STATE["errors"] += 1
                if "429" in str(e):
                    STATE["slow_until"] = time.time() + 120      # Yahoo asks us to slow down: do
                    return


def daily_bars(y, rng="3mo"):
    d = M.get_json(f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(y)}?interval=1d&range={rng}")["chart"]["result"][0]
    o = d["indicators"]["quote"][0]
    return pd.DataFrame({k: o[k] for k in ("open", "high", "low", "close", "volume")},
                        index=pd.to_datetime(d["timestamp"], unit="s", utc=True)).dropna(subset=["close"])


def _load_one_daily(s, today):
    try:
        df = daily_bars(s + ".NS")
        past = df[[t.tz_convert(M.IST).date() < today for t in df.index]]
        if len(past) >= 15:
            rng = (past["high"] - past["low"]) / past["close"] * 100
            return s, {"pdh": float(past["high"].iloc[-1]), "pdl": float(past["low"].iloc[-1]),
                       "pdc": float(past["close"].iloc[-1]), "range": float(rng.iloc[-20:].mean())}
    except Exception:
        pass
    return s, None


def load_daily(symbols, log=print):
    out, today = {}, M.now_ist().date()
    done = 0
    with ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(_load_one_daily, s, today) for s in symbols]
        for fut in as_completed(futs):
            sym, val = fut.result()
            if val is not None:
                out[sym] = val
            if done % 50 == 0:
                log(f"daily levels {done}/{len(symbols)}")
            done += 1
    return out


def bars5(closes, open_px=None):
    if closes is None or len(closes) == 0:
        return None
    df = closes.resample("5min", origin=ORIGIN).agg(["first", "max", "min", "last"]).dropna()
    df.columns = ["open", "high", "low", "close"]
    if open_px and len(df):
        df.iloc[0, 0] = open_px
        df.iloc[0, 1] = max(df.iloc[0, 1], open_px)
        df.iloc[0, 2] = min(df.iloc[0, 2], open_px)
    df["volume"] = 0.0
    return df


def path(closes, base):
    if closes is None or not base:
        return []
    m, _ = M.session_minutes(closes.index)
    return [[int(a), round(float(b), 3)] for a, b in zip(m, (closes.values / base - 1) * 100, strict=True) if 0 <= a <= 375]


def _read(df, daily=None):
    try:
        r = smc.read(df, 2, daily) if df is not None and len(df) >= 12 else None
    except Exception:
        return None
    if not r:
        return None
    st = r["structure"]["last"]
    return {"struct": st and {"type": st["type"], "dir": st["dir"], "time": st["time"]},
            "ob": (r["order_blocks"] or [None])[0], "fvg": (r["fvgs"] or [None])[0], "liq": r["liquidity"],
            "ev": [[int(M.session_minutes(pd.DatetimeIndex([pd.Timestamp(e["time"], unit="s", tz="UTC")]))[0][0]), 1 if e["dir"] == "bull" else -1]
                   for e in r["chart"]["events"] if e["time"] >= int(df.index[0].timestamp())]}


def _broker_boost(stocks, idx=None):
    """Overlay real-time Shoonya + Fyers quotes onto indices and active F&O stocks (removes Yahoo 15m delay)."""
    try:
        from services.hybrid_data_router import get_hybrid_multiquotes

        items: list[tuple[str, str]] = []
        if idx:
            if "NIFTY" in idx:
                items.append(("NIFTY", "NSE_INDEX"))
            if "BANKNIFTY" in idx:
                items.append(("BANKNIFTY", "NSE_INDEX"))
            if "SENSEX" in idx:
                items.append(("SENSEX", "BSE_INDEX"))

        if stocks:
            top_syms = [
                r["sym"]
                for r in sorted(stocks.values(), key=lambda x: -(x.get("value_cr") or 0))[:150]
            ]
            items.extend((s, "NSE") for s in top_syms)

        if not items:
            return

        quotes = get_hybrid_multiquotes(items)
        if idx:
            for k, exch in (("NIFTY", "NSE_INDEX"), ("BANKNIFTY", "NSE_INDEX"), ("SENSEX", "BSE_INDEX")):
                q = quotes.get((k, exch))
                row = idx.get(k)
                if row and q and q.get("ltp"):
                    row["ltp"] = round(float(q["ltp"]), 2)
                    if q.get("pct") is not None:
                        row["pct"] = q["pct"]
                    row["delay"] = 0

        if stocks:
            for (sym, exch), q in quotes.items():
                if exch != "NSE":
                    continue
                row = stocks.get(sym)
                if not row or not q.get("ltp"):
                    continue
                ltp = float(q["ltp"])
                row["ltp"] = round(ltp, 2)
                if q.get("pct") is not None:
                    row["pct"] = q["pct"]
                opn = q.get("open")
                if opn and float(opn) > 0:
                    fo = (ltp / float(opn) - 1) * 100
                    row["from_open"] = round(fo, 2)
                    dly = STATE["daily"].get(sym)
                    row["disp"] = round(fo / ((dly or {}).get("range") or 2.0), 2)
    except Exception:
        pass


def cycle(stocks_too, structure):
    meta = STATE["meta"]
    syms = list(meta)
    fetch(([s + ".NS" for s in syms] if stocks_too else []) + list(INDICES.values()))
    now_m = M.minute_now()
    pending_reads = []
    if stocks_too:
        stocks = {}
        for s in syms:
            g, nse, dly = GOT.get(s + ".NS"), meta[s], STATE["daily"].get(s)
            ltp = (g or {}).get("ltp") or nse.get("ltp")
            prev = nse.get("prev") or (g or {}).get("prev")
            cl = g["closes"] if g else None
            opn = nse.get("open") or (float(cl.iloc[0]) if cl is not None and len(cl) else None)
            if not (ltp and prev and opn):
                continue
            fo = (ltp / opn - 1) * 100
            ind = STATE["industry"].get(s, "")
            row = {"sym": s, "name": nse["name"], "sector": sector_of(s, ind), "ltp": round(ltp, 2), "pct": round((ltp / prev - 1) * 100, 2),
                   "from_open": round(fo, 2), "disp": round(fo / ((dly or {}).get("range") or 2.0), 2), "path": path(cl, opn),
                   "value_cr": nse.get("value_cr"), "ffmc": nse.get("ffmc", 0)}
            b = bars5(cl, opn)
            if b is not None:
                row["bars"] = [[round(float(x), 2) for x in r] for r in b[["open", "high", "low", "close"]].values]
            if dly:
                row["pdh"], row["pdl"] = round(dly["pdh"], 2), round(dly["pdl"], 2)
                row["liq"] = [k for k, hit in (("PDH", (nse.get("high") or 0) > dly["pdh"]), ("PDL", 0 < (nse.get("low") or 1e12) < dly["pdl"])) if hit]
            old = STATE["stocks"].get(s, {})
            row["read"] = old.get("read")
            if structure or "read" not in old:
                pending_reads.append((s, b))
            # where the stock stood 15 minutes ago, for the bead's trail
            p = row["path"]
            row["trail"] = next((v for m, v in reversed(p) if m <= now_m - 15), None) if p else None
            stocks[s] = row
        bull = sorted([r for r in stocks.values() if r["from_open"] > 0], key=lambda r: -r["disp"])
        bear = sorted([r for r in stocks.values() if r["from_open"] <= 0], key=lambda r: r["disp"])
        for i, r in enumerate(bull):
            r["rank"], r["side"] = i + 1, "bull"
        for i, r in enumerate(bear):
            r["rank"], r["side"] = i + 1, "bear"
    else:
        stocks = STATE["stocks"]
    idx = {}
    for k, y in INDICES.items():
        g = GOT.get(y)
        if not g or not g["ltp"]:
            continue
        cl = g["closes"]
        base = float(cl.iloc[0]) if len(cl) else g["ltp"]
        b = bars5(cl, base)
        old = STATE["indices"].get(k, {})
        rd = _read(b, STATE["daily_idx"].get(k)) if structure or not old.get("read") else old.get("read")
        idx[k] = {"ltp": round(g["ltp"], 2), "pct": round((g["ltp"] / g["prev"] - 1) * 100, 2) if g["prev"] else None,
                  "from_open": round((g["ltp"] / base - 1) * 100, 2), "path": path(cl, base),
                  "bars": [[round(float(x), 2) for x in r] for r in b[["open", "high", "low", "close"]].values] if b is not None else [],
                  "read": rd, "expiry": next_expiry(k), "delay": int(time.time() - g["time"]) if g.get("time") else None}
    # Publish prices & rankings immediately so the UI is never blank while broker/SMC enrich runs.
    with LOCK:
        STATE.update(stocks=stocks, indices=idx, time=datetime.now(UTC).isoformat(timespec="seconds"))
    # Overlay real-time Shoonya + Flattrade + Fyers quotes onto indices and top active stocks.
    _broker_boost(stocks if stocks_too else None, idx)
    with LOCK:
        STATE.update(stocks=stocks, indices=idx, time=datetime.now(UTC).isoformat(timespec="seconds"))
    # Compute Smart Money structure (BOS/CHoCH/OB/FVG) in the background after prices are live.
    if pending_reads:
        for i, (s, b) in enumerate(pending_reads):
            rd = _read(b)
            row = stocks.get(s)
            if row is not None:
                row["read"] = rd and {k: rd[k] for k in ("struct", "ob", "fvg", "ev")}
            if (i + 1) % 50 == 0:
                with LOCK:
                    STATE["time"] = datetime.now(UTC).isoformat(timespec="seconds")
        with LOCK:
            STATE.update(stocks=stocks, time=datetime.now(UTC).isoformat(timespec="seconds"))


def next_expiry(key):
    """Nifty weekly Tuesday, Bank Nifty last Tuesday of the month, Sensex weekly Thursday."""
    hol = M.holidays()
    d = M.now_ist().date()
    for k in range(45):
        x = d + timedelta(days=k)
        if x.weekday() != (3 if key == "SENSEX" else 1):
            continue
        if key == "BANKNIFTY" and (x + timedelta(days=7)).month == x.month:
            continue
        e = x
        while not M.is_trading_day(e, hol):
            e -= timedelta(days=1)
        if e >= d:
            return e.isoformat()
    return None


def snapshot(paths=True):
    with LOCK:
        stocks = list(STATE["stocks"].values())
        idx = dict(STATE["indices"])
    if not paths:
        stocks = [{k: v for k, v in r.items() if k != "path"} for r in stocks]
    secs = {}
    for r in stocks:
        secs.setdefault(r["sector"], []).append(r)
    sectors = sorted([{"name": k, "pct": round(float(np.mean([r["pct"] for r in v])), 2), "up": sum(r["pct"] > 0 for r in v),
                       "down": sum(r["pct"] < 0 for r in v), "n": len(v)} for k, v in secs.items()], key=lambda s: -s["pct"])
    return {"time": STATE["time"], "market": M.market_status(), "errors": STATE["errors"], "indices": idx, "stocks": stocks,
            "sectors": sectors, "bull": [r["sym"] for r in sorted(stocks, key=lambda r: r.get("rank", 999)) if r.get("side") == "bull"],
            "bear": [r["sym"] for r in sorted(stocks, key=lambda r: r.get("rank", 999)) if r.get("side") == "bear"]}


def quote(sym):
    """Fresh last price of one symbol (prefers Shoonya API if connected, else Yahoo)."""
    try:
        from market_lab import shoonya_bridge as SB

        sq = SB.fetch_quote(sym)
        if sq and sq.get("ltp"):
            return {"ltp": sq["ltp"], "time": int(time.time()), "prev": sq.get("prev"), "source": sq.get("source")}
    except Exception:
        pass
    y = INDICES.get(sym, sym if sym.startswith("^") else sym + ".NS")
    m = M.get_json(f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(y)}?interval=1m&range=1d", 8)["chart"]["result"][0]["meta"]
    return {"ltp": m.get("regularMarketPrice"), "time": m.get("regularMarketTime"), "prev": m.get("chartPreviousClose"), "source": "yahoo"}


_CHART_CACHE = {}
_TIP_CACHE = {}


def _vp_summary(df):
    if df is None or len(df) == 0:
        return None
    sl = df.iloc[-120:]
    lo, hi = float(sl["low"].min()), float(sl["high"].max())
    if not (hi > lo):
        return None
    n_bins = 28
    step = (hi - lo) / n_bins
    bins = [{"lo": lo + i * step, "hi": lo + (i + 1) * step, "mid": lo + (i + 0.5) * step, "tot": 0.0} for i in range(n_bins)]
    buy_v = 0.0
    sell_v = 0.0
    tot_v = 0.0
    bar_deltas = []
    for _, r in sl.iterrows():
        v = float(r.get("volume", 0) or 0)
        tot_v += v
        if float(r["close"]) >= float(r["open"]):
            buy_v += v
            bar_deltas.append(v)
        else:
            sell_v += v
            bar_deltas.append(-v)
        idx = max(0, min(n_bins - 1, int(((float(r["close"]) - lo) / (hi - lo)) * n_bins)))
        bins[idx]["tot"] += v
    poc_i = max(range(n_bins), key=lambda i: bins[i]["tot"])
    va_vol = bins[poc_i]["tot"]
    l_i, r_i = poc_i, poc_i
    while tot_v > 0 and va_vol < tot_v * 0.7 and (l_i > 0 or r_i < n_bins - 1):
        lv = bins[l_i - 1]["tot"] if l_i > 0 else -1
        rv = bins[r_i + 1]["tot"] if r_i < n_bins - 1 else -1
        if lv >= rv and l_i > 0:
            l_i -= 1
            va_vol += lv
        elif r_i < n_bins - 1:
            r_i += 1
            va_vol += rv
        else:
            break
    last_c = float(sl["close"].iloc[-1])
    buy_pct = round((buy_v / tot_v) * 100) if tot_v > 0 else 50
    delta_cr = ((buy_v - sell_v) * last_c) / 1e7
    tail = bar_deltas[-3:]
    tail_abs = sum(abs(x) for x in tail)
    book_imb_pct = round((sum(tail) / tail_abs) * 100.0, 2) if tail_abs > 0 else None
    return {"poc": round(bins[poc_i]["mid"], 2), "val": round(bins[l_i]["lo"], 2), "vah": round(bins[r_i]["hi"], 2),
            "buy_pct": buy_pct, "delta_cr": round(delta_cr, 2), "book_imb_pct": book_imb_pct}


def tip(sym):
    """Fast hover-card summary for one symbol (cached 45s; tries Shoonya 3d then Yahoo 5d)."""
    now = time.time()
    cached = _TIP_CACHE.get(sym)
    if cached and now - cached[0] < 45:
        return cached[1]
    ch_cached = _CHART_CACHE.get((sym, "5m"))
    def _with_depth(payload: dict) -> dict:
        if payload.get("order_book") is None:
            depth = None
            try:
                from market_lab import shoonya_bridge as SB

                depth = SB.fetch_depth(sym)
            except Exception:
                depth = None
            if depth is not None:
                depth["estimated"] = False
                payload["order_book"] = depth
            elif payload.get("book_imb_pct") is not None:
                payload["order_book"] = {
                    "imbalance_pct": payload["book_imb_pct"],
                    "estimated": True,
                }
        return payload

    if ch_cached and now - ch_cached[0] < 45:
        d = ch_cached[1]
        r = d.get("read") or {}
        c_df = pd.DataFrame(d["candles"]) if d.get("candles") else None
        vp = _vp_summary(c_df)
        res = _with_depth({"sym": sym, "ltp": d.get("ltp"), "source": d.get("source", "live"), "vwap": r.get("vwap"),
                           "order_blocks": r.get("order_blocks") or [], **(vp or {})})
        _TIP_CACHE[sym] = (now, res)
        return res
    y = INDICES.get(sym, sym if sym.startswith("^") else sym + ".NS")
    df = None
    ltp = None
    source = "yahoo"
    try:
        from market_lab import shoonya_bridge as SB

        sdf, src = SB.fetch_history_with_source(sym, "5m", lookback_days=3, allow_fyers=True)
        if sdf is not None and len(sdf) >= 5:
            df = sdf
            ltp = float(df["close"].iloc[-1])
            source = src or "shoonya"
    except Exception:
        df = None
    if df is None:
        try:
            d = M.get_json(f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(y)}?interval=5m&range=5d", 6)["chart"]["result"][0]
            o = d["indicators"]["quote"][0]
            df = pd.DataFrame({k: o[k] for k in ("open", "high", "low", "close", "volume")},
                              index=pd.to_datetime(d["timestamp"], unit="s", utc=True)).dropna(subset=["open", "high", "low", "close"])
            df["volume"] = df["volume"].fillna(0)
            ltp = d["meta"].get("regularMarketPrice")
        except Exception:
            df = None
    if df is None or len(df) < 5:
        with LOCK:
            st = STATE["stocks"].get(sym) or {}
        bars = st.get("bars") or []
        vp = None
        if len(bars) >= 3:
            b_df = pd.DataFrame(bars, columns=["open", "high", "low", "close"])
            b_df["volume"] = 1.0
            vp = _vp_summary(b_df)
        return {"sym": sym, "ltp": st.get("ltp"), "source": "live", "vwap": None,
                "order_blocks": [st["read"]["ob"]] if st.get("read") and st["read"].get("ob") else [],
                **(vp or {})}
    rd = smc.read(df, 2, None) if len(df) >= 30 else None
    vp = _vp_summary(df)
    res = _with_depth({"sym": sym, "ltp": ltp or float(df["close"].iloc[-1]), "source": source,
                       "vwap": rd.get("vwap") if rd else None,
                       "order_blocks": (rd.get("order_blocks") or []) if rd else [],
                       **(vp or {})})
    _TIP_CACHE[sym] = (now, res)
    return res


def chart(sym, tf="5m"):
    now = time.time()
    cached = _CHART_CACHE.get((sym, tf))
    if cached and now - cached[0] < 15:
        return cached[1]
    y = INDICES.get(sym, sym if sym.startswith("^") else sym + ".NS")
    df = None
    ltp = None
    prev = None
    source = "yahoo"
    try:
        from market_lab import shoonya_bridge as SB

        sdf, src = SB.fetch_history_with_source(sym, tf, allow_fyers=True)
        if sdf is not None and len(sdf) >= 5:
            df = sdf
            ltp = float(df["close"].iloc[-1])
            sq = SB.fetch_quote(sym)
            if sq:
                ltp = sq.get("ltp") or ltp
                prev = sq.get("prev")
            source = src or "shoonya"
    except Exception:
        df = None

    if df is None:
        y_tf = "1m" if tf == "3m" else tf
        rng = {"1m": "5d", "5m": "1mo", "15m": "60d", "60m": "2y", "1d": "5y"}.get(y_tf, "1mo")
        d = M.get_json(f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(y)}?interval={y_tf}&range={rng}")["chart"]["result"][0]
        o = d["indicators"]["quote"][0]
        df = pd.DataFrame({k: o[k] for k in ("open", "high", "low", "close", "volume")},
                          index=pd.to_datetime(d["timestamp"], unit="s", utc=True)).dropna(subset=["open", "high", "low", "close"])
        df["volume"] = df["volume"].fillna(0)
        if tf == "3m" and len(df):
            df = df.resample("3min").agg({"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}).dropna(subset=["open", "high", "low", "close"])
        m = d["meta"]
        ltp = m.get("regularMarketPrice")
        prev = m.get("chartPreviousClose")

    daily = None
    if tf != "1d":
        try:
            daily = daily_bars(y)
        except Exception:
            pass
    rd = smc.read(df, 2 if tf in ("1m", "5m") else 3, daily) if len(df) >= 30 else None
    out = {"sym": sym, "tf": tf, "ltp": ltp, "prev": prev, "source": source,
           "candles": [{"time": int(t.timestamp()), "open": float(r.open), "high": float(r.high), "low": float(r.low), "close": float(r.close), "volume": float(r.volume)}
                       for t, r in df.iterrows()], "read": rd}
    _CHART_CACHE[(sym, tf)] = (now, out)
    return out


def run(log=print):
    last = {"day": None, "nse": 0, "stocks": 0, "struct": 0}
    while True:
        try:
            today = M.now_ist().date()
            if last["day"] != today:
                STATE["industry"] = industries()
                STATE["meta"] = fno_list()
                last.update(day=today, nse=time.time())
                log(f"{len(STATE['meta'])} Nifty500/F&O stocks; loading daily levels")
                STATE["daily_idx"] = {}
                for k, y in INDICES.items():
                    try:
                        STATE["daily_idx"][k] = daily_bars(y)
                    except Exception:
                        pass
                cycle(True, True)                 # show prices before the slow daily levels arrive
                STATE["daily"] = load_daily(list(STATE["meta"]), log)
            live = M.is_open()
            if time.time() - last["nse"] >= (60 if live else 1800):
                try:
                    STATE["meta"] = fno_list() or STATE["meta"]
                except Exception as e:
                    log(f"NSE list: {e}")
                last["nse"] = time.time()
            slow = time.time() < STATE["slow_until"]
            every = 8 if live and not slow else 60 if live else 300
            if time.time() - last["stocks"] >= every:
                st = time.time() - last["struct"] >= 60
                cycle(True, st)
                last["stocks"] = time.time()
                if st:
                    last["struct"] = time.time()
            elif live and not slow:
                cycle(False, False)
        except Exception as e:
            log(f"feed: {e}")
        time.sleep(4 if M.is_open() else 60)
