"""Market Lab Blueprint.

Integrates the Market Lab NSE analytics engine (Smart Money F&O tape,
Sector Map, Swing/Intraday Strategy Lab, and Company Research Notes) into
OpenAlgo, using Shoonya API live quotes and historical candles when
authenticated and falling back to public NSE/Yahoo feeds otherwise.
"""

from __future__ import annotations

import json
import math
import threading
import time
import urllib.parse
from pathlib import Path

import numpy as np
import pandas as pd
from flask import Blueprint, Response, jsonify, request, send_from_directory

from limiter import limiter
from utils.logging import get_logger
from utils.session import check_session_validity

logger = get_logger(__name__)

market_lab_bp = Blueprint("market_lab_bp", __name__)

_WEB_DIR = Path(__file__).resolve().parent.parent / "market_lab" / "web"
_BOOT_LOCK = threading.Lock()
_BOOTED = False
_C: dict = {}


def _ensure_booted() -> None:
    """Start Market Lab background data threads once on first use."""
    global _BOOTED
    if _BOOTED:
        return
    with _BOOT_LOCK:
        if _BOOTED:
            return
        try:
            from market_lab.lab import live as LV
            from market_lab.lab import swing_live as SW
            from market_lab.sm import feed as F
            from market_lab.sx import live as L
            from market_lab.sx import news as N
            from market_lab.sx import universe as U

            def _log(msg: str) -> None:
                logger.info("[market-lab] %s", msg)

            U.U["list"] = U.nifty500()
            if U.CLS.exists():
                U.U["cls"] = json.loads(U.CLS.read_text())

            threading.Thread(target=L.run, kwargs={"log": _log}, daemon=True).start()
            threading.Thread(target=F.run, kwargs={"log": _log}, daemon=True).start()
            threading.Thread(target=LV.run, kwargs={"log": _log}, daemon=True).start()
            threading.Thread(target=SW.run, kwargs={"log": _log}, daemon=True).start()

            def _slow() -> None:
                while True:
                    try:
                        U.build_classification(_log)
                        U.build_history(_log)
                    except Exception as exc:
                        _log(f"universe: {exc}")
                    time.sleep(3600)

            def _warm() -> None:
                while True:
                    try:
                        N.warm([s["name"] for s in U.SECTORS])
                        _C["mk"] = (time.time(), N.market())
                    except Exception as exc:
                        _log(f"news: {exc}")
                    time.sleep(600)

            threading.Thread(target=_slow, daemon=True).start()
            threading.Thread(target=_warm, daemon=True).start()
            _BOOTED = True
        except Exception as exc:
            logger.exception("Failed to boot Market Lab background threads: %s", exc)


def _cached(key, secs, fn):
    if key in _C and time.time() - _C[key][0] < secs:
        return _C[key][1]
    v = fn()
    _C[key] = (time.time(), v)
    return v


def _r2(x):
    return None if x is None or (isinstance(x, float) and np.isnan(x)) else round(float(x), 2)


def _sec_members(sec):
    from market_lab.sx import live as L
    from market_lab.sx import universe as U

    return U.members(sec, list((L.S["members"].get(sec["index"]) or {}).keys()))


def _series_for(sec):
    from market_lab.sx import universe as U

    h = U.U["hist"].get("IDX:" + sec["index"])
    if h is not None and len(h) > 70:
        return h["close"].iloc[-70:] / h["close"].iloc[-70] * 100
    return U.sector_series(_sec_members(sec))


def _all_series():
    from market_lab.sx import market as M
    from market_lab.sx import universe as U

    return _cached(
        ("series", M.now_ist().date().isoformat(), len(U.U["hist"])),
        3600,
        lambda: {s["name"]: _series_for(s) for s in U.SECTORS},
    )


def _nifty_hist():
    from market_lab.sx import universe as U

    h = U.U["hist"].get("IDX:NIFTY 50")
    return h["close"] if h is not None else None


def _ret(series, n):
    if series is None or len(series) <= n:
        return None
    return float(series.iloc[-1] / series.iloc[-1 - n] - 1) * 100


def _sector_move(sec, rng):
    from market_lab.sx import live as L

    ix = L.index_value(sec["index"])
    if rng == "today":
        return ix.get("pct")
    if rng in ("w1", "m1") and ix.get(rng) is not None:
        return ix.get(rng)
    s = _all_series().get(sec["name"])
    return _ret(s, {"w1": 5, "m1": 21, "m3": 63}[rng])


