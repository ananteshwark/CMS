"""Google Drive folder monitoring (second ingestion source).

An admin configures a service-account credential (JSON) and one or more Drive
folder IDs. A background poller lists those folders recursively, downloads any
file it has not imported before into a local staging directory, and hands it to
the same `register_file` ingestion path used for local folders — so SHA-256
dedupe, extraction, validation, duplicate detection and reminders all apply
unchanged.

A Drive file is imported once (tracked by its Drive file id in
`ingestion_files.external_id`). Google-native Docs are exported to PDF; other
Google-native types (Sheets/Slides) are skipped as they are not contract
documents.
"""
import io
import json
import logging
import threading
from datetime import datetime, timezone
from pathlib import Path

from ..database import SessionLocal
from ..models import IngestionFile, IngestionStatus
from .settings_store import get_setting

log = logging.getLogger(__name__)

DRIVE_SCOPES = ["https://www.googleapis.com/auth/drive.readonly"]
_FOLDER_MIME = "application/vnd.google-apps.folder"
_GOOGLE_DOC_MIME = "application/vnd.google-apps.document"

DEFAULT_POLL_SECONDS = 300
MIN_POLL_SECONDS = 30
# Grace period before the first poll, so the app finishes starting first.
STARTUP_DELAY_SECONDS = 5

# Where to get the right file, quoted in every credential error: the single most
# common cause of "Drive monitoring does nothing" is the wrong JSON being pasted.
_KEY_HELP = ("Download it from Google Cloud Console → IAM & Admin → Service Accounts → "
             "(your account) → Keys → Add key → Create new key → JSON, and paste the "
             "whole file.")


class GoogleDriveError(Exception):
    pass


def supported_extensions(db) -> list[str]:
    return [e.strip().lower() for e in get_setting(db, "supported_extensions").split(",") if e.strip()]


def is_supported_drive_file(meta: dict, extensions: list[str]) -> bool:
    """A Drive file is importable if it's a Google Doc (exported to PDF) or its
    name ends with a supported extension."""
    mime = meta.get("mimeType", "")
    if mime == _FOLDER_MIME:
        return False
    if mime == _GOOGLE_DOC_MIME:
        return ".pdf" in extensions
    name = (meta.get("name") or "").lower()
    return any(name.endswith(ext) for ext in extensions)


def select_new_drive_files(existing_external_ids: set[str], drive_files: list[dict]) -> list[dict]:
    """Pure helper: Drive files not already imported (by file id). Testable."""
    return [f for f in drive_files if f.get("id") not in existing_external_ids]


def parse_folder_ids(raw: str) -> list[str]:
    return [line.strip() for line in raw.replace(",", "\n").splitlines() if line.strip()]


def service_account_email(credentials_json: str) -> str | None:
    """The client_email from the service-account JSON — the address a Drive
    folder must be shared with. Used to make access errors actionable."""
    try:
        return json.loads(credentials_json).get("client_email")
    except (json.JSONDecodeError, TypeError, AttributeError):
        return None


def _friendly_drive_error(exc: Exception, folder_id: str, sa_email: str | None) -> str:
    """Translate a Drive API failure into an actionable message for the admin."""
    msg = str(exc)
    status = getattr(getattr(exc, "resp", None), "status", None)
    who = f" ({sa_email})" if sa_email else ""
    if status in (404,) or "notFound" in msg:
        return (f"Folder {folder_id}: not found or not visible to the service account"
                f"{who}. Check the folder ID and share the folder with that account.")
    if status in (401, 403) or any(w in msg.lower() for w in ("forbidden", "insufficient", "permission")):
        return (f"Folder {folder_id}: access denied for the service account{who}. "
                f"Share the folder (Viewer) and ensure the Drive API is enabled for the project.")
    return f"Folder {folder_id}: listing failed — {msg}"


