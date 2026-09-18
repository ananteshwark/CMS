"""Contracts that arrive by email (R6).

Two ingestion sources existed — a watched folder and Google Drive — and
executed contracts arrive as email attachments in virtually every organisation.
Somebody therefore saved them to a folder by hand, which is exactly the manual
step the ingestion pipeline exists to remove, and the point at which contracts
go missing.

This polls a mailbox over IMAP and hands attachments to the same
`register_file` path as every other source, so SHA-256 dedupe, the signature
gate, extraction, validation, duplicate detection and reminders all apply
unchanged. What it adds is provenance: who sent it and under what subject,
recorded on the ingestion record, because "where did this contract come from"
is the first question asked about one nobody recognises.

Built on the shape the Drive poller was hardened into: every failure produces a
sentence naming the fix, a poll the admin asks for runs even when background
monitoring is off, and the outcome of the last poll is recorded so a poller
failing every cycle cannot look identical to a healthy one.

An email address is an open door in a way a watched folder is not — anybody who
knows it can put a file in front of the extraction pipeline. Hence the sender
allowlist, and hence attachments being filtered by extension and size before
anything is written to disk.
"""
from __future__ import annotations

import email
import email.utils
import hashlib
import imaplib
import logging
import re
import threading
from datetime import datetime, timezone
from email.header import decode_header, make_header
from pathlib import Path

from ..database import SessionLocal
from ..models import IngestionFile
from .settings_store import get_setting

log = logging.getLogger(__name__)

DEFAULT_POLL_SECONDS = 300
MIN_POLL_SECONDS = 30
STARTUP_DELAY_SECONDS = 5

# Ceiling per attachment. A scanned contract fits comfortably; anything larger
# is a video or a backup somebody attached to the wrong thread.
DEFAULT_MAX_ATTACHMENT_MB = 25

# Messages examined per poll. A mailbox nobody has read for a year should not
# turn the first poll into an hour-long import.
MAX_MESSAGES_PER_POLL = 50


class MailboxError(Exception):
    pass


def poll_seconds(raw: str | None) -> int:
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return DEFAULT_POLL_SECONDS
    return max(MIN_POLL_SECONDS, value)


def parse_senders(raw: str) -> list[str]:
    """The allowlist, lower-cased. Blank means 'accept from anyone'."""
    return [s.strip().lower() for s in (raw or "").replace(",", "\n").splitlines() if s.strip()]


def sender_allowed(sender: str, allowed: list[str]) -> bool:
    """Whether a From address may deposit contracts.

    An entry is either a full address or a domain written as `@example.com`.
    Domains are the useful form — "anyone at our own company" is the rule most
    sites actually want, and listing every colleague by hand guarantees the
    allowlist is abandoned within a month.
    """
    if not allowed:
        return True
    address = (email.utils.parseaddr(sender or "")[1] or "").lower()
    if not address:
        return False
    domain = address.rpartition("@")[2]
    for entry in allowed:
        if entry.startswith("@"):
            if domain == entry[1:]:
                return True
        elif address == entry:
            return True
    return False


def decode_text(raw) -> str:
    """A header as a person wrote it.

    Subjects and names arrive RFC 2047-encoded (`=?utf-8?B?...?=`), and storing
    that verbatim as provenance would leave an ingestion log nobody can read.
    """
    if raw is None:
        return ""
    try:
        return str(make_header(decode_header(raw)))
    except Exception:
        return str(raw)


def message_key(message) -> str:
    """A stable identity for a message, so it is imported exactly once.

    Message-ID where there is one: it survives the message being moved between
    folders, which a UID does not. Where there is not — some scanners and fax
    gateways omit it — the sender, date and subject are hashed instead, which
    is stable for the same message and different for another.
    """
    message_id = (message.get("Message-ID") or "").strip()
    if message_id:
        return message_id[:200]
    digest = hashlib.sha256(
        "\x1f".join([
            message.get("From") or "", message.get("Date") or "",
            message.get("Subject") or "",
        ]).encode("utf-8", "replace")
    ).hexdigest()
    return f"nomsgid-{digest[:32]}"


def attachment_id(key: str, index: int) -> str:
    """The `external_id` an attachment is imported under."""
    return f"mail:{key}#{index}"


