"""Pluggable notification channel layer. Email is implemented; additional
channels (Slack/WhatsApp/Teams) register themselves in CHANNELS."""
import logging
import smtplib
from email.mime.text import MIMEText

from ..config import settings

log = logging.getLogger(__name__)


class NotificationChannel:
    name = "base"

    def send(self, to: list[str], subject: str, body: str, cc: list[str] | None = None) -> None:
        raise NotImplementedError


def _smtp_config() -> dict:
    """Admin-configured SMTP settings from the DB, falling back to env config."""
    from ..database import SessionLocal
    from .settings_store import get_setting

    db = SessionLocal()
    try:
        return {
            "host": get_setting(db, "smtp_host") or settings.SMTP_HOST,
            "port": int(get_setting(db, "smtp_port") or settings.SMTP_PORT),
            "user": get_setting(db, "smtp_user"),
            "password": get_setting(db, "smtp_password"),
            "from": get_setting(db, "smtp_from") or settings.SMTP_FROM,
            "tls": get_setting(db, "smtp_tls") == "true",
            "dry_run": get_setting(db, "email_dry_run") == "true",
        }
    finally:
        db.close()


class EmailChannel(NotificationChannel):
    name = "email"

    def send(self, to: list[str], subject: str, body: str, cc: list[str] | None = None) -> None:
        cc = cc or []
        cfg = _smtp_config()
        if cfg["dry_run"]:
            log.info("[EMAIL DRY RUN] to=%s cc=%s subject=%r", to, cc, subject)
            return
        msg = MIMEText(body, "html")
        msg["Subject"] = subject
        msg["From"] = cfg["from"]
        msg["To"] = ", ".join(to)
        if cc:
            msg["Cc"] = ", ".join(cc)
        with smtplib.SMTP(cfg["host"], cfg["port"], timeout=30) as server:
            if cfg["tls"]:
                server.starttls()
            if cfg["user"]:
                server.login(cfg["user"], cfg["password"])
            server.sendmail(cfg["from"], to + cc, msg.as_string())


CHANNELS: dict[str, NotificationChannel] = {
    "email": EmailChannel(),
    # "slack": SlackChannel(),  # plug in later
}


def get_channel(name: str) -> NotificationChannel | None:
    return CHANNELS.get(name)
