"""APScheduler-based daily reminder scheduler (Asia/Kolkata)."""
import logging
from zoneinfo import ZoneInfo

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger

from ..config import settings
from ..database import SessionLocal
from .digest import digest_enabled, send_digest
from .reminders import run_daily_check
from .settings_store import get_setting

log = logging.getLogger(__name__)

_scheduler: BackgroundScheduler | None = None
_JOB_ID = "daily-reminder-check"
_DIGEST_JOB_ID = "scheduled-digest"
_DIRECTORY_JOB_ID = "directory-sync"


def _job():
    db = SessionLocal()
    try:
        run_daily_check(db)
    except Exception:
        log.exception("Daily reminder run failed")
    try:
        from .report_delivery import run_due_reports
        run_due_reports(db)
    except Exception:
        log.exception("Scheduled report delivery failed")
    try:
        # Start the clock on gates that opened since the last run, chase the
        # ones past their deadline, escalate the ones nobody has answered.
        from .approval_sla import sweep
        sweep(db)
        db.commit()
    except Exception:
        log.exception("Approval SLA sweep failed")
        db.rollback()
    try:
        # Put into force the amendments whose effective date has arrived. One
        # signed in March to take effect in April is not true in March, so it
        # waits here rather than being applied when it was signed.
        from .amendments import sweep as amendment_sweep
        amendment_sweep(db)
        db.commit()
    except Exception:
        log.exception("Amendment sweep failed")
        db.rollback()
    finally:
        db.close()


def _digest_job():
    db = SessionLocal()
    try:
        if digest_enabled(db):
            send_digest(db)
    except Exception:
        log.exception("Scheduled digest run failed")
    finally:
        db.close()


def _directory_job():
    """Nightly directory sync (R9).

    Runs on the leader process only, like every other job here. Its own guards
    decide whether to act: a sync that is switched off, unreachable or would
    close too many accounts records why and changes nothing, so a failure
    overnight leaves the register exactly as it was.
    """
    from .directory import run_scheduled
    try:
        run_scheduled()
    except Exception:
        log.exception("Directory sync job failed")


def _directory_trigger(tz) -> CronTrigger:
    db = SessionLocal()
    try:
        raw = get_setting(db, "directory_sync_time")
    finally:
        db.close()
    hour, minute = _parse_hhmm(raw, (2, 30))
    return CronTrigger(hour=hour, minute=minute, timezone=tz)


def _parse_hhmm(raw: str, default: tuple[int, int]) -> tuple[int, int]:
    try:
        hour_s, minute_s = raw.split(":")
        return int(hour_s), int(minute_s)
    except (ValueError, AttributeError):
        return default


def _run_time() -> tuple[int, int]:
    db = SessionLocal()
    try:
        raw = get_setting(db, "reminder_run_time") or settings.REMINDER_RUN_TIME
    finally:
        db.close()
    return _parse_hhmm(raw, (8, 0))


def _digest_trigger(tz) -> CronTrigger:
    db = SessionLocal()
    try:
        time_raw = get_setting(db, "digest_time")
        frequency = get_setting(db, "digest_frequency")
        dow_raw = get_setting(db, "digest_day_of_week")
    finally:
        db.close()
    hour, minute = _parse_hhmm(time_raw, (8, 0))
    if frequency == "weekly":
        try:
            dow = max(0, min(6, int(dow_raw)))
        except (ValueError, TypeError):
            dow = 0
        # APScheduler day_of_week: 0=Mon … 6=Sun (matches our setting)
        return CronTrigger(day_of_week=dow, hour=hour, minute=minute, timezone=tz)
    return CronTrigger(hour=hour, minute=minute, timezone=tz)


def start_scheduler() -> BackgroundScheduler:
    global _scheduler
    tz = ZoneInfo(settings.TIMEZONE)
    _scheduler = BackgroundScheduler(timezone=tz)
    hour, minute = _run_time()
    _scheduler.add_job(_job, CronTrigger(hour=hour, minute=minute, timezone=tz), id=_JOB_ID)
    _scheduler.add_job(_digest_job, _digest_trigger(tz), id=_DIGEST_JOB_ID)
    _scheduler.add_job(_directory_job, _directory_trigger(tz), id=_DIRECTORY_JOB_ID)
    _scheduler.start()
    log.info("Reminder scheduler started (daily at %02d:%02d %s)", hour, minute, settings.TIMEZONE)
    return _scheduler


def reschedule():
    """Apply an admin change to the daily run time."""
    if _scheduler is None:
        return
    tz = ZoneInfo(settings.TIMEZONE)
    hour, minute = _run_time()
    _scheduler.reschedule_job(_JOB_ID, trigger=CronTrigger(hour=hour, minute=minute, timezone=tz))
    log.info("Reminder run time updated to %02d:%02d %s", hour, minute, settings.TIMEZONE)


def reschedule_digest():
    """Apply an admin change to the digest schedule (frequency / day / time)."""
    if _scheduler is None:
        return
    _scheduler.reschedule_job(_DIGEST_JOB_ID, trigger=_digest_trigger(ZoneInfo(settings.TIMEZONE)))
    log.info("Digest schedule updated")


def reschedule_directory():
    """Apply an admin change to the nightly directory-sync time."""
    if _scheduler is None:
        return
    _scheduler.reschedule_job(_DIRECTORY_JOB_ID,
                              trigger=_directory_trigger(ZoneInfo(settings.TIMEZONE)))
    log.info("Directory sync schedule updated")


def jobs_status() -> list[dict]:
    """Next-run time (ISO, app timezone) for each scheduled job, for the
    admin System Status panel. Empty when the scheduler isn't running."""
    if _scheduler is None:
        return []
    labels = {_JOB_ID: "Daily reminder check", _DIGEST_JOB_ID: "Scheduled digest",
              _DIRECTORY_JOB_ID: "Directory sync"}
    out = []
    for job in _scheduler.get_jobs():
        nxt = job.next_run_time
        out.append({
            "id": job.id,
            "label": labels.get(job.id, job.id),
            "next_run": nxt.isoformat() if nxt else None,
        })
    return out


def stop_scheduler():
    global _scheduler
    if _scheduler is not None:
        _scheduler.shutdown(wait=False)
        _scheduler = None
