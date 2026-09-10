"""Google Drive monitoring says why it is not working.

The reported symptom was "Drive monitoring does nothing even after putting in
the JSON credentials", and every path that produces it was silent:

  - a credential blob Google's loader rejects raised a bare ValueError out of
    `_build_service`, which `poll_report` did not catch — so "Poll now" was a
    500 with no message, and the background loop swallowed it and retried
    forever;
  - the status panel called the poller "Running" whenever a thread object
    existed, including when every poll failed and when the thread was dead;
  - a non-numeric poll interval made `int()` raise inside `_config()`, taking
    out both the settings save and the poll thread;
  - a folder whose files are all unsupported types reported "nothing new to
    import", which is what a healthy, up-to-date poll says.

These tests drive the real `poll_report` with a fake Drive service, so they
assert on the message an admin actually reads.
"""
import json
import threading

import pytest

from app.services import gdrive
from app.services.gdrive import (
    DEFAULT_POLL_SECONDS,
    GoogleDriveError,
    GoogleDriveWatcher,
    _build_service,
    _summarize_report,
    poll_seconds,
    validate_credentials,
)

# A structurally valid service-account key. The private key is not a real one —
# nothing here reaches Google — but it is shaped like one, which is all
# `validate_credentials` looks at.
GOOD_KEY = json.dumps({
    "type": "service_account",
    "project_id": "cms-demo",
    "private_key_id": "abc123",
    "private_key": "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN\n-----END PRIVATE KEY-----\n",
    "client_email": "cms@cms-demo.iam.gserviceaccount.com",
    "client_id": "1234567890",
    "token_uri": "https://oauth2.googleapis.com/token",
})


class TestValidateCredentials:
    def test_a_real_looking_key_passes(self):
        assert validate_credentials(GOOD_KEY) is None

    def test_an_oauth_client_id_file_is_named_as_such(self):
        """The single most common mistake: the Cloud Console offers this
        download two screens away and calls it credentials.json too."""
        blob = json.dumps({"installed": {
            "client_id": "x.apps.googleusercontent.com", "client_secret": "y",
            "auth_uri": "https://accounts.google.com/o/oauth2/auth"}})
        problem = validate_credentials(blob)
        assert problem and "OAuth client ID" in problem
        assert "Service Accounts" in problem  # tells them where the right file is

    def test_a_web_oauth_client_is_caught_too(self):
        blob = json.dumps({"web": {"client_id": "x", "client_secret": "y"}})
        assert "OAuth client ID" in validate_credentials(blob)

    def test_a_gcloud_user_credential_is_named(self):
        blob = json.dumps({"type": "authorized_user", "client_id": "x",
                           "client_secret": "y", "refresh_token": "z"})
        assert "authorized_user" in validate_credentials(blob)

    def test_missing_fields_are_listed(self):
        blob = json.dumps({"type": "service_account", "project_id": "p"})
        problem = validate_credentials(blob)
        assert "client_email" in problem and "private_key" in problem

    def test_not_json_at_all(self):
        problem = validate_credentials("paste your key here")
        assert "not valid JSON" in problem

    def test_empty_is_reported_as_unconfigured(self):
        assert "No service-account credentials" in validate_credentials("")
        assert "No service-account credentials" in validate_credentials("   ")

    def test_a_key_that_is_not_a_pem_is_caught(self):
        blob = json.dumps({**json.loads(GOOD_KEY), "private_key": "abc123"})
        assert "PEM private key" in validate_credentials(blob)

    def test_a_key_whose_newlines_were_lost_is_caught(self):
        """Reformatted by an editor: both PEM markers survive, the body does
        not, and Google fails much later with "Could not deserialize key data"."""
        flattened = "-----BEGIN PRIVATE KEY----- MIIEvQIBADAN -----END PRIVATE KEY-----"
        blob = json.dumps({**json.loads(GOOD_KEY), "private_key": flattened})
        problem = validate_credentials(blob)
        assert problem and "newlines" in problem

    def test_a_json_array_is_not_a_key(self):
        assert validate_credentials("[]") is not None


