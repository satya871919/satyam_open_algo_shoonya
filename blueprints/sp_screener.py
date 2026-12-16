"""SP Screener Blueprint — Heikin-Ashi + ATR Trailing Stop (SP BOT) Screener API."""

from __future__ import annotations

from flask import Blueprint, jsonify, request

from limiter import limiter
from utils.logging import get_logger
from utils.session import check_session_validity

logger = get_logger(__name__)

sp_screener_bp = Blueprint("sp_screener_bp", __name__)


@sp_screener_bp.route("/api/sp-screener/scan", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_sp_scan():
    from services.sp_screener_service import scan_universe

    universe = request.args.get("universe", "banknifty_stocks")
    tf = request.args.get("tf", "5m")
    force = request.args.get("force", "0") == "1"
    with_quotes = request.args.get("quotes", "1") != "0"
    atr_mult = request.args.get("atr_mult", type=float)
    atr_period = request.args.get("atr_period", type=float)
    target_mult = request.args.get("target_mult", type=float)
    strategy = request.args.get("strategy", "sp_bot")
    fast_len = request.args.get("fast_len", default=10, type=int)
    slow_len = request.args.get("slow_len", default=20, type=int)
    frequency = request.args.get("frequency", "Balanced")
    ai_confluence = request.args.get("ai_confluence", "0") == "1"
    try:
        return jsonify(
            scan_universe(
                universe=universe,
                tf=tf,
                force=force,
                with_quotes=with_quotes,
                atr_mult=atr_mult,
                atr_period=atr_period,
                target_mult=target_mult,
                strategy=strategy,
                fast_len=fast_len,
                slow_len=slow_len,
                frequency=frequency,
                ai_confluence=ai_confluence,
            )
        )
    except Exception as exc:
        logger.exception("SP Screener scan error: %s", exc)
        return jsonify({"error": str(exc)}), 500


@sp_screener_bp.route("/api/sp-screener/alerts/toggle", methods=["POST"])
@limiter.limit("30/minute")
@check_session_validity
def api_sp_alerts_toggle():
    from services.sp_screener_service import alerts_enabled, set_alerts_enabled

    body = request.get_json(silent=True) or {}
    enabled = bool(body.get("enabled", not alerts_enabled()))
    return jsonify({"alerts_enabled": set_alerts_enabled(enabled)})


@sp_screener_bp.route("/api/sp-screener/alerts/test", methods=["POST"])
@limiter.limit("15/minute")
@check_session_validity
def api_sp_alerts_test():
    from services.sp_screener_service import send_test_alert

    return jsonify(send_test_alert())


@sp_screener_bp.route("/api/sp-screener/lot-sizes", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_sp_lot_sizes():
    from services.sp_screener_backtest_service import resolve_future_info
    from services.sp_screener_service import _universe_targets

    universe = request.args.get("universe", "nifty_stocks")
    targets = [(s, e) for s, e in _universe_targets(universe) if e in ("NSE", "NSE_INDEX", "BSE_INDEX")]
    items = [resolve_future_info(sym) for sym, _ in targets]
    return jsonify({"universe": universe, "count": len(items), "items": items})


@sp_screener_bp.route("/api/sp-screener/backtest", methods=["POST"])
@limiter.limit("15/minute")
@check_session_validity
def api_sp_backtest():
    from services.sp_screener_backtest_service import run_screener_backtest

    body = request.get_json(silent=True) or {}
    try:
        result = run_screener_backtest(
            universe=str(body.get("universe", "banknifty_stocks")),
            tf=str(body.get("tf", "1h")),
            months=max(1, min(12, int(body.get("months", 6)))),
            capital=float(body.get("capital", 10_000_000.0)),
            cash_buffer_pct=float(body.get("cash_buffer_pct", 20.0)),
            margin_pct=float(body.get("margin_pct", 22.0)),
            lots_per_trade=max(1, int(body.get("lots_per_trade", 1))),
            brokerage_per_order=float(body.get("brokerage_per_order", 20.0)),
            slippage_pct=float(body.get("slippage_pct", 0.05)),
            strategy=str(body.get("strategy", "sp_bot")),
            exit_mode=str(body.get("exit_mode", "flip")),
            atr_mult=float(body["atr_mult"]) if body.get("atr_mult") is not None else None,
            atr_period=float(body["atr_period"]) if body.get("atr_period") is not None else None,
            target_mult=float(body["target_mult"]) if body.get("target_mult") is not None else None,
        )
        return jsonify(result)
    except Exception as exc:
        logger.exception("SP Screener backtest error: %s", exc)
        return jsonify({"error": str(exc)}), 500