def _summarize_report(report: dict, extensions: list[str] | None = None) -> str:
    if report["errors"]:
        if len(report["errors"]) == 1:
            return report["errors"][0]
        return f"{len(report['errors'])} problem(s): " + "; ".join(report["errors"][:3])
    if report["imported"]:
        return f"Imported {report['imported']} new file(s)."
    if report["seen"] == 0:
        return ("Connected, but the configured folder(s) returned no files. Confirm the "
                "folder ID(s) and that each is shared with the service account.")
    if not report.get("candidates"):
        # Files are there and readable; none of them is a document this system
        # ingests. Reported as its own outcome because it looks identical to
        # "nothing new" from the outside and has a completely different fix.
        allowed = ", ".join(extensions or []) or "(none configured)"
        return (f"{report['seen']} file(s) seen, but none has a supported file type. "
                f"Supported extensions: {allowed}.")
    return f"Up to date — {report['seen']} file(s) seen, nothing new to import."


def poll_seconds(raw: str | None) -> int:
    """The poll interval, never raising on a value an admin typed by hand.

    This is read on every loop iteration and on every settings save. Letting
    int() raise here took out the poller *and* the save that caused it, leaving
    a dead thread the status panel still called Running.
    """
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return DEFAULT_POLL_SECONDS
    return max(MIN_POLL_SECONDS, value)


# Last poll outcome, shared by the background watcher and the ad-hoc watcher the
# "Poll now" button builds, so the admin panel can show what actually happened.
# A single dict rebind — readers see one state or the other, never a half-write.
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
        "seen": report["seen"],
    }


_REQUIRED_KEY_FIELDS = ("client_email", "private_key", "token_uri")


def validate_credentials(credentials_json: str) -> str | None:
    """Check a pasted credential blob, returning an actionable problem or None.

    Google's own loader rejects a bad blob with a ValueError whose text assumes
    you know its data model ("Service account info was not in the expected
    format, missing fields client_email, token_uri"). An admin reads that as a
    bug in this app, not as "you pasted the wrong file" — which is what it
    almost always means, because the Cloud Console offers an OAuth client ID
    download on a neighbouring screen and both files are called credentials.
    So the shape is checked here, where the answer can name the fix.
    """
    if not (credentials_json or "").strip():
        return "No service-account credentials JSON is configured. " + _KEY_HELP
    try:
        info = json.loads(credentials_json)
    except (json.JSONDecodeError, TypeError):
        return ("The credentials are not valid JSON — paste the contents of the key file "
                "exactly as downloaded, braces included. " + _KEY_HELP)
    if not isinstance(info, dict):
        return "The credentials JSON must be an object. " + _KEY_HELP

    # An OAuth client ID file: the wrong download, and the one most often taken.
    if "installed" in info or "web" in info:
        return ("This is an OAuth client ID file, not a service-account key — it has no "
                "client_email, so nothing can authenticate as an account Drive folders "
                "are shared with. " + _KEY_HELP)
    kind = info.get("type")
    if kind == "authorized_user":
        return ("This is a gcloud user credential (type \"authorized_user\"), not a "
                "service-account key. " + _KEY_HELP)
    if kind and kind != "service_account":
        return (f"Expected a service-account key but the JSON says type \"{kind}\". " + _KEY_HELP)

    missing = [f for f in _REQUIRED_KEY_FIELDS if not info.get(f)]
    if missing:
        return (f"The service-account JSON is missing {', '.join(missing)}. " + _KEY_HELP)

    key = info["private_key"]
    if not (isinstance(key, str) and "BEGIN PRIVATE KEY" in key and "END PRIVATE KEY" in key):
        return ("The private_key field does not contain a PEM private key. " + _KEY_HELP)
    # A key pasted through an editor that ate the \n escapes still has both
    # markers but no body, and fails much later with "Could not deserialize key
    # data" — which reads like a corrupt install rather than a bad paste.
    if "\n" not in key and "\\n" not in key:
        return ("The private_key is on a single line with its newlines lost — paste the key "
                "file without reformatting it. " + _KEY_HELP)
    return None


def _build_service(credentials_json: str):
    try:
        from google.oauth2 import service_account
        from googleapiclient.discovery import build
    except ImportError as exc:  # optional dependency, only needed when Drive is on
        raise GoogleDriveError(
            "google-api-python-client / google-auth not installed — required for "
            "Google Drive monitoring. Re-run the deploy script, which installs the "
            "backend requirements."
        ) from exc
    problem = validate_credentials(credentials_json)
    if problem:
        raise GoogleDriveError(problem)
    info = json.loads(credentials_json)
    try:
        creds = service_account.Credentials.from_service_account_info(info, scopes=DRIVE_SCOPES)
    except Exception as exc:  # ValueError and friends, incl. an undecodable key
        raise GoogleDriveError(
            f"The service account key was rejected by Google's client library: {exc}. "
            + _KEY_HELP
        ) from exc
    try:
        return build("drive", "v3", credentials=creds, cache_discovery=False)
    except Exception as exc:
        raise GoogleDriveError(f"Could not create the Drive client: {exc}") from exc


