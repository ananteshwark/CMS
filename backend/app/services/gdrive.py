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
import time
from pathlib import Path

from ..database import SessionLocal
from ..models import IngestionFile, IngestionStatus
from .settings_store import get_setting

log = logging.getLogger(__name__)

DRIVE_SCOPES = ["https://www.googleapis.com/auth/drive.readonly"]
_FOLDER_MIME = "application/vnd.google-apps.folder"
_GOOGLE_DOC_MIME = "application/vnd.google-apps.document"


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


def _build_service(credentials_json: str):
    try:
        from google.oauth2 import service_account
        from googleapiclient.discovery import build
    except ImportError as exc:  # optional dependency, only needed when Drive is on
        raise GoogleDriveError(
            "google-api-python-client / google-auth not installed — required for "
            "Google Drive monitoring"
        ) from exc
    try:
        info = json.loads(credentials_json)
    except (json.JSONDecodeError, TypeError) as exc:
        raise GoogleDriveError("Google Drive service-account credentials are not valid JSON") from exc
    creds = service_account.Credentials.from_service_account_info(info, scopes=DRIVE_SCOPES)
    return build("drive", "v3", credentials=creds, cache_discovery=False)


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
                "poll_seconds": max(30, int(get_setting(db, "gdrive_poll_seconds") or 300)),
                "staging_dir": get_setting(db, "gdrive_staging_dir") or "./gdrive_staging",
                "extensions": supported_extensions(db),
            }
        finally:
            db.close()

    def poll_once(self) -> int:
        """Import any new files from all configured Drive folders. Returns count."""
        cfg = self._config()
        if not cfg["enabled"] or not cfg["folder_ids"] or not cfg["credentials"]:
            return 0
        service = _build_service(cfg["credentials"])
        staging = Path(cfg["staging_dir"])
        staging.mkdir(parents=True, exist_ok=True)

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

        imported = 0
        for folder_id in cfg["folder_ids"]:
            try:
                drive_files = _list_folder(service, folder_id)
            except Exception:
                log.exception("Google Drive listing failed for folder %s", folder_id)
                continue
            candidates = [f for f in drive_files if is_supported_drive_file(f, cfg["extensions"])]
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
                    imported += 1
                except Exception:
                    log.exception("Failed to import Drive file %s (%s)", meta.get("name"), meta.get("id"))
        if imported:
            log.info("Google Drive poll imported %d new file(s)", imported)
        return imported

    def _loop(self):
        # Small initial delay so the app finishes starting before the first poll
        self._stop.wait(5)
        while not self._stop.is_set():
            try:
                self.poll_once()
            except GoogleDriveError as exc:
                log.warning("Google Drive poll skipped: %s", exc)
            except Exception:
                log.exception("Google Drive poll loop error")
            interval = self._config()["poll_seconds"]
            self._stop.wait(interval)

    def start(self):
        with self._lock:
            cfg = self._config()
            if not cfg["enabled"]:
                log.info("Google Drive monitoring disabled by configuration")
                return
            self._stop.clear()
            self._thread = threading.Thread(target=self._loop, daemon=True, name="gdrive-watcher")
            self._thread.start()
            log.info("Google Drive monitoring started (%d folder(s), every %ds)",
                     len(cfg["folder_ids"]), cfg["poll_seconds"])

    def restart(self):
        self.stop()
        self.start()

    def stop(self):
        with self._lock:
            self._stop.set()
            self._thread = None
