"""Edge Report & Smart-Money Alert Dispatcher.

Tracks high-confluence Order-Block / Order-Flow alerts in SQLite and scores
price follow-through at +5m, +15m, +30m, and +60m after each alert.
Optionally dispatches new live alerts to Telegram & WhatsApp broadcast services.
"""

from __future__ import annotations

import logging
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_IST = timezone(timedelta(hours=5, minutes=30))
_DB_PATH = Path(__file__).resolve().parent.parent / "data" / "edge_report.db"
_LOCK = threading.Lock()
_ALERTS_ENABLED = False  # Operator can toggle via /api/market-lab/sm/alerts/toggle


def _conn() -> sqlite3.Connection:
    _DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(_DB_PATH), timeout=10.0)
    con.row_factory = sqlite3.Row
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS edge_alerts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sym TEXT NOT NULL,
            bias TEXT NOT NULL,
            ob_status TEXT NOT NULL,
            score INTEGER NOT NULL,
            entry_price REAL NOT NULL,
            created_ts REAL NOT NULL,
            created_ist TEXT NOT NULL,
            ret_5m REAL,
            ret_15m REAL,
            ret_30m REAL,
            ret_60m REAL
        )
        """
    )
    con.commit()
    return con


def alerts_enabled() -> bool:
    return _ALERTS_ENABLED


def set_alerts_enabled(enabled: bool) -> bool:
    global _ALERTS_ENABLED
    _ALERTS_ENABLED = bool(enabled)
    return _ALERTS_ENABLED


def _dispatch_notification(sym: str, bias: str, ob_status: str, score: int, price: float) -> None:
    """Send non-blocking Smart Money alert via Telegram / WhatsApp if configured."""
    icon = "BULLISH" if bias == "BULL" else "BEARISH"
    msg = (
        f"*Market Lab Order-Block Alert*\n"
        f"Symbol: `{sym}` ({icon})\n"
        f"Zone: `{ob_status}` | Confluence: `{score}/5`\n"
        f"Price: `Rs {price:.2f}`"
    )
    try:
        from services.telegram_alert_service import telegram_alert_service

        if getattr(telegram_alert_service, "enabled", False):
            telegram_alert_service.send_broadcast_alert(msg)
    except Exception as exc:
        logger.debug("Telegram Smart-Money alert skipped: %s", exc)

    try:
        from services.whatsapp_alert_service import whatsapp_alert_service

        if getattr(whatsapp_alert_service, "enabled", False):
            whatsapp_alert_service.send_broadcast_alert(msg)
    except Exception as exc:
        logger.debug("WhatsApp Smart-Money alert skipped: %s", exc)


def record_and_evaluate(tiles: list[dict[str, Any]], is_demo: bool = False) -> None:
    """Record qualifying Order-Flow alerts and update +5m/+15m/+30m/+60m outcomes."""
    if not tiles or is_demo:
        return

    now = time.time()
    prices = {t["sym"]: float(t["ltp"]) for t in tiles if t.get("ltp")}
    new_alerts: list[tuple[str, str, str, int, float]] = []

    with _LOCK:
        con = _conn()
        try:
            # 1. Update outcomes on recent open alerts (last 24h)
            rows = con.execute(
                """
                SELECT id, sym, bias, entry_price, created_ts, ret_5m, ret_15m, ret_30m, ret_60m
                FROM edge_alerts
                WHERE created_ts > ?
                  AND (ret_5m IS NULL OR ret_15m IS NULL OR ret_30m IS NULL OR ret_60m IS NULL)
                """,
                (now - 86400,),
            ).fetchall()

            for r in rows:
                ltp = prices.get(r["sym"])
                if not ltp or r["entry_price"] <= 0:
                    continue
                age = now - r["created_ts"]
                raw_pct = (ltp - r["entry_price"]) / r["entry_price"] * 100.0
                dir_pct = round(raw_pct if r["bias"] == "BULL" else -raw_pct, 2)

                updates = {}
                if r["ret_5m"] is None and age >= 300:
                    updates["ret_5m"] = dir_pct
                if r["ret_15m"] is None and age >= 900:
                    updates["ret_15m"] = dir_pct
                if r["ret_30m"] is None and age >= 1800:
                    updates["ret_30m"] = dir_pct
                if r["ret_60m"] is None and age >= 3600:
                    updates["ret_60m"] = dir_pct

                if updates:
                    sets = ", ".join(f"{k} = ?" for k in updates)
                    con.execute(f"UPDATE edge_alerts SET {sets} WHERE id = ?", (*updates.values(), r["id"]))

            # 2. Record new high-confluence alerts (cooldown 30m per sym+bias)
            cutoff = now - 1800
            for t in tiles:
                score = int(t.get("score") or 0)
                ob_status = t.get("ob_status") or "NONE"
                if not (score >= 4 and ob_status in ("IN_ZONE", "RETESTED_HELD")) and score < 5:
                    continue
                sym = t["sym"]
                bias = t["bias"]
                ltp = float(t["ltp"])
                recent = con.execute(
                    "SELECT 1 FROM edge_alerts WHERE sym = ? AND bias = ? AND created_ts > ? LIMIT 1",
                    (sym, bias, cutoff),
                ).fetchone()
                if recent:
                    continue
                ts_ist = datetime.fromtimestamp(now, tz=_IST).strftime("%H:%M")
                con.execute(
                    """
                    INSERT INTO edge_alerts (sym, bias, ob_status, score, entry_price, created_ts, created_ist)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (sym, bias, ob_status, score, ltp, now, ts_ist),
                )
                new_alerts.append((sym, bias, ob_status, score, ltp))

            con.commit()
        finally:
            con.close()

    if _ALERTS_ENABLED:
        for sym, bias, ob_status, score, ltp in new_alerts[:3]:
            _dispatch_notification(sym, bias, ob_status, score, ltp)


def get_report(limit: int = 30) -> dict[str, Any]:
    """Return latest Edge Report alerts and horizon win-rate statistics."""
    with _LOCK:
        con = _conn()
        try:
            rows = con.execute(
                """
                SELECT sym, bias, ob_status, score, entry_price, created_ist,
                       ret_5m, ret_15m, ret_30m, ret_60m
                FROM edge_alerts
                ORDER BY id DESC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()
        finally:
            con.close()

    items = [dict(r) for r in rows]
    stats = {}
    for col in ("ret_5m", "ret_15m", "ret_30m", "ret_60m"):
        vals = [x[col] for x in items if x[col] is not None]
        if vals:
            wins = sum(1 for v in vals if v > 0)
            stats[col] = {"count": len(vals), "win_pct": round(wins / len(vals) * 100, 1), "avg": round(sum(vals) / len(vals), 2)}
        else:
            stats[col] = {"count": 0, "win_pct": None, "avg": None}

    return {"alerts": items, "stats": stats, "alerts_enabled": _ALERTS_ENABLED}