def _list_folder(service, folder_id: str) -> list[dict]:
    """List all non-trashed files under a folder, recursing into subfolders."""
    files: list[dict] = []
    stack = [folder_id]
    seen_folders: set[str] = set()
    while stack:
        current = stack.pop()
        if current in seen_folders:
            continue
        seen_folders.add(current)
        page_token = None
        while True:
            resp = service.files().list(
                q=f"'{current}' in parents and trashed=false",
                fields="nextPageToken, files(id,name,mimeType,modifiedTime,size)",
                pageSize=1000,
                pageToken=page_token,
                supportsAllDrives=True,
                includeItemsFromAllDrives=True,
            ).execute()
            for meta in resp.get("files", []):
                if meta.get("mimeType") == _FOLDER_MIME:
                    stack.append(meta["id"])
                else:
                    files.append(meta)
            page_token = resp.get("nextPageToken")
            if not page_token:
                break
    return files


def _download(service, meta: dict, dest: Path) -> Path:
    from googleapiclient.http import MediaIoBaseDownload

    if meta.get("mimeType") == _GOOGLE_DOC_MIME:
        request = service.files().export_media(fileId=meta["id"], mimeType="application/pdf")
        if dest.suffix.lower() != ".pdf":
            dest = dest.with_suffix(".pdf")
    else:
        request = service.files().get_media(fileId=meta["id"], supportsAllDrives=True)

    buffer = io.BytesIO()
    downloader = MediaIoBaseDownload(buffer, request)
    done = False
    while not done:
        _status, done = downloader.next_chunk()
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(buffer.getvalue())
    return dest


