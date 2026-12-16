import re
from concurrent.futures import ThreadPoolExecutor

from flask import jsonify, make_response, request
from flask_restx import Namespace, Resource

from database.auth_db import get_first_available_api_key
from services.ai_engines.kronos_forecast_service import forecast_next_candle
from services.ai_engines.ultron_analysis_service import analyze_symbol
from services.sandbox_service import sandbox_place_order
from utils.logging import get_logger

api = Namespace("ai", description="Kronos & MWS-Ultron chart overlay endpoints")
logger = get_logger(__name__)


@api.route("/overlay", strict_slashes=False)
class ChartAIOverlayResource(Resource):
    def get(self):
        """Return combined Kronos forecast and MWS-Ultron + SMC + News analysis."""
        symbol = (request.args.get("symbol") or "NIFTY").strip().upper()
        exchange = (request.args.get("exchange") or "NSE_INDEX").strip().upper()
        interval = (request.args.get("interval") or "5m").strip()
        include_news = request.args.get("include_news", "0") == "1"

        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                f_k = pool.submit(
                    forecast_next_candle,
                    symbol=symbol,
                    exchange=exchange,
                    interval=interval,
                    lookback_days=15,
                )
                f_u = pool.submit(
                    analyze_symbol,
                    symbol=symbol,
                    exchange=exchange,
                    interval=interval,
                    lookback_days=20,
                    include_news=include_news,
                )
                kronos = f_k.result()
                ultron = f_u.result()
            return make_response(
                jsonify(
                    {
                        "status": "success",
                        "symbol": symbol,
                        "exchange": exchange,
                        "interval": interval,
                        "kronos": kronos,
                        "ultron": ultron,
                    }
                ),
                200,
            )
        except Exception as exc:
            logger.exception(f"Unexpected error in /api/v1/ai/overlay: {exc}")
            return make_response(
                jsonify({"status": "error", "message": str(exc)}),
                500,
            )