def safe_filename(raw: str, fallback: str) -> str:
    """A filename safe to write into the staging directory.

    The name comes from whoever sent the email. `../../etc/cron.d/x` is a
    filename as far as a mail client is concerned, so only the basename is
    kept and anything exotic in it is replaced.
    """
    name = Path(decode_text(raw) or "").name
    name = re.sub(r"[^A-Za-z0-9._ \-()]+", "_", name).strip(". ")
    return name or fallback


def wanted_attachments(message, extensions: list[str], max_bytes: int) -> list[dict]:
    """The parts of a message worth importing, with why the others were not.

    Returns every candidate part annotated with a `skip` reason rather than
    silently dropping it: "the contract was attached and nothing happened" is
    the complaint this has to be able to answer.
    """
    found: list[dict] = []
    index = 0
    for part in message.walk():
        if part.get_content_maintype() == "multipart":
            continue
        disposition = (part.get("Content-Disposition") or "").lower()
        filename = part.get_filename()
        if not filename and "attachment" not in disposition:
            continue           # the message body, not an attachment
        index += 1
        name = safe_filename(filename or "", f"attachment-{index}")
        entry = {"index": index, "filename": name, "skip": None, "data": None}
        if extensions and not any(name.lower().endswith(ext) for ext in extensions):
            entry["skip"] = f"{name}: not a supported file type"
            found.append(entry)
            continue
        try:
            data = part.get_payload(decode=True) or b""
        except Exception as exc:
            entry["skip"] = f"{name}: could not be decoded ({exc})"
            found.append(entry)
            continue
        if not data:
            entry["skip"] = f"{name}: empty"
        elif len(data) > max_bytes:
            entry["skip"] = f"{name}: larger than the {max_bytes // (1024 * 1024)} MB limit"
        else:
            entry["data"] = data
        found.append(entry)
    return found


def _summarize(report: dict) -> str:
    if report["errors"]:
        if len(report["errors"]) == 1:
            return report["errors"][0]
        return f"{len(report['errors'])} problem(s): " + "; ".join(report["errors"][:3])
    if report["imported"]:
        return f"Imported {report['imported']} attachment(s) from {report['messages']} message(s)."
    if report["messages"] == 0:
        return "Connected — no unread messages in that folder."
    if report["skipped_sender"]:
        return (f"{report['messages']} message(s) read, none from an allowed sender. "
                f"{report['skipped_sender']} were skipped on the sender allowlist.")
    if not report["candidates"]:
        return (f"{report['messages']} message(s) read, none with an attachment this "
                f"system ingests.")
    return f"Up to date — {report['messages']} message(s) read, nothing new to import."


_last_poll: dict | None = None


def last_poll() -> dict | None:
    return _last_poll


def _record_poll(report: dict) -> None:
    global _last_poll
    _last_poll = {
        "at": datetime.now(timezone.utc).isoformat(),
        "ok": report["ok"],
        "message": report["message"],
        "imported": report["imported"],
        "messages": report["messages"],
    }


def _connect(cfg: dict):
    """Open and authenticate an IMAP connection, or say what to fix."""
    host, port = cfg["host"], cfg["port"]
    try:
        client = (imaplib.IMAP4_SSL(host, port) if cfg["ssl"]
                  else imaplib.IMAP4(host, port))
    except Exception as exc:
        raise MailboxError(
            f"Could not reach the mail server at {host}:{port} — {exc}. Check the "
            "host, the port, and whether this server is allowed to connect to it."
        ) from exc
    if not cfg["ssl"] and cfg.get("starttls"):
        try:
            client.starttls()
        except Exception as exc:
            raise MailboxError(f"STARTTLS was refused by {host}: {exc}") from exc
    try:
        client.login(cfg["username"], cfg["password"])
    except Exception as exc:
        raise MailboxError(
            f"The mail server rejected the sign-in for {cfg['username']}: {exc}. "
            "Check the username and password — many providers need an app password "
            "rather than the account password."
        ) from exc
    return client