class GoogleDriveWatcher:
    """Polls configured Drive folders on an interval in a background thread."""

    def __init__(self, extraction_queue):
        self.extraction_queue = extraction_queue
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._lock = threading.Lock()

    def _config(self) -> dict:
        db = SessionLocal()
        try:
            return {
                "enabled": get_setting(db, "gdrive_enabled") == "true",
                "folder_ids": parse_folder_ids(get_setting(db, "gdrive_folder_ids")),
                "credentials": get_setting(db, "gdrive_credentials_json"),
                "poll_seconds": poll_seconds(get_setting(db, "gdrive_poll_seconds")),
                "staging_dir": get_setting(db, "gdrive_staging_dir") or "./gdrive_staging",
                "extensions": supported_extensions(db),
            }
        finally:
            db.close()

    def poll_once(self) -> int:
        """Import any new files from all configured Drive folders. Returns count."""
        return self.poll_report()["imported"]

    def poll_report(self, manual: bool = False) -> dict:
        """Run a poll and return a detailed report (for the admin "Poll now"
        button): per-folder counts and actionable errors, so a zero-import poll
        explains *why* (no credentials, folder not shared, …).

        `manual` marks a poll the admin asked for by clicking the button. Those
        run even when background monitoring is off, because the button is how
        you test a setup before switching it on — refusing with "monitoring is
        off" answered a question nobody asked and hid the credential problem
        behind it. The background loop passes manual=False and keeps the guard,
        so turning monitoring off still stops it importing.
        """
        cfg = self._config()
        sa_email = service_account_email(cfg["credentials"]) if cfg["credentials"] else None
        report: dict = {
            "enabled": cfg["enabled"],
            "service_account_email": sa_email,
            "folders": [],
            "imported": 0,
            "seen": 0,
            "candidates": 0,
            "errors": [],
            "warnings": [],
            "ok": True,
            "message": "",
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
                return fail("Google Drive monitoring is off — set it to Enabled and save first.")
            report["warnings"].append(
                "Background monitoring is off, so this was a one-off poll — set Drive "
                "monitoring to Enabled and save to have it run on its own.")
        if not cfg["folder_ids"]:
            return fail("No Drive folder IDs are configured.")

        try:
            service = _build_service(cfg["credentials"])
        except GoogleDriveError as exc:
            return fail(str(exc))
        except Exception as exc:  # nothing from a credential blob should reach the caller
            log.exception("Unexpected error building the Drive client")
            return fail(f"Could not connect to Google Drive: {exc}")

        staging = Path(cfg["staging_dir"])
        try:
            staging.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            return fail(f"Cannot create staging directory {staging}: {exc}")

        db = SessionLocal()
        try:
            existing_ids = {
                row[0]
                for row in db.query(IngestionFile.external_id)
                .filter(IngestionFile.external_id.isnot(None))
                .filter(IngestionFile.status != IngestionStatus.FAILED)
                .all()
            }
        finally:
            db.close()

        for folder_id in cfg["folder_ids"]:
            fr = {"id": folder_id, "listed": 0, "candidates": 0, "imported": 0, "error": None}
            try:
                drive_files = _list_folder(service, folder_id)
            except Exception as exc:
                fr["error"] = _friendly_drive_error(exc, folder_id, sa_email)
                report["errors"].append(fr["error"])
                report["ok"] = False
                log.exception("Google Drive listing failed for folder %s", folder_id)
                report["folders"].append(fr)
                continue
            fr["listed"] = len(drive_files)
            report["seen"] += len(drive_files)
            candidates = [f for f in drive_files if is_supported_drive_file(f, cfg["extensions"])]
            fr["candidates"] = len(candidates)
            report["candidates"] += len(candidates)
            for meta in select_new_drive_files(existing_ids, candidates):
                try:
                    safe_name = Path(meta["name"]).name or meta["id"]
                    dest = staging / folder_id / f"{meta['id']}__{safe_name}"
                    dest = _download(service, meta, dest)
                    from .watcher import register_file

                    register_file(
                        dest,
                        cfg["staging_dir"],
                        self.extraction_queue,
                        source="GDRIVE",
                        external_id=meta["id"],
                        subfolder_label=f"gdrive:{folder_id}",
                    )
                    existing_ids.add(meta["id"])
                    fr["imported"] += 1
                    report["imported"] += 1
                except Exception as exc:
                    err = f"Import failed for {meta.get('name')} ({meta.get('id')}): {exc}"
                    report["errors"].append(err)
                    report["ok"] = False
                    log.exception("Failed to import Drive file %s (%s)", meta.get("name"), meta.get("id"))
            report["folders"].append(fr)

        if report["imported"]:
            log.info("Google Drive poll imported %d new file(s)", report["imported"])
        report["message"] = " ".join(
            report["warnings"] + [_summarize_report(report, cfg["extensions"])])
        if not report["ok"]:
            log.warning("Google Drive poll finished with problems: %s", report["message"])
        _record_poll(report)
        return report

    def _loop(self, stop: threading.Event):
        stop.wait(STARTUP_DELAY_SECONDS)
        while not stop.is_set():
            interval = DEFAULT_POLL_SECONDS
            try:
                self.poll_once()
                interval = self._config()["poll_seconds"]
            except GoogleDriveError as exc:
                log.warning("Google Drive poll skipped: %s", exc)
            except Exception:
                # Reading the interval is inside the try on purpose: it touches
                # the database, and letting it throw here used to kill the
                # thread outright while the panel still reported "Running".
                log.exception("Google Drive poll loop error")
            stop.wait(interval)

    def start(self):
        with self._lock:
            try:
                cfg = self._config()
            except Exception:
                # Called from the settings save; a config that cannot be read
                # must not turn saving settings into a 500.
                log.exception("Google Drive watcher could not read its configuration")
                return
            if not cfg["enabled"]:
                log.info("Google Drive monitoring disabled by configuration")
                return
            # Each thread owns its stop event. Sharing one made restart() a race:
            # stop() set it, start() cleared it microseconds later, and the old
            # thread — still asleep in wait() — woke to an unset event and kept
            # polling alongside its replacement.
            stop = threading.Event()
            self._stop = stop
            self._thread = threading.Thread(
                target=self._loop, args=(stop,), daemon=True, name="gdrive-watcher")
            self._thread.start()
            log.info("Google Drive monitoring started (%d folder(s), every %ds)",
                     len(cfg["folder_ids"]), cfg["poll_seconds"])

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