class TestBuildService:
    def test_a_bad_blob_raises_our_own_error_not_a_valueerror(self):
        """The whole point: callers catch GoogleDriveError. A ValueError escaping
        here is what turned "Poll now" into a 500 with no explanation."""
        blob = json.dumps({"installed": {"client_id": "x"}})
        with pytest.raises(GoogleDriveError):
            _build_service(blob)

    def test_a_structurally_valid_but_undecodable_key_is_still_ours(self):
        """Passes every shape check, then Google's loader rejects the key
        material. That rejection is a ValueError and must not escape."""
        blob = json.dumps({**json.loads(GOOD_KEY),
                           "private_key": "-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----\n"})
        assert validate_credentials(blob) is None      # shape is fine
        with pytest.raises(GoogleDriveError) as exc:
            _build_service(blob)
        assert "rejected by Google" in str(exc.value)


class FakeFiles:
    def __init__(self, listing):
        self._listing = listing

    def list(self, **kwargs):
        parent = kwargs["q"].split("'")[1]
        return FakeRequest({"files": self._listing.get(parent, [])})


class FakeRequest:
    def __init__(self, payload):
        self._payload = payload

    def execute(self):
        return self._payload


class FakeService:
    def __init__(self, listing):
        self._files = FakeFiles(listing)

    def files(self):
        return self._files


@pytest.fixture
def drive(monkeypatch, tmp_path):
    """Run the real poll_report against a fake Drive and settings."""
    def _run(listing, *, credentials=GOOD_KEY, enabled=True, folders="folder1",
             extensions=(".pdf", ".docx"), manual=False):
        cfg = {
            "enabled": enabled,
            "folder_ids": [f for f in folders.split(",") if f],
            "credentials": credentials,
            "poll_seconds": 300,
            "staging_dir": str(tmp_path / "staging"),
            "extensions": list(extensions),
        }
        watcher = GoogleDriveWatcher(extraction_queue=None)
        monkeypatch.setattr(watcher, "_config", lambda: cfg)
        if listing is not None:
            monkeypatch.setattr(gdrive, "_build_service", lambda _c: FakeService(listing))
        return watcher.poll_report(manual=manual)
    return _run


class TestPollReportExplainsItself:
    def test_bad_credentials_come_back_as_a_message_not_an_exception(self, drive):
        report = drive(None, credentials=json.dumps({"installed": {"client_id": "x"}}))
        assert report["ok"] is False
        assert "OAuth client ID" in report["message"]

    def test_an_unexpected_error_is_still_a_message(self, drive, monkeypatch):
        """The original bug was an exception type nobody anticipated escaping to
        the API. Whatever a future client library raises, "Poll now" answers with
        a report, not a 500."""
        def _boom(_c):
            raise RuntimeError("proxy refused CONNECT")
        # listing=None so the fixture leaves `_build_service` alone and this
        # stand-in is the one that runs.
        monkeypatch.setattr(gdrive, "_build_service", _boom)
        report = drive(None)
        assert report["ok"] is False
        assert "proxy refused CONNECT" in report["message"]

    def test_no_credentials_says_so(self, drive):
        report = drive(None, credentials="")
        assert report["ok"] is False
        assert "No service-account credentials" in report["message"]

    def test_files_seen_but_none_importable_is_its_own_answer(self, client, drive):
        """Distinct from "up to date": same observable (nothing imported),
        completely different fix (add the extension, not share the folder)."""
        listing = {"folder1": [
            {"id": "1", "name": "notes.txt", "mimeType": "text/plain"},
            {"id": "2", "name": "budget", "mimeType": "application/vnd.google-apps.spreadsheet"},
        ]}
        report = drive(listing)
        assert report["seen"] == 2
        assert report["candidates"] == 0
        assert "none has a supported file type" in report["message"]
        assert ".pdf" in report["message"]   # names what would work

    def test_an_empty_folder_still_points_at_sharing(self, client, drive):
        report = drive({"folder1": []})
        assert "shared with the service account" in report["message"]

    def test_a_healthy_up_to_date_poll_is_not_reported_as_a_problem(self, client, drive, monkeypatch):
        """The importable file is already imported — genuinely nothing to do."""
        listing = {"folder1": [{"id": "abc", "name": "msa.pdf", "mimeType": "application/pdf"}]}
        monkeypatch.setattr(gdrive, "select_new_drive_files", lambda _e, _f: [])
        report = drive(listing)
        assert report["ok"] is True
        assert report["candidates"] == 1
        assert "nothing new to import" in report["message"]

    def test_the_background_loop_still_stops_when_disabled(self, drive):
        report = drive(None, enabled=False)
        assert "set it to Enabled" in report["message"]

    def test_a_manual_poll_runs_even_when_monitoring_is_off(self, client, drive):
        """The button is how you test a setup before switching it on. Refusing
        with "monitoring is off" answered a question nobody asked, and hid
        whatever was actually wrong behind it."""
        listing = {"folder1": [{"id": "a", "name": "msa.pdf", "mimeType": "application/pdf"}]}
        report = drive(listing, enabled=False, manual=True)
        assert report["seen"] == 1, "the manual poll never reached Drive"
        assert report["candidates"] == 1

    def test_a_manual_poll_still_says_monitoring_is_off(self, client, drive):
        report = drive({"folder1": []}, enabled=False, manual=True)
        assert "Background monitoring is off" in report["message"]

    def test_a_manual_poll_reports_the_real_problem_not_the_off_switch(self, drive):
        """The case that sent the admin round in circles: bad key *and* not yet
        enabled. The key is what needs fixing, so the key is what it says."""
        report = drive(None, enabled=False, manual=True,
                       credentials=json.dumps({"installed": {"client_id": "x"}}))
        assert "OAuth client ID" in report["message"]

    def test_no_folders_says_so(self, drive):
        report = drive(None, folders="")
        assert "No Drive folder IDs" in report["message"]

    def test_every_failure_path_records_an_error_entry(self, drive):
        """The panel renders `errors`; a message with no matching entry left the
        error table empty next to a red banner."""
        for report in (drive(None, enabled=False), drive(None, folders=""),
                       drive(None, credentials="nonsense")):
            assert report["errors"], report["message"]


