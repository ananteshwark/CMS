"""APScheduler-based daily reminder scheduler (Asia/Kolkata)."""
import logging
from zoneinfo import ZoneInfo

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger

from ..config import settings
from ..database import SessionLocal
from .reminders import run_daily_check
from .settings_store import get_setting

log = logging.getLogger(__name__)

_scheduler: BackgroundScheduler | None = None
_JOB_ID = "daily-reminder-check"


def _job():
    db = SessionLocal()
    try:
        run_daily_check(db)
    except Exception:
        log.exception("Daily reminder run failed")
    finally:
        db.close()


def _run_time() -> tuple[int, int]:
    db = SessionLocal()
    try:
        raw = get_setting(db, "reminder_run_time") or settings.REMINDER_RUN_TIME
    finally:
        db.close()
    try:
        hour_s, minute_s = raw.split(":")
        return int(hour_s), int(minute_s)
    except ValueError:
        return 8, 0


def start_scheduler() -> BackgroundScheduler:
    global _scheduler
    tz = ZoneInfo(settings.TIMEZONE)
    _scheduler = BackgroundScheduler(timezone=tz)
    hour, minute = _run_time()
    _scheduler.add_job(_job, CronTrigger(hour=hour, minute=minute, timezone=tz), id=_JOB_ID)
    _scheduler.start()
    log.info("Reminder scheduler started (daily at %02d:%02d %s)", hour, minute, settings.TIMEZONE)
    return _scheduler


def reschedule():
    """Apply an admin change to the daily run time."""
    if _scheduler is None:
        return
    hour, minute = _run_time()
    _scheduler.reschedule_job(
        _JOB_ID, trigger=CronTrigger(hour=hour, minute=minute, timezone=ZoneInfo(settings.TIMEZONE))
    )
    log.info("Reminder run time updated to %02d:%02d %s", hour, minute, settings.TIMEZONE)


def stop_scheduler():
    global _scheduler
    if _scheduler is not None:
        _scheduler.shutdown(wait=False)
        _scheduler = None
