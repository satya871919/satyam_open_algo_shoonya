# database/pnl_tracker_db.py

import json
import os
from typing import Any

from sqlalchemy import Column, DateTime, Integer, String, Text, UniqueConstraint, create_engine
from sqlalchemy.ext.declarative import declarative_base
from sqlalchemy.orm import scoped_session, sessionmaker
from sqlalchemy.pool import NullPool
from sqlalchemy.sql import func

from utils.logging import get_logger

logger = get_logger(__name__)

DATABASE_URL = os.getenv("DATABASE_URL")

if DATABASE_URL and "sqlite" in DATABASE_URL:
    engine = create_engine(
        DATABASE_URL, poolclass=NullPool, connect_args={"check_same_thread": False}
    )
else:
    engine = create_engine(DATABASE_URL, pool_size=50, max_overflow=100, pool_timeout=10)

db_session = scoped_session(sessionmaker(autocommit=False, autoflush=False, bind=engine))
Base = declarative_base()
Base.query = db_session.query_property()


class PnLTrackerSnapshot(Base):
    """Stores the latest non-empty Intraday PnL Tracker snapshot per user email and mode."""

    __tablename__ = "pnl_tracker_snapshots"

    id = Column(Integer, primary_key=True)
    user_email = Column(String(120), nullable=False)
    mode = Column(String(16), nullable=False)  # "analyze" or "live"
    snapshot_json = Column(Text, nullable=False)
    updated_at = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    __table_args__ = (
        UniqueConstraint("user_email", "mode", name="uq_pnl_tracker_email_mode"),
    )


def init_db() -> None:
    """Initialize the pnl_tracker_snapshots table."""
    from database.db_init_helper import init_db_with_logging

    init_db_with_logging(Base, engine, "PnL Tracker DB", logger)


def _normalize_email(user_email: str) -> str:
    return (user_email or "").strip().lower()


def save_pnl_snapshot(user_email: str, mode: str, data: dict[str, Any]) -> None:
    """Persist the latest PnL tracker snapshot for a user email and trading mode."""
    normalized_email = _normalize_email(user_email)
    if not normalized_email:
        return

    try:
        payload = json.dumps(data)
        record = PnLTrackerSnapshot.query.filter_by(
            user_email=normalized_email, mode=mode
        ).first()
        if record is None:
            record = PnLTrackerSnapshot(
                user_email=normalized_email,
                mode=mode,
                snapshot_json=payload,
            )
            db_session.add(record)
        else:
            record.snapshot_json = payload
        db_session.commit()
    except Exception as e:
        db_session.rollback()
        logger.warning(f"Failed to save PnL snapshot for {normalized_email} ({mode}): {e}")
    finally:
        db_session.remove()


def get_pnl_snapshot(user_email: str, mode: str) -> dict[str, Any] | None:
    """Retrieve the last saved PnL tracker snapshot for a user email and trading mode."""
    normalized_email = _normalize_email(user_email)
    if not normalized_email:
        return None

    try:
        record = PnLTrackerSnapshot.query.filter_by(
            user_email=normalized_email, mode=mode
        ).first()
        if record is None or not record.snapshot_json:
            return None
        parsed = json.loads(record.snapshot_json)
        return parsed if isinstance(parsed, dict) else None
    except Exception as e:
        logger.warning(f"Failed to load PnL snapshot for {normalized_email} ({mode}): {e}")
        return None
    finally:
        db_session.remove()
