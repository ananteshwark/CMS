"""Pluggable notification channel layer. Email plus Slack/Teams incoming
webhooks are implemented; additional channels register themselves in CHANNELS."""
import json
import logging
import re
import smtplib
import urllib.request
from email.mime.text import MIMEText

from ..config import settings

log = logging.getLogger(__name__)


class NotificationChannel:
    name = "base"

    def send(self, to: list[str], subject: str, body: str, cc: list[str] | None = None) -> None:
        raise NotImplementedError


def _html_to_text(html: str) -> str:
    """Best-effort HTML → plain text for chat webhooks."""
    text = re.sub(r"(?i)<br\s*/?>", "\n", html or "")
    text = re.sub(r"(?i)</(p|li|ul|div|h[1-6])>", "\n", text)
    text = re.sub(r"(?i)<li>", "• ", text)
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _post_json(url: str, payload: dict) -> None:
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    urllib.request.urlopen(req, timeout=15).close()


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


def _get_setting(key: str) -> str:
    from ..database import SessionLocal
    from .settings_store import get_setting

    db = SessionLocal()
    try:
        return get_setting(db, key)
    finally:
        db.close()


class SlackChannel(NotificationChannel):
    name = "slack"
    setting_key = "slack_webhook_url"

    def send(self, to: list[str], subject: str, body: str, cc: list[str] | None = None) -> None:
        url = _get_setting(self.setting_key)
        if not url:
            log.info("[slack] no webhook configured; skipping %r", subject)
            return
        text = f"*{subject}*\n{_html_to_text(body)}"
        _post_json(url, {"text": text})


class TeamsChannel(NotificationChannel):
    name = "teams"
    setting_key = "teams_webhook_url"

    def send(self, to: list[str], subject: str, body: str, cc: list[str] | None = None) -> None:
        url = _get_setting(self.setting_key)
        if not url:
            log.info("[teams] no webhook configured; skipping %r", subject)
            return
        _post_json(url, {
            "@type": "MessageCard",
            "@context": "http://schema.org/extensions",
            "summary": subject,
            "title": subject,
            "text": _html_to_text(body),
        })


CHANNELS: dict[str, NotificationChannel] = {
    "email": EmailChannel(),
    "slack": SlackChannel(),
    "teams": TeamsChannel(),
}


def get_channel(name: str) -> NotificationChannel | None:
    return CHANNELS.get(name)
