"""DB-backed runtime settings (admin-editable), overriding env defaults."""
from sqlalchemy.orm import Session

from ..config import settings
from ..models import AppSetting

DEFAULTS = {
    "watch_root": settings.WATCH_ROOT,
    "watch_enabled": str(settings.WATCH_ENABLED).lower(),
    "file_stability_seconds": str(settings.FILE_STABILITY_SECONDS),
    "supported_extensions": ",".join(settings.SUPPORTED_EXTENSIONS),
    "reminder_run_time": settings.REMINDER_RUN_TIME,
    "confidence_threshold": str(settings.CONFIDENCE_THRESHOLD),
    # When a department's rule mapping changes: 'existing_and_new' | 'new_only'
    "rule_change_scope": "existing_and_new",
}


def get_setting(db: Session, key: str) -> str:
    row = db.get(AppSetting, key)
    if row is not None:
        return row.value
    return DEFAULTS.get(key, "")


def set_setting(db: Session, key: str, value: str) -> None:
    row = db.get(AppSetting, key)
    if row is None:
        db.add(AppSetting(key=key, value=value))
    else:
        row.value = value


def all_settings(db: Session) -> dict:
    result = dict(DEFAULTS)
    for row in db.query(AppSetting).all():
        result[row.key] = row.value
    return result