class TestLastPollIsRecorded:
    def test_a_failed_poll_is_remembered(self, drive):
        gdrive._last_poll = None
        drive(None, credentials=json.dumps({"web": {"client_id": "x"}}))
        last = gdrive.last_poll()
        assert last["ok"] is False and "OAuth client ID" in last["message"]
        assert last["at"]

    def test_a_successful_poll_is_remembered(self, client, drive):
        gdrive._last_poll = None
        drive({"folder1": []})
        assert gdrive.last_poll()["ok"] is True

    def test_the_status_endpoint_reports_it(self, client, admin_headers, drive):
        gdrive._last_poll = None
        drive(None, credentials="not json")
        status = client.get("/api/settings/system-status", headers=admin_headers).json()
        assert status["gdrive"]["last_poll"]["ok"] is False
        assert "not valid JSON" in status["gdrive"]["last_poll"]["message"]

    def test_status_reports_no_poll_before_one_runs(self, client, admin_headers):
        gdrive._last_poll = None
        status = client.get("/api/settings/system-status", headers=admin_headers).json()
        assert status["gdrive"]["last_poll"] is None


class TestPollSeconds:
    @pytest.mark.parametrize("raw,expected", [
        ("300", 300),
        (" 600 ", 600),
        ("10", 30),          # clamped to the floor
        ("", DEFAULT_POLL_SECONDS),
        (None, DEFAULT_POLL_SECONDS),
        ("5 minutes", DEFAULT_POLL_SECONDS),
        ("abc", DEFAULT_POLL_SECONDS),
        ("30.5", DEFAULT_POLL_SECONDS),
    ])
    def test_never_raises(self, raw, expected):
        """It is read on every loop iteration and every settings save. Raising
        killed the poll thread and 500'd the save that caused it."""
        assert poll_seconds(raw) == expected


