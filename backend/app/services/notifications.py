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


class EmailChannel(NotificationChannel):
    name = "email"

    def send(self, to: list[str], subject: str, body: str, cc: list[str] | None = None) -> None:
        cc = cc or []
        if settings.EMAIL_DRY_RUN:
            log.info("[EMAIL DRY RUN] to=%s cc=%s subject=%r", to, cc, subject)
            return
        msg = MIMEText(body, "html")
        msg["Subject"] = subject
        msg["From"] = settings.SMTP_FROM
        msg["To"] = ", ".join(to)
        if cc:
            msg["Cc"] = ", ".join(cc)
        with smtplib.SMTP(settings.SMTP_HOST, settings.SMTP_PORT, timeout=30) as server:
            if settings.SMTP_TLS:
                server.starttls()
            if settings.SMTP_USER:
                server.login(settings.SMTP_USER, settings.SMTP_PASSWORD)
            server.sendmail(settings.SMTP_FROM, to + cc, msg.as_string())


CHANNELS: dict[str, NotificationChannel] = {
    "email": EmailChannel(),
    # "slack": SlackChannel(),  # plug in later
}


def get_channel(name: str) -> NotificationChannel | None:
    return CHANNELS.get(name)