def _nifty_move(rng):
    from market_lab.sx import live as L

    ix = L.index_value("NIFTY 50")
    if rng == "today":
        return ix.get("pct")
    if rng in ("w1", "m1") and ix.get(rng) is not None:
        return ix[rng]
    return _ret(_nifty_hist(), {"w1": 5, "m1": 21, "m3": 63}[rng])


def _ranks_now(rng):
    from market_lab.sx import universe as U

    v = {s["name"]: _sector_move(s, rng) for s in U.SECTORS}
    order = sorted([k for k in v if v[k] is not None], key=lambda k: -v[k])
    return {k: i + 1 for i, k in enumerate(order)}, v


def _rank_history(name, weeks=10):
    ser = _all_series()
    out = []
    for w in range(weeks, -1, -1):
        end = -1 - w * 5
        vals = {}
        for k, s in ser.items():
            if s is not None and len(s) > 22 - end:
                vals[k] = float(s.iloc[end] / s.iloc[end - 21] - 1)
        order = sorted(vals, key=lambda k: -vals[k])
        if name in order:
            out.append({"date": str(ser[name].index[end].date()), "rank": order.index(name) + 1})
    return out


def _themes():
    from market_lab.sx import live as L
    from market_lab.sx import universe as U

    nifty = (L.index_value("NIFTY 50") or {}).get("pct") or 0
    by = {}
    for s, c in U.U["cls"].items():
        p = L.price(s)
        if c.get("basic") and p.get("pct") is not None:
            by.setdefault(c["basic"], []).append((s, p["pct"], c.get("sector")))
    out = []
    for b, rows in by.items():
        if len(rows) < 5:
            continue
        mid = float(np.median([r[1] for r in rows]))
        out.append(
            {
                "name": b,
                "parent": rows[0][2],
                "n": len(rows),
                "beat": sum(r[1] > nifty for r in rows),
                "pct": round(mid, 2),
            }
        )
    return sorted([t for t in out if t["pct"] > nifty], key=lambda t: -t["pct"])[:8]


def _since(sec_name, iso):
    from market_lab.sx import live as L
    from market_lab.sx import market as M
    from market_lab.sx import universe as U

    s = _all_series().get(sec_name)
    if s is None:
        return None
    d = pd.Timestamp(iso).tz_convert(M.IST).tz_localize(None).normalize()
    before = s[s.index < d]
    if not len(before):
        return None
    today = L.index_value(next(x["index"] for x in U.SECTORS if x["name"] == sec_name)).get("pct") or 0
    return round((float(s.iloc[-1] / before.iloc[-1]) * (1 + today / 100) - 1) * 100, 2)


def _pins(items, dates):
    from market_lab.sx import market as M

    out = {}
    ds = [pd.Timestamp(d) for d in dates]
    for h in items:
        t = pd.Timestamp(h["time"]).tz_convert(M.IST).tz_localize(None).normalize()
        cand = [d for d in ds if d <= t]
        if not cand:
            continue
        k = str(cand[-1].date())
        out.setdefault(k, []).append(
            {"tag": h["tag"][0], "title": h["title"], "source": h["source"], "link": h["link"]}
        )
    return out


def _rel_chart(a, b, items):
    if a is None or b is None:
        return None
    df = pd.concat([a, b], axis=1).ffill().dropna().iloc[-55:]
    if len(df) < 5:
        return None
    df = df / df.iloc[0] * 100
    dates = [str(d.date()) for d in df.index]
    return {
        "dates": dates,
        "a": [_r2(x) for x in df.iloc[:, 0]],
        "b": [_r2(x) for x in df.iloc[:, 1]],
        "pins": _pins(items, dates),
    }