@api.route("/command", strict_slashes=False)
class UltronCommandResource(Resource):
    def post(self):
        """Execute a voice or text command against Kronos, Ultron, News, or Sandbox."""
        body = request.get_json(silent=True) or {}
        text = str(body.get("command") or "").strip()
        default_sym = str(body.get("symbol") or "NIFTY").strip().upper()
        default_exch = str(body.get("exchange") or "NSE_INDEX").strip().upper()
        default_tf = str(body.get("interval") or "5m").strip()

        if not text:
            return make_response(jsonify({"status": "error", "message": "Empty command"}), 400)

        lower = text.lower()
        tf_match = re.search(r"\b(1m|3m|5m|15m|30m|1h|60m|1d|d)\b", lower)
        interval = tf_match.group(1) if tf_match else default_tf
        if interval == "d":
            interval = "D"

        # Detect sandbox order command: e.g., "buy 1 RELIANCE sandbox"
        order_match = re.search(
            r"\b(buy|sell)\s+(\d+)\s+([a-zA-Z0-9_-]+)",
            text,
            re.IGNORECASE,
        )
        if order_match and ("sandbox" in lower or "paper" in lower or "order" in lower):
            action = order_match.group(1).upper()
            qty = int(order_match.group(2))
            sym = order_match.group(3).upper()
            exch = "NSE_INDEX" if sym in ("NIFTY", "BANKNIFTY", "FINNIFTY") else "NSE"
            api_key = get_first_available_api_key() or ""
            payload = {
                "apikey": api_key,
                "strategy": "ULTRON_VOICE_SANDBOX",
                "symbol": sym,
                "exchange": exch,
                "action": action,
                "quantity": qty,
                "product": "MIS",
                "pricetype": "MARKET",
                "price": 0.0,
                "trigger_price": 0.0,
                "disclosed_quantity": 0,
            }
            ok, resp, code = sandbox_place_order(
                order_data=payload,
                api_key=api_key,
                original_data=payload,
            )
            return make_response(
                jsonify(
                    {
                        "status": "success" if ok else "error",
                        "kind": "sandbox_order",
                        "summary": f"Sandbox {action} {qty} {sym} ({'Placed' if ok else 'Failed'})",
                        "response": resp,
                    }
                ),
                code if ok else 400,
            )

        # Extract symbol: prefer known indices/stocks, otherwise fall back to active chart symbol
        skip = {
            "HI", "HELLO", "HEY", "BHAI", "SIR", "PLEASE", "PLS",
            "ANALYZE", "ANALYSIS", "ULTRON", "KRONOS", "FORECAST", "PREDICT",
            "NEWS", "CHECK", "SHOW", "TELL", "ME", "OF", "FOR", "ON", "THE", "IN", "TO",
            "MUJHE", "MERI", "MERE", "PAR", "PE", "KA", "KI", "KE", "KO", "MEIN", "SE",
            "BATAO", "BATA", "KARO", "KAR", "DO", "DE", "DIKHAO", "CHAHIYE",
            "AUR", "OUR", "YE", "WO", "KYA", "HAI", "HO", "GAYA",
            "CHART", "TREND", "SCORE", "SMC", "FVG", "FVGS", "ORDER", "ODER",
            "BLOCK", "BLOCKS", "DRAW", "DRO", "LEVEL", "LEVELS", "AND", "OR",
            "1M", "3M", "5M", "15M", "30M", "1H", "60M", "1D", "D",
        }
        known_indices = {"NIFTY", "BANKNIFTY", "SENSEX", "FINNIFTY", "MIDCPNIFTY", "INDIAVIX"}
        raw_tokens = [t.upper() for t in re.findall(r"[A-Za-z0-9_-]+", text)]
        candidates = [t for t in raw_tokens if t not in skip and len(t) >= 2]

        sym = default_sym
        for t in candidates:
            if t in known_indices:
                sym = t
                break
        else:
            # Check against master symbol DB or fallback to first candidate only if valid
            from database.token_db import get_token

            for t in candidates:
                if get_token(t, "NSE") is not None or get_token(t, "NFO") is not None:
                    sym = t
                    break

        exch = (
            "BSE_INDEX"
            if sym == "SENSEX"
            else ("NSE_INDEX" if sym in known_indices else ("NSE" if sym != default_sym else default_exch))
        )

        with ThreadPoolExecutor(max_workers=2) as pool:
            f_k = pool.submit(forecast_next_candle, sym, exch, interval, 15)
            f_u = pool.submit(analyze_symbol, sym, exch, interval, 20, True)
            kronos = f_k.result()
            ultron = f_u.result()

        # Build chart drawing commands when user asks to draw FVG, Order Blocks, Zones, Levels, or Clear
        from services.agent import chart_contract as cc

        chart_commands: list[dict] = []
        if "clear" in lower or "hatao" in lower or "remove" in lower:
            chart_commands.append(cc.clear())
        else:
            wants_fvg = "fvg" in lower or "gap" in lower or "draw" in lower or "dro" in lower or "zone" in lower
            wants_ob = "order" in lower or "oder" in lower or "block" in lower or "draw" in lower or "dro" in lower or "zone" in lower
            wants_levels = "level" in lower or "kronos" in lower or "forecast" in lower or "target" in lower

            zone_shapes: list[dict] = []
            if wants_fvg:
                for g in ultron.get("smc_fvgs") or []:
                    tone = "bullish" if g.get("dir") == "bull" else "bearish"
                    z = cc.zone(
                        cc.anchor(g["t_start"], g["lo"]),
                        cc.anchor(g["t_end"], g["hi"]),
                        label="Bull FVG" if tone == "bullish" else "Bear FVG",
                        tone=tone,
                    )
                    if z:
                        zone_shapes.append(z)
            if wants_ob:
                for ob in ultron.get("smc_obs") or []:
                    tone = "bullish" if ob.get("dir") == "bull" else "bearish"
                    z = cc.zone(
                        cc.anchor(ob["t_start"], ob["lo"]),
                        cc.anchor(ob["t_end"], ob["hi"]),
                        label="Bull OB" if tone == "bullish" else "Bear OB",
                        tone=tone,
                    )
                    if z:
                        zone_shapes.append(z)
            if zone_shapes:
                chart_commands.append(cc.draw(cc.GROUP_ZONE, zone_shapes))

            if wants_levels and kronos.get("status") == "success":
                lvl_shapes: list[dict] = []
                for key, lbl, tone in (
                    ("predicted_high", "Kronos High", "bearish"),
                    ("predicted_close", "Kronos Pred", "neutral"),
                    ("predicted_low", "Kronos Low", "bullish"),
                ):
                    val = kronos.get(key)
                    if val is not None:
                        lv = cc.level(val, label=lbl, tone=tone)
                        if lv:
                            lvl_shapes.append(lv)
                if lvl_shapes:
                    chart_commands.append(cc.draw(cc.GROUP_LEVELS, lvl_shapes))

        drawn_note = f" Drawn {len(chart_commands)} group(s) on chart." if chart_commands else ""
        summary = (
            f"{sym} ({interval}): Kronos {kronos.get('direction', 'N/A')} "
            f"(pred {kronos.get('predicted_close', '-')}), "
            f"Ultron {ultron.get('trend', 'N/A')} (score {ultron.get('score', '-')}), "
            f"FVG Bull/Bear: {ultron.get('smc_untouched_fvgs', {}).get('bullish', 0)}/"
            f"{ultron.get('smc_untouched_fvgs', {}).get('bearish', 0)}.{drawn_note}"
        )
        return make_response(
            jsonify(
                {
                    "status": "success",
                    "kind": "analysis",
                    "symbol": sym,
                    "exchange": exch,
                    "interval": interval,
                    "summary": summary,
                    "chart_commands": chart_commands,
                    "kronos": kronos,
                    "ultron": ultron,
                }
            ),
            200,
        )
