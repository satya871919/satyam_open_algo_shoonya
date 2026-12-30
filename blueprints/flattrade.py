"""Flattrade OAuth login, callback, and status endpoints."""

from __future__ import annotations

from flask import Blueprint, jsonify, redirect, request

from broker.flattrade_data import (
    exchange_flattrade_code,
    get_flattrade_login_url,
    get_flattrade_status,
)

flattrade_bp = Blueprint("flattrade_bp", __name__, url_prefix="/flattrade")


@flattrade_bp.route("/login", methods=["GET"])
def flattrade_login():
    return redirect(get_flattrade_login_url())


@flattrade_bp.route("/callback", methods=["GET"])
def flattrade_callback():
    code = (request.args.get("code") or "").strip()
    if not code:
        return jsonify({"status": "error", "message": "Missing request_code from Flattrade"}), 400
    ok, msg = exchange_flattrade_code(code)
    if ok:
        return (
            "<html><body style='font-family:sans-serif;background:#0b0f19;color:#e2e8f0;padding:32px'>"
            "<h2>Flattrade Connected</h2>"
            "<p>Daily token saved. Fast live quotes are now active.</p>"
            "<a href='/' style='color:#38bdf8'>Back to OpenAlgo</a>"
            "</body></html>",
            200,
        )
    return jsonify({"status": "error", "message": msg}), 400


@flattrade_bp.route("/status", methods=["GET"])
def flattrade_status():
    return jsonify(get_flattrade_status()), 200