def _horizon(rng):
    from market_lab.sx import live as L
    from market_lab.sx import news as N
    from market_lab.sx import universe as U

    rk, vals = _ranks_now(rng)
    first = L.S["day"]["snaps"][0]["sec"] if L.S["day"]["snaps"] else {}
    rk_open = {k: i + 1 for i, k in enumerate(sorted(first, key=lambda k: -first[k]))} if first else {}
    snaps = L.S["day"]["snaps"]
    secs = []
    for sec in U.SECTORS:
        mem = _sec_members(sec)
        size = sum((L.S["stocks"].get(s) or {}).get("ffmc", 0) for s in mem)
        ix = L.index_value(sec["index"])
        v = vals.get(sec["name"])
        trail = None
        if rng == "today" and len(snaps) > 6:
            trail = snaps[-7]["sec"].get(sec["name"])
        secs.append(
            {
                "name": sec["name"],
                "index": sec["index"],
                "group": sec["group"],
                "v": _r2(v),
                "size": size,
                "n": len(mem),
                "rank": rk.get(sec["name"]),
                "rank_open": rk_open.get(sec["name"]),
                "trail": _r2(trail),
                "live": bool(ix.get("live")),
                "path": [[s["m"], s["sec"].get(sec["name"])] for s in snaps] if rng == "today" else [],
            }
        )
    climb = [
        {"name": s["name"], "from": s["rank_open"], "to": s["rank"]}
        for s in secs
        if s["rank_open"] and s["rank"]
    ]
    if rng != "today":
        prev = {}
        for sec in U.SECTORS:
            sr = _all_series().get(sec["name"])
            n = {"w1": 5, "m1": 21, "m3": 63}[rng]
            if sr is not None and len(sr) > n + 6:
                prev[sec["name"]] = float(sr.iloc[-6] / sr.iloc[-6 - n] - 1)
        order = sorted(prev, key=lambda k: -prev[k])
        climb = [{"name": k, "from": order.index(k) + 1, "to": rk[k]} for k in order if k in rk]
    news = []
    for sec in U.SECTORS:
        for h in N.sector(sec["name"], wait=False)[:4]:
            news.append({**h, "sector": sec["name"]})
    news.sort(key=lambda h: h["time"], reverse=True)
    for h in news[:14]:
        h["since"] = _since(h["sector"], h["time"])
    mk = _C.get("mk", (0, []))[1]
    n = _nifty_hist()
    chart = None
    if n is not None:
        c = n.iloc[-60:]
        dates = [str(d.date()) for d in c.index]
        chart = {"dates": dates, "a": [_r2(x) for x in c], "pins": _pins(mk + news, dates)}
    return {
        "range": rng,
        "nifty": {"v": _r2(_nifty_move(rng)), "last": L.index_value("NIFTY 50").get("last")},
        "sectors": secs,
        "groups": U.GROUPS,
        "climb": climb,
        "themes": _themes() if rng == "today" else [],
        "news": news[:14],
        "chart": chart,
        "snaps": [{"m": s["m"], "nifty": s["nifty"]} for s in snaps],
    }


def _stock_row(s, c=None):
    from market_lab.sx import live as L
    from market_lab.sx import universe as U

    c = c or U.U["cls"].get(s, {})
    p = L.price(s)
    st = U.stats(s)
    ltp = p.get("ltp")
    vr = (p.get("volume") or 0) / st["vol60"] if st.get("vol60") else None
    return {
        "sym": s,
        "name": (c.get("name") or p.get("name") or s),
        "group": c.get("industry") or "Other",
        "basic": c.get("basic"),
        "ltp": _r2(ltp),
        "pct": _r2(p.get("pct")),
        "mcap": c.get("mcap") or p.get("ffmc") or 0,
        "live": bool(p.get("live")),
        "w1": _r2(st.get("w1")),
        "m1": _r2(st.get("m1")),
        "m3": _r2(st.get("m3")),
        "above50": (ltp > st["dma50"]) if ltp and st.get("dma50") else None,
        "near_high": bool(ltp and st.get("high52") and ltp >= st["high52"] * 0.95),
        "vol_ratio": _r2(vr),
        "high52": _r2(c.get("high52") or st.get("high52")),
        "dma50": _r2(st.get("dma50")),
    }