class MailboxWatcher:
    """Polls a mailbox on an interval in a background thread."""

    def __init__(self, extraction_queue):
        self.extraction_queue = extraction_queue
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._lock = threading.Lock()

    def _config(self) -> dict:
        db = SessionLocal()
        try:
            return {
                "enabled": get_setting(db, "mailbox_enabled") == "true",
                "host": (get_setting(db, "mailbox_host") or "").strip(),
                "port": int(get_setting(db, "mailbox_port") or 993),
                "ssl": get_setting(db, "mailbox_ssl") != "false",
                "starttls": get_setting(db, "mailbox_starttls") == "true",
                "username": (get_setting(db, "mailbox_username") or "").strip(),
                "password": get_setting(db, "mailbox_password") or "",
                "folder": (get_setting(db, "mailbox_folder") or "INBOX").strip(),
                "poll_seconds": poll_seconds(get_setting(db, "mailbox_poll_seconds")),
                "staging_dir": get_setting(db, "mailbox_staging_dir") or "./mail_staging",
                "allowed_senders": parse_senders(get_setting(db, "mailbox_allowed_senders")),
                "max_bytes": int(float(get_setting(db, "mailbox_max_attachment_mb")
                                       or DEFAULT_MAX_ATTACHMENT_MB) * 1024 * 1024),
                "extensions": [
                    e.strip().lower()
                    for e in (get_setting(db, "supported_extensions") or "").split(",")
                    if e.strip()
                ],
            }
        finally:
            db.close()

    def poll_once(self) -> int:
        return self.poll_report()["imported"]

    def poll_report(self, manual: bool = False) -> dict:
        """Import attachments from unread mail, and explain whatever happened.

        `manual` marks a poll an administrator asked for. Those run even when
        background monitoring is off, because the button is how a setup is
        tested before it is switched on.
        """
        cfg = self._config()
        report: dict = {
            "enabled": cfg["enabled"], "mailbox": cfg["username"], "folder": cfg["folder"],
            "messages": 0, "candidates": 0, "imported": 0, "skipped_sender": 0,
            "skipped": [], "errors": [], "warnings": [], "ok": True, "message": "",
        }

        def fail(message: str) -> dict:
            report["ok"] = False
            if message not in report["errors"]:
                report["errors"].append(message)
            report["message"] = " ".join(report["warnings"] + [message])
            _record_poll(report)
            return report

        if not cfg["enabled"]:
            if not manual:
                return fail("Mailbox monitoring is off — set it to Enabled and save first.")
            report["warnings"].append(
                "Background monitoring is off, so this was a one-off poll — set Mailbox "
                "monitoring to Enabled and save to have it run on its own.")
        if not cfg["host"]:
            return fail("No mail server is configured.")
        if not cfg["username"]:
            return fail("No mailbox username is configured.")

        staging = Path(cfg["staging_dir"])
        try:
            staging.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            return fail(f"Cannot create the staging directory {staging}: {exc}")

        try:
            client = _connect(cfg)
        except MailboxError as exc:
            return fail(str(exc))
        except Exception as exc:
            log.exception("Unexpected error connecting to the mailbox")
            return fail(f"Could not connect to the mailbox: {exc}")

        try:
            self._poll_with(client, cfg, report, staging)
        except MailboxError as exc:
            return fail(str(exc))
        except Exception as exc:
            log.exception("Mailbox poll failed")
            return fail(f"The mailbox poll failed: {exc}")
        finally:
            try:
                client.logout()
            except Exception:
                pass

        report["message"] = " ".join(report["warnings"] + [_summarize(report)])
        if not report["ok"]:
            log.warning("Mailbox poll finished with problems: %s", report["message"])
        _record_poll(report)
        return report

    def _poll_with(self, client, cfg: dict, report: dict, staging: Path) -> None:
        status, _ = client.select(cfg["folder"])
        if status != "OK":
            raise MailboxError(
                f"The folder {cfg['folder']!r} could not be opened. Check the name — "
                "it is case-sensitive on most servers, and nested folders usually need "
                "a separator such as INBOX/Contracts.")

        status, data = client.search(None, "UNSEEN")
        if status != "OK":
            raise MailboxError("The mail server refused the search for unread messages.")
        uids = (data[0] or b"").split()[:MAX_MESSAGES_PER_POLL]

        existing = self._imported_ids()
        for uid in uids:
            try:
                self._handle_message(client, uid, cfg, report, staging, existing)
            except Exception as exc:
                # One unreadable message must not stop the rest of the mailbox.
                err = f"Message {uid.decode(errors='replace')} could not be processed: {exc}"
                report["errors"].append(err)
                report["ok"] = False
                log.exception("Failed on message %s", uid)

    def _imported_ids(self) -> set[str]:
        db = SessionLocal()
        try:
            return {
                row[0] for row in
                db.query(IngestionFile.external_id)
                .filter(IngestionFile.source == "MAIL")
                .filter(IngestionFile.external_id.isnot(None))
                .all()
            }
        finally:
            db.close()

    def _handle_message(self, client, uid, cfg: dict, report: dict,
                        staging: Path, existing: set[str]) -> None:
        status, data = client.fetch(uid, "(RFC822)")
        if status != "OK" or not data or not data[0]:
            raise MailboxError("the server returned nothing for it")
        raw = data[0][1] if isinstance(data[0], (tuple, list)) else data[0]
        message = email.message_from_bytes(raw)
        report["messages"] += 1

        sender = decode_text(message.get("From"))
        subject = decode_text(message.get("Subject")) or "(no subject)"
        if not sender_allowed(sender, cfg["allowed_senders"]):
            report["skipped_sender"] += 1
            report["skipped"].append(f"{sender}: not on the allowed-sender list")
            self._mark_seen(client, uid)
            return

        key = message_key(message)
        parts = wanted_attachments(message, cfg["extensions"], cfg["max_bytes"])
        report["candidates"] += sum(1 for p in parts if p["data"])
        for part in parts:
            if part["skip"]:
                report["skipped"].append(f"{subject} — {part['skip']}")
                continue
            external = attachment_id(key, part["index"])
            if external in existing:
                continue
            dest = staging / f"{hashlib.sha256(external.encode()).hexdigest()[:16]}__{part['filename']}"
            dest.write_bytes(part["data"])
            from .watcher import register_file

            register_file(
                dest, cfg["staging_dir"], self.extraction_queue,
                source="MAIL", external_id=external,
                # Provenance: who sent it and under what subject. "Where did
                # this contract come from" is the first question asked about one
                # nobody recognises, and a staging path cannot answer it.
                subfolder_label=f"mail:{sender} — {subject}"[:250],
            )
            existing.add(external)
            report["imported"] += 1

        # Marked read only after the message has been dealt with, so a crash
        # mid-message leaves it to be picked up again rather than skipped. A
        # repeat is harmless: the external id makes importing idempotent.
        self._mark_seen(client, uid)

    def _mark_seen(self, client, uid) -> None:
        try:
            client.store(uid, "+FLAGS", "\\Seen")
        except Exception:
            # Failing to flag means the message is read again next poll and its
            # attachments are recognised as already imported. Noisy, not wrong.
            log.warning("Could not mark message %s as read", uid, exc_info=True)

    # -- background loop ---------------------------------------------------
    def _loop(self, stop: threading.Event):
        stop.wait(STARTUP_DELAY_SECONDS)
        while not stop.is_set():
            interval = DEFAULT_POLL_SECONDS
            try:
                self.poll_once()
                interval = self._config()["poll_seconds"]
            except Exception:
                log.exception("Mailbox poll loop error")
            stop.wait(interval)

    def start(self):
        with self._lock:
            try:
                cfg = self._config()
            except Exception:
                log.exception("Mailbox watcher could not read its configuration")
                return
            if not cfg["enabled"]:
                log.info("Mailbox monitoring disabled by configuration")
                return
            stop = threading.Event()
            self._stop = stop
            self._thread = threading.Thread(target=self._loop, args=(stop,), daemon=True,
                                            name="mailbox-watcher")
            self._thread.start()
            log.info("Mailbox monitoring started (%s, every %ds)",
                     cfg["username"], cfg["poll_seconds"])

    def restart(self):
        self.stop()
        self.start()

    def running(self) -> bool:
        thread = self._thread
        return bool(thread is not None and thread.is_alive())

    def stop(self):
        with self._lock:
            self._stop.set()
            self._thread = None