class TestTheWatcherThread:
    def test_running_is_false_for_a_dead_thread(self):
        """`_thread is not None` reported Running for a thread that had already
        died, which is exactly the state a silent failure leaves behind."""
        watcher = GoogleDriveWatcher(extraction_queue=None)
        watcher._thread = threading.Thread(target=lambda: None)
        watcher._thread.start()
        watcher._thread.join()
        assert watcher.running() is False

    def test_running_is_false_before_start(self):
        assert GoogleDriveWatcher(extraction_queue=None).running() is False

    def test_restart_does_not_leave_the_old_poller_running(self, monkeypatch):
        """A shared stop event made restart a race: stop() set it, start()
        cleared it microseconds later, and the old thread — asleep in wait() —
        woke to an unset event and kept polling beside its replacement. Every
        save of a Drive setting added another poller.
        """
        polled = threading.Event()

        def _config(self):
            return {"enabled": True, "folder_ids": ["f"], "credentials": GOOD_KEY,
                    "poll_seconds": 30, "staging_dir": "/tmp", "extensions": [".pdf"]}

        def _poll(self):
            polled.set()
            return 0

        monkeypatch.setattr(GoogleDriveWatcher, "_config", _config)
        monkeypatch.setattr(GoogleDriveWatcher, "poll_once", _poll)
        # Reach the first poll at once, and loop tightly enough that a thread
        # which should have exited gets many chances to prove it has not.
        monkeypatch.setattr(gdrive, "STARTUP_DELAY_SECONDS", 0)
        monkeypatch.setattr(gdrive, "DEFAULT_POLL_SECONDS", 0.01)

        watcher = GoogleDriveWatcher(extraction_queue=None)
        first = second = None
        try:
            watcher.start()
            first = watcher._thread
            assert polled.wait(2), "the poll thread never ran"

            watcher.restart()
            second = watcher._thread
            assert second is not first

            first.join(timeout=2)
            assert not first.is_alive(), "the replaced poll thread is still polling"
            assert second.is_alive(), "the replacement thread is not running"
        finally:
            watcher.stop()
            for thread in (first, second):
                if thread is not None:
                    thread.join(timeout=2)

    def test_start_survives_a_config_it_cannot_read(self, monkeypatch):
        """start() runs inside the settings save; a config error there used to
        turn saving any Drive setting into a 500."""
        def _boom(self):
            raise RuntimeError("database is down")
        monkeypatch.setattr(GoogleDriveWatcher, "_config", _boom)
        watcher = GoogleDriveWatcher(extraction_queue=None)
        watcher.start()          # must not raise
        assert watcher.running() is False


class TestSavingCredentials:
    """Saving is where the admin is standing when they get this wrong."""

    def test_an_oauth_client_file_is_rejected_on_save(self, client, admin_headers):
        blob = json.dumps({"installed": {"client_id": "x", "client_secret": "y"}})
        res = client.put("/api/settings", headers=admin_headers,
                         json={"values": {"gdrive_credentials_json": blob}})
        assert res.status_code == 400
        assert "OAuth client ID" in res.json()["detail"]

    def test_a_valid_key_saves(self, client, admin_headers):
        res = client.put("/api/settings", headers=admin_headers,
                         json={"values": {"gdrive_credentials_json": GOOD_KEY}})
        assert res.status_code == 200
        # Stored, and masked on the way back out.
        assert res.json()["gdrive_credentials_json"] == "********"

    def test_the_mask_still_round_trips(self, client, admin_headers):
        """Saving another Drive field re-sends the mask; that must not be
        validated as a credential blob and reject the save."""
        client.put("/api/settings", headers=admin_headers,
                   json={"values": {"gdrive_credentials_json": GOOD_KEY}})
        res = client.put("/api/settings", headers=admin_headers,
                         json={"values": {"gdrive_credentials_json": "********",
                                          "gdrive_folder_ids": "folder-xyz"}})
        assert res.status_code == 200
        assert res.json()["gdrive_folder_ids"] == "folder-xyz"

    def test_clearing_the_credentials_is_allowed(self, client, admin_headers):
        res = client.put("/api/settings", headers=admin_headers,
                         json={"values": {"gdrive_credentials_json": ""}})
        assert res.status_code == 200

    def test_a_bad_poll_interval_does_not_break_the_save(self, client, admin_headers):
        """The field is free text in older builds; a value like "5 min" used to
        raise out of the live-restart hook and 500 the save."""
        res = client.put("/api/settings", headers=admin_headers,
                         json={"values": {"gdrive_poll_seconds": "5 min"}})
        assert res.status_code == 200


class TestSummaryWording:
    def test_a_single_error_is_quoted_verbatim(self):
        report = {"errors": ["Folder X: access denied"], "imported": 0, "seen": 0,
                  "candidates": 0}
        assert _summarize_report(report) == "Folder X: access denied"

    def test_imports_win_over_everything_else(self):
        report = {"errors": [], "imported": 3, "seen": 9, "candidates": 4}
        assert "Imported 3" in _summarize_report(report)

    def test_unsupported_types_lists_what_is_allowed(self):
        report = {"errors": [], "imported": 0, "seen": 4, "candidates": 0}
        assert ".docx" in _summarize_report(report, [".pdf", ".docx"])