def _sector_view(name, rng):
    from market_lab.sx import live as L
    from market_lab.sx import news as N
    from market_lab.sx import universe as U

    sec = next((x for x in U.SECTORS if x["name"].lower() == name.lower()), None)
    if not sec:
        return {"error": "unknown sector"}
    mem = _sec_members(sec)
    L.focus(mem)
    rows = [_stock_row(s) for s in mem]
    rows = [r for r in rows if r["ltp"]]
    groups = {}
    for r in rows:
        groups.setdefault(r["group"], []).append(r)
    glist = [
        {
            "name": g,
            "n": len(v),
            "mid": _r2(np.median([r["pct"] for r in v if r["pct"] is not None])),
            "above50": sum(bool(r["above50"]) for r in v),
            "stocks": sorted(v, key=lambda r: -(r["mcap"] or 0)),
        }
        for g, v in groups.items()
    ]
    glist.sort(key=lambda g: -sum(r["mcap"] or 0 for r in g["stocks"]))
    if len(glist) > 6:
        rest = [r for g in glist[5:] for r in g["stocks"]]
        glist = glist[:5] + [
            {
                "name": "Other index members",
                "n": len(rest),
                "mid": _r2(np.median([r["pct"] for r in rest])),
                "above50": sum(bool(r["above50"]) for r in rest),
                "stocks": rest,
            }
        ]
    ix = L.index_value(sec["index"])
    rk, _ = _ranks_now("today")
    snaps = L.S["day"]["snaps"]
    first = snaps[0]["sec"] if snaps else {}
    rk_open = sorted(first, key=lambda k: -first[k]).index(sec["name"]) + 1 if sec["name"] in first else None
    ix_mem = set((L.S["members"].get(sec["index"]) or {}).keys())
    own = set(U.members(sec))
    others = []
    for s in sorted(ix_mem - own):
        o = next((x for x in U.SECTORS if x is not sec and s in U.members(x)), None)
        if o:
            p = L.price(s)
            others.append({"sym": s, "sector": o["name"], "ltp": _r2(p.get("ltp")), "pct": _r2(p.get("pct"))})
    ser = _all_series().get(sec["name"])
    wk_above = 0
    for r in rows:
        h = U.U["hist"].get(r["sym"])
        if h is not None and len(h) > 56:
            wk_above += int(h["close"].iloc[-6] > h["close"].iloc[-56:-6].mean())
    news = N.sector(sec["name"])
    for h in news:
        h["since"] = _since(sec["name"], h["time"])
    mid = _r2(np.median([r["pct"] for r in rows if r["pct"] is not None])) if rows else None
    nifty_pe = (L.S["indices"].get("NIFTY 50") or {}).get("pe")
    return {
        "name": sec["name"],
        "index": sec["index"],
        "group": sec["group"],
        "ix": {
            "last": ix.get("last"),
            "pct": ix.get("pct"),
            "w1": _r2(_sector_move(sec, "w1")),
            "m1": _r2(_sector_move(sec, "m1")),
            "m3": _r2(_sector_move(sec, "m3")),
            "pe": ix.get("pe"),
            "live": bool(ix.get("live")),
        },
        "nifty": {
            "pct": _r2(_nifty_move("today")),
            "w1": _r2(_nifty_move("w1")),
            "m1": _r2(_nifty_move("m1")),
            "m3": _r2(_nifty_move("m3")),
            "pe": nifty_pe,
        },
        "rank": rk.get(sec["name"]),
        "rank_open": rk_open,
        "n": len(rows),
        "middle": mid,
        "groups": glist,
        "others": others[:14],
        "rank_hist": _rank_history(sec["name"]),
        "inside": {
            "above50": sum(bool(r["above50"]) for r in rows),
            "above50_wk": wk_above,
            "rose_week": sum((r["w1"] or 0) > 0 for r in rows),
            "near_high": sum(bool(r["near_high"]) for r in rows),
            "busy": sum((r["vol_ratio"] or 0) > 1.5 for r in rows),
            "n": len(rows),
        },
        "movers": sorted([r for r in rows if r["w1"] is not None], key=lambda r: -r["w1"])[:6],
        "laggards": sorted([r for r in rows if r["w1"] is not None], key=lambda r: r["w1"])[:4],
        "news": news[:10],
        "chart": _rel_chart(ser, _nifty_hist(), news),
    }


def _stock_view(sym):
    from market_lab.sx import live as L
    from market_lab.sx import news as N
    from market_lab.sx import universe as U

    sym = sym.upper()
    c = U.U["cls"].get(sym) or {}
    try:
        q = _cached(("q", sym), 30, lambda: U.quote(sym))
    except Exception:
        q = {}
    c = {
        **c,
        **{
            k: v
            for k, v in q.items()
            if v is not None
            and k in ("delivery", "volume", "pe", "high52", "low52", "mcap", "name", "basic", "industry", "sector")
        },
    }
    row = _stock_row(sym, c)
    sec = next((x for x in U.SECTORS if sym in _sec_members(x)), None)
    peers = []
    if sec:
        peers = [_stock_row(s) for s in _sec_members(sec)]
        peers = [p for p in peers if p["group"] == row["group"] and p["ltp"]]
    L.focus([sym] + [p["sym"] for p in peers])
    st = U.stats(sym)
    h = U.U["hist"].get(sym)
    sser = _all_series().get(sec["name"]) if sec else None
    against = []
    if sec:
        sx = L.index_value(sec["index"])
        for k, lab in (("today", "Today"), ("w1", "Week"), ("m1", "1 month"), ("m3", "3 months")):
            a = row["pct"] if k == "today" else row[k]
            b = sx.get("pct") if k == "today" else _sector_move(sec, k)
            against.append(
                {"label": lab, "stock": _r2(a), "sector": _r2(b), "gap": _r2(a - b) if a is not None and b is not None else None}
            )
    rank = None
    if sec and row["w1"] is not None:
        ws = sorted([p for p in (_stock_row(s) for s in _sec_members(sec)) if p["w1"] is not None], key=lambda p: -p["w1"])
        rank = {"pos": next((i + 1 for i, p in enumerate(ws) if p["sym"] == sym), None), "of": len(ws)}
    lines = None
    if h is not None and len(h) > 63:
        a = h["close"].iloc[-63:]
        lines = {"stock": [_r2(x / a.iloc[0] * 100) for x in a]}
        n = _nifty_hist()
        if n is not None:
            nn = n.reindex(a.index).ffill()
            lines["nifty"] = [_r2(x / nn.iloc[0] * 100) for x in nn]
        if sser is not None:
            ss = sser.reindex(a.index).ffill().bfill()
            lines["sector"] = [_r2(x / ss.iloc[0] * 100) for x in ss]
        lines["m3"] = {
            "stock": _r2(_ret(h["close"], 63)),
            "sector": _r2(_sector_move(sec, "m3")) if sec else None,
            "nifty": _r2(_nifty_move("m3")),
        }
    news = N.stock(sym, c.get("name"))
    vol60 = st.get("vol60")
    return {
        "sym": sym,
        "row": row,
        "cls": {
            k: c.get(k) for k in ("sector", "industry", "basic", "pe", "mcap", "delivery", "high52", "low52", "name")
        },
        "sector": sec and {"name": sec["name"], "index": sec["index"]},
        "peers": sorted(peers, key=lambda p: -(p["pct"] or -99)),
        "against": against,
        "rank": rank,
        "lines": lines,
        "news": news,
        "volume": {
            "today": q.get("volume"),
            "normal": _r2(vol60),
            "ratio": _r2((q.get("volume") or 0) / vol60) if vol60 else None,
        },
        "delivery": c.get("delivery"),
        "dma50": _r2(st.get("dma50")),
        "chart": _rel_chart(h["close"] if h is not None else None, _nifty_hist(), news),
    }


def _search(q_str):
    from market_lab.sx import live as L
    from market_lab.sx import universe as U

    q_str = q_str.strip().upper()
    out = [{"type": "sector", "name": s["name"]} for s in U.SECTORS if q_str in s["name"].upper()]
    for s, c in U.U["cls"].items():
        if q_str in s or q_str in (c.get("name") or "").upper():
            out.append({"type": "stock", "sym": s, "name": c.get("name"), "pct": L.price(s).get("pct")})
        if len(out) > 14:
            break
    return out


def _chart(sym, tf):
    from market_lab import shoonya_bridge as SB
    from market_lab.sx import market as M
    from market_lab.sx import smc

    df = None
    ltp = None
    prev = None
    source = "yahoo"

    sdf, src = SB.fetch_history_with_source(sym, tf, allow_fyers=True)
    if sdf is not None and len(sdf) >= 5:
        df = sdf
        ltp = float(df["close"].iloc[-1])
        sq = SB.fetch_quote(sym)
        if sq:
            ltp = sq.get("ltp") or ltp
            prev = sq.get("prev")
        source = src or "shoonya"

    if df is None:
        from market_lab.sm.feed import INDICES

        rng = {"1m": "5d", "5m": "1mo", "15m": "60d", "60m": "2y", "1d": "5y"}[tf]
        y = INDICES.get(sym, sym if sym.startswith("^") else sym + ".NS")
        d = M.get_json(
            f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(y)}?interval={tf}&range={rng}"
        )["chart"]["result"][0]
        o = d["indicators"]["quote"][0]
        df = pd.DataFrame(
            {k: o[k] for k in ("open", "high", "low", "close", "volume")},
            index=pd.to_datetime(d["timestamp"], unit="s", utc=True),
        ).dropna(subset=["open", "high", "low", "close"])
        df["volume"] = df["volume"].fillna(0)
        m = d["meta"]
        ltp = m.get("regularMarketPrice")
        prev = m.get("chartPreviousClose")

    rd = smc.read(df, 2 if tf in ("1m", "5m") else 3) if len(df) >= 30 else None
    return {
        "sym": sym,
        "tf": tf,
        "ltp": ltp,
        "prev": prev,
        "source": source,
        "candles": [
            {
                "time": int(t.timestamp()),
                "open": float(r.open),
                "high": float(r.high),
                "low": float(r.low),
                "close": float(r.close),
                "volume": float(r.volume),
            }
            for t, r in df.iterrows()
        ],
        "read": rd,
    }


def _tick(syms):
    from market_lab.sx import live as L
    from market_lab.sx import market as M
    from market_lab.sx import universe as U

    out = {s: {"ltp": _r2(L.price(s).get("ltp")), "pct": _r2(L.price(s).get("pct"))} for s in syms}
    ix = {
        s["name"]: {"v": _r2(L.index_value(s["index"]).get("pct")), "last": L.index_value(s["index"]).get("last")}
        for s in U.SECTORS
    }
    n = L.index_value("NIFTY 50")
    return {
        "stocks": out,
        "sectors": ix,
        "nifty": {"v": _r2(n.get("pct")), "last": n.get("last")},
        "time": L.S["time"],
        "market": M.market_status(),
    }


def _sanitize_json(obj):
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: _sanitize_json(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_sanitize_json(v) for v in obj]
    return obj


def _json_resp(obj, code=200):
    return Response(json.dumps(_sanitize_json(obj), default=str, allow_nan=False), status=code, mimetype="application/json")


# ---------- Routes ----------


@market_lab_bp.route("/api/market-lab/shoonya-status", methods=["GET"])
@check_session_validity
def api_shoonya_status():
    from market_lab import shoonya_bridge as SB

    return jsonify(SB.status())


@market_lab_bp.route("/api/market-lab/view/<path:filename>", methods=["GET"])
@check_session_validity
def serve_view(filename: str):
    _ensure_booted()
    resp = send_from_directory(str(_WEB_DIR), filename)
    resp.headers["X-Frame-Options"] = "SAMEORIGIN"
    return resp


@market_lab_bp.route("/api/market-lab/sm/live", methods=["GET"])
@limiter.limit("120/minute")
@check_session_validity
def api_sm_live():
    _ensure_booted()
    from market_lab.sm import feed as F

    paths = request.args.get("paths", "1") == "1"
    return _json_resp(F.snapshot(paths=paths))


@market_lab_bp.route("/api/market-lab/sm/sp-radar", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_sm_sp_radar():
    _ensure_booted()
    from market_lab.sm.sp_radar import scan_sp_radar

    tf = request.args.get("tf", "15m")
    atr_mult = request.args.get("atr_mult", default=1.65, type=float)
    atr_period = request.args.get("atr_period", default=10.0, type=float)
    target_mult = request.args.get("target_mult", default=1.9, type=float)
    top_n = request.args.get("top_n", default=40, type=int)
    force = request.args.get("force", "0") == "1"
    try:
        return _json_resp(
            scan_sp_radar(
                tf=tf,
                atr_mult=atr_mult,
                atr_period=atr_period,
                target_mult=target_mult,
                top_n=top_n,
                force=force,
            )
        )
    except Exception as exc:
        logger.warning("api_sm_sp_radar error: %s", exc)
        return _json_resp({"error": str(exc)}, 500)


@market_lab_bp.route("/api/market-lab/sm/tip", methods=["GET"])
@limiter.limit("300/minute")
@check_session_validity
def api_sm_tip():
    _ensure_booted()
    from market_lab.sm import feed as F

    sym = request.args.get("sym", "NIFTY").upper()
    try:
        return _json_resp(F.tip(sym))
    except Exception as exc:
        logger.warning("api_sm_tip error for %s: %s", sym, exc)
        return _json_resp({"error": str(exc)}, 404)


@market_lab_bp.route("/api/market-lab/sm/chart", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_sm_chart():
    _ensure_booted()
    from market_lab.sm import feed as F

    sym = request.args.get("sym", "NIFTY").upper()
    tf = request.args.get("tf", "5m")
    try:
        return _json_resp(F.chart(sym, tf))
    except Exception as exc:
        logger.warning("api_sm_chart error for %s (%s): %s", sym, tf, exc)
        return _json_resp({"error": f"Could not load chart for {sym}: {exc}"}, 404)


@market_lab_bp.route("/api/market-lab/sm/quote", methods=["GET"])
@limiter.limit("120/minute")
@check_session_validity
def api_sm_quote():
    _ensure_booted()
    from market_lab.sm import feed as F

    sym = request.args.get("sym", "NIFTY").upper()
    try:
        return _json_resp(F.quote(sym))
    except Exception as exc:
        logger.warning("api_sm_quote error for %s: %s", sym, exc)
        return _json_resp({"error": str(exc)}, 404)


@market_lab_bp.route("/api/market-lab/sm/orderflow", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_sm_orderflow():
    _ensure_booted()
    from market_lab.sm import edge_report as ER
    from market_lab.sm import feed as F
    from market_lab.sm import orderflow as OF

    try:
        limit = max(1, min(60, int(request.args.get("limit", "20") or 20)))
        sector = request.args.get("sector") or None
        sort_by = (request.args.get("sort") or "setup").strip().lower()
        with F.LOCK:
            stocks_copy = dict(F.STATE["stocks"])
        snap = OF.build_snapshot(stocks_copy, limit=limit, sector=sector, sort_by=sort_by)
        ER.record_and_evaluate(snap["tiles"], is_demo=snap["demo"])
        snap["alerts_enabled"] = ER.alerts_enabled()
        return _json_resp(snap)
    except Exception as exc:
        logger.exception("api_sm_orderflow error: %s", exc)
        return _json_resp({"error": str(exc)}, 500)


def _parse_tf_seconds(raw_tf: str | None) -> int:
    s = (raw_tf or "60").strip().lower()
    if s.endswith("m") and s[:-1].isdigit():
        return max(5, int(s[:-1]) * 60)
    if s.endswith("h") and s[:-1].isdigit():
        return max(60, int(s[:-1]) * 3600)
    if s.endswith("s") and s[:-1].isdigit():
        return max(5, int(s[:-1]))
    try:
        val = int(s)
        # Treat bare small integers <= 240 as minutes if <= 15? No, keep seconds if >= 15 else minutes?
        # Standardize: if <= 15 (like 1, 3, 5, 15) treat as minutes; >= 30 treat as seconds.
        return val * 60 if 1 <= val <= 15 else max(5, val)
    except ValueError:
        return 60


@market_lab_bp.route("/api/market-lab/sm/tick-orderflow", methods=["GET"])
@limiter.limit("120/minute")
@check_session_validity
def api_sm_tick_orderflow():
    from market_lab.sm.tick_orderflow import GLOBAL_TICK_STORE

    symbol = (request.args.get("symbol") or "").strip()
    if not symbol:
        return _json_resp({"error": "symbol is required"}, 400)
    exchange = (request.args.get("exchange") or "").strip() or None
    tf_sec = _parse_tf_seconds(request.args.get("tf"))
    raw_step = request.args.get("step")
    price_step = float(raw_step) if raw_step else None
    snap = GLOBAL_TICK_STORE.get_snapshot(
        symbol=symbol,
        timeframe_sec=tf_sec,
        exchange=exchange,
        price_step=price_step,
    )
    return _json_resp(snap)


@market_lab_bp.route("/api/market-lab/sm/edge-report", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_sm_edge_report():
    _ensure_booted()
    from market_lab.sm import edge_report as ER

    try:
        limit = max(1, min(100, int(request.args.get("limit", "30") or 30)))
        return _json_resp(ER.get_report(limit=limit))
    except Exception as exc:
        logger.exception("api_sm_edge_report error: %s", exc)
        return _json_resp({"error": str(exc)}, 500)


@market_lab_bp.route("/api/market-lab/sm/alerts/toggle", methods=["POST"])
@limiter.limit("30/minute")
@check_session_validity
def api_sm_alerts_toggle():
    _ensure_booted()
    from market_lab.sm import edge_report as ER

    body = request.get_json(silent=True) or {}
    enabled = bool(body.get("enabled", not ER.alerts_enabled()))
    return _json_resp({"alerts_enabled": ER.set_alerts_enabled(enabled)})


@market_lab_bp.route("/api/market-lab/research", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_research():
    _ensure_booted()
    from market_lab.lab import research as RS

    sym = request.args.get("sym", "").upper()
    if not sym or sym in {"NIFTY", "BANKNIFTY", "SENSEX", "FINNIFTY", "MIDCPNIFTY"}:
        return _json_resp({"error": "indices have no company report"})
    try:
        return _json_resp(RS.report(sym, fresh=request.args.get("fresh") == "1"))
    except Exception as exc:
        logger.warning("api_research error for %s: %s", sym, exc)
        return _json_resp({"error": f"Could not load research for {sym}: {exc}"})


@market_lab_bp.route("/api/market-lab/lab/swing", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_lab_swing():
    _ensure_booted()
    from market_lab.lab import swing_live as SW

    return _json_resp(SW.summary())


@market_lab_bp.route("/api/market-lab/lab/trades", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_lab_trades():
    _ensure_booted()
    from market_lab.lab import live as LV
    from market_lab.lab import swing_live as SW

    sym = request.args.get("sym", "NIFTY").upper()
    tf = request.args.get("tf", "5m")
    strat = request.args.get("strat") or None
    trend = request.args.get("trend") or None
    exit_mode = request.args.get("exit") or None
    try:
        if strat == "SP BOT":
            atr_mult = float(request.args.get("atr_mult", "1.65") or 1.65)
            atr_period = float(request.args.get("atr_period", "10.0") or 10.0)
            target_mult = float(request.args.get("target_mult", "1.9") or 1.9)
            return _json_resp(LV.sp_bot_trades(sym, tf, atr_mult=atr_mult, atr_period=atr_period, target_mult=target_mult, exit_mode=exit_mode))
        if strat == "Sandeep Clean Pro v3":
            return _json_resp(LV.sandeep_pro_v3_trades(sym, tf, exit_mode=exit_mode))
        if tf == "1d":
            if sym not in LV.B.INDICES:
                return _json_resp(SW.trades_for(sym, strat, exit_mode))
            return _json_resp({"trades": [], "note": "Index: the intraday system runs on the 5m chart."})
        intraday_strat = strat if strat in LV.STRATEGIES else None
        intraday_exit = exit_mode if exit_mode in LV.EXITS else None
        return _json_resp(LV.chart_trades(sym, tf, intraday_strat, trend, intraday_exit))
    except Exception as exc:
        logger.warning("api_lab_trades error for %s (%s): %s", sym, tf, exc)
        return _json_resp({"trades": [], "note": f"Could not load trades: {exc}"})


@market_lab_bp.route("/api/market-lab/lab/summary", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_lab_summary():
    _ensure_booted()
    from market_lab.lab.strategies import STRATEGIES
    from market_lab.sx import market as M

    p = M.DATA / "lab_summary.json"
    strat_list = ["SP BOT", "Sandeep Clean Pro v3", *list(STRATEGIES)]
    if p.exists():
        return _json_resp({**json.loads(p.read_text()), "list": strat_list})
    return _json_resp({"list": strat_list, "error": "run python -m market_lab.lab.report"})


@market_lab_bp.route("/api/market-lab/lab/journal", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_lab_journal():
    _ensure_booted()
    from market_lab.lab import live as LV

    return _json_resp(LV.journal())


@market_lab_bp.route("/api/market-lab/status", methods=["GET"])
@limiter.limit("120/minute")
@check_session_validity
def api_status():
    _ensure_booted()
    from market_lab import shoonya_bridge as SB
    from market_lab.sx import live as L
    from market_lab.sx import universe as U

    return _json_resp(
        {
            "ready": bool(L.S["indices"]) and bool(U.U["cls"]),
            "progress": U.U["progress"],
            "time": L.S["time"],
            "classified": len(U.U["cls"]),
            "history": len(U.U["hist"]),
            "shoonya": SB.status(),
        }
    )


@market_lab_bp.route("/api/market-lab/horizon", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_horizon():
    _ensure_booted()
    return _json_resp(_horizon(request.args.get("range", "today")))


@market_lab_bp.route("/api/market-lab/sector", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_sector():
    _ensure_booted()
    return _json_resp(_sector_view(request.args.get("name", "Energy"), request.args.get("range", "today")))


@market_lab_bp.route("/api/market-lab/stock", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_stock():
    _ensure_booted()
    return _json_resp(_stock_view(request.args.get("sym", "RELIANCE")))


@market_lab_bp.route("/api/market-lab/search", methods=["GET"])
@limiter.limit("120/minute")
@check_session_validity
def api_search():
    _ensure_booted()
    return _json_resp(_search(request.args.get("q", "")))


@market_lab_bp.route("/api/market-lab/chart", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_chart():
    _ensure_booted()
    sym = request.args.get("sym", "RELIANCE").upper()
    tf = request.args.get("tf", "5m")
    try:
        return _json_resp(_chart(sym, tf))
    except Exception as exc:
        logger.warning("api_chart error for %s (%s): %s", sym, tf, exc)
        return _json_resp({"error": f"Symbol '{sym}' could not be loaded. Please select a valid NSE symbol (e.g. KOTAKBANK, RELIANCE, NIFTY)."}, 404)


@market_lab_bp.route("/api/market-lab/tick", methods=["GET"])
@limiter.limit("120/minute")
@check_session_validity
def api_tick():
    _ensure_booted()
    syms = [s for s in request.args.get("syms", "").split(",") if s][:150]
    return _json_resp(_tick(syms))
