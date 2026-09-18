"""Contracts that arrive by email (R6).

There were two ingestion sources — a watched folder and Google Drive — and
executed contracts arrive as email attachments almost everywhere, so somebody
was saving them to a folder by hand. That is the manual step the pipeline
exists to remove, and the point at which contracts go missing.

The tests drive the real poller against a fake IMAP server that returns real
RFC 822 bytes, so the parsing under test is the parsing that runs: encoded
headers, nested multiparts, hostile filenames and all. A fake that returned
pre-parsed dictionaries would test nothing worth testing.

An email address is an open door in a way a watched folder is not — anyone who
knows it can put a file in front of the extraction pipeline — so the refusals
below matter as much as the imports.
"""
import email.message
import uuid
from email.header import Header

import pytest

from app.models import IngestionFile
from app.services import mailbox
from app.services.mailbox import MailboxWatcher


def build_message(*, sender="Priya Nair <priya@iks.example>", subject="Executed MSA",
                  attachments=(), message_id=None, body="Please file the attached."):
    """A real email, assembled the way a mail client assembles one."""
    msg = email.message.EmailMessage()
    msg["From"] = sender
    msg["To"] = "contracts@iks.example"
    msg["Subject"] = subject
    msg["Date"] = "Tue, 16 Sep 2026 09:15:00 +0530"
    if message_id is not False:
        msg["Message-ID"] = message_id or f"<{uuid.uuid4().hex}@iks.example>"
    msg.set_content(body)
    for name, data in attachments:
        msg.add_attachment(data, maintype="application", subtype="pdf", filename=name)
    return msg.as_bytes()


class FakeImap:
    """Enough of imaplib to drive the poller, and nothing more.

    Records what the poller did to the mailbox — which messages it marked read,
    whether it logged out — because those are behaviours worth asserting and a
    mock that only returns data cannot show them.
    """

    def __init__(self, messages, *, select_ok=True, search_ok=True, broken=()):
        self.messages = dict(messages)          # uid bytes -> raw bytes
        self.select_ok = select_ok
        self.search_ok = search_ok
        # Uids the server lists but then refuses to hand over — a real thing
        # mailboxes do, and the case that must not cost the rest of the poll.
        self.broken = set(broken)
        self.seen: list[bytes] = []
        self.logged_out = False
        self.selected = None

    def select(self, folder):
        self.selected = folder
        return ("OK" if self.select_ok else "NO"), [b""]

    def search(self, charset, criteria):
        assert criteria == "UNSEEN", "the poller must only read unread mail"
        if not self.search_ok:
            return "NO", [b""]
        return "OK", [b" ".join(self.messages)]

    def fetch(self, uid, spec):
        if uid in self.broken:
            return "NO", [None]
        raw = self.messages.get(uid)
        if raw is None:
            return "NO", [None]
        return "OK", [(b"1 (RFC822 {%d}" % len(raw), raw)]

    def store(self, uid, flags, value):
        self.seen.append(uid)
        return "OK", [b""]

    def logout(self):
        self.logged_out = True
        return "BYE", [b""]


@pytest.fixture
def poll(client, tmp_path, monkeypatch):
    """Run the real poll_report against a fake server and settings."""
    def _run(messages, *, enabled=True, allowed="", extensions=(".pdf", ".docx"),
             max_mb=25, manual=False, server=None, connect_error=None):
        fake = server or FakeImap(messages)
        cfg = {
            "enabled": enabled, "host": "mail.iks.example", "port": 993, "ssl": True,
            "starttls": False, "username": "contracts@iks.example", "password": "x",
            "folder": "INBOX", "poll_seconds": 300,
            "staging_dir": str(tmp_path / "mail"),
            "allowed_senders": mailbox.parse_senders(allowed),
            "max_bytes": int(max_mb * 1024 * 1024),
            "extensions": list(extensions),
        }
        watcher = MailboxWatcher(extraction_queue=None)
        monkeypatch.setattr(watcher, "_config", lambda: cfg)
        if connect_error:
            def _boom(_cfg):
                raise mailbox.MailboxError(connect_error)
            monkeypatch.setattr(mailbox, "_connect", _boom)
        else:
            monkeypatch.setattr(mailbox, "_connect", lambda _cfg: fake)
        report = watcher.poll_report(manual=manual)
        report["_server"] = fake
        return report
    return _run


def _cleanup(external_prefix):
    from app.database import SessionLocal
    session = SessionLocal()
    try:
        session.query(IngestionFile).filter(
            IngestionFile.external_id.like(f"{external_prefix}%")).delete(
                synchronize_session=False)
        session.commit()
    finally:
        session.close()


class TestImporting:
    def test_an_attachment_is_imported(self, poll):
        raw = build_message(attachments=[("msa.pdf", b"%PDF-1.4 contract")])
        report = poll({b"1": raw})
        assert report["ok"] is True
        assert report["imported"] == 1
        assert report["messages"] == 1

    def test_several_attachments_on_one_message_all_arrive(self, poll):
        raw = build_message(attachments=[("msa.pdf", b"%PDF-1 a"),
                                         ("sow.pdf", b"%PDF-1 b"),
                                         ("annexure.pdf", b"%PDF-1 c")])
        assert poll({b"1": raw})["imported"] == 3

    def test_the_sender_and_subject_are_recorded(self, poll):
        """"Where did this contract come from" is the first question asked about
        one nobody recognises, and a staging path cannot answer it."""
        from app.database import SessionLocal
        raw = build_message(sender="Rakesh <rakesh@acme.example>",
                            subject="Countersigned agreement",
                            attachments=[("signed.pdf", b"%PDF-1.4 x")])
        poll({b"1": raw})
        session = SessionLocal()
        try:
            row = (session.query(IngestionFile)
                   .filter(IngestionFile.source == "MAIL")
                   .order_by(IngestionFile.id.desc()).first())
            assert "rakesh@acme.example" in row.subfolder
            assert "Countersigned agreement" in row.subfolder
        finally:
            session.close()

    def test_the_message_is_marked_read_afterwards(self, poll):
        """Otherwise every poll re-reads the whole unread mailbox."""
        report = poll({b"7": build_message(attachments=[("a.pdf", b"%PDF-1 a")])})
        assert report["_server"].seen == [b"7"]

    def test_the_connection_is_closed_even_on_success(self, poll):
        report = poll({b"1": build_message(attachments=[("a.pdf", b"%PDF-1 a")])})
        assert report["_server"].logged_out is True

    def test_an_encoded_subject_is_readable(self, poll):
        """Subjects arrive RFC 2047-encoded; storing that verbatim leaves an
        ingestion log nobody can read."""
        from app.database import SessionLocal
        subject = str(Header("Contrat signé — Acmé", "utf-8"))
        poll({b"1": build_message(subject=subject,
                                  attachments=[("a.pdf", b"%PDF-1 a")])})
        session = SessionLocal()
        try:
            row = (session.query(IngestionFile).filter(IngestionFile.source == "MAIL")
                   .order_by(IngestionFile.id.desc()).first())
            assert "Contrat signé" in row.subfolder
            assert "=?utf-8?" not in row.subfolder
        finally:
            session.close()


class TestImportingOnlyOnce:
    def test_the_same_message_is_not_imported_twice(self, poll):
        """Polls overlap and messages get re-read; a contract must not enter the
        register twice because of it."""
        raw = build_message(message_id="<stable@iks.example>",
                            attachments=[("msa.pdf", b"%PDF-1.4 once")])
        first = poll({b"1": raw})
        second = poll({b"1": raw})
        assert first["imported"] == 1
        assert second["imported"] == 0
        _cleanup("mail:<stable@iks.example>")

    def test_a_message_without_an_id_is_still_imported_once(self, poll):
        """Scanners and fax gateways omit Message-ID. Without a fallback key
        those would re-import on every poll, forever."""
        raw = build_message(message_id=False, attachments=[("scan.pdf", b"%PDF-1 scan")])
        assert poll({b"1": raw})["imported"] == 1
        assert poll({b"1": raw})["imported"] == 0

    def test_two_different_messages_are_both_imported(self, poll):
        """The dedupe key must distinguish, not merely deduplicate."""
        a = build_message(subject="First", attachments=[("a.pdf", b"%PDF-1 a")])
        b = build_message(subject="Second", attachments=[("b.pdf", b"%PDF-1 b")])
        assert poll({b"1": a, b"2": b})["imported"] == 2


class TestRefusing:
    def test_a_sender_not_on_the_list_is_skipped(self, poll):
        """An email address is an open door: anyone who knows it can put a file
        in front of the extraction pipeline."""
        raw = build_message(sender="stranger@elsewhere.example",
                            attachments=[("invoice.pdf", b"%PDF-1 x")])
        report = poll({b"1": raw}, allowed="@iks.example")
        assert report["imported"] == 0
        assert report["skipped_sender"] == 1
        assert "allowed sender" in report["message"]

    def test_a_domain_entry_admits_the_whole_domain(self, poll):
        """The rule most sites want. Listing every colleague by hand guarantees
        the allowlist is abandoned within a month."""
        raw = build_message(sender="Anita <anita@iks.example>",
                            attachments=[("msa.pdf", b"%PDF-1 a")])
        assert poll({b"1": raw}, allowed="@iks.example")["imported"] == 1

    def test_an_exact_address_is_admitted(self, poll):
        raw = build_message(sender="Partner <deals@acme.example>",
                            attachments=[("msa.pdf", b"%PDF-1 a")])
        assert poll({b"1": raw}, allowed="deals@acme.example")["imported"] == 1

    def test_a_blank_list_admits_anyone(self, poll):
        raw = build_message(sender="anyone@anywhere.example",
                            attachments=[("msa.pdf", b"%PDF-1 a")])
        assert poll({b"1": raw}, allowed="")["imported"] == 1

    def test_an_unsupported_attachment_is_skipped_and_said_so(self, poll):
        """"I attached the contract and nothing happened" is the complaint this
        has to be able to answer."""
        raw = build_message(attachments=[("holiday.jpg", b"\xff\xd8 not a contract")])
        report = poll({b"1": raw}, extensions=(".pdf",))
        assert report["imported"] == 0
        assert any("not a supported file type" in s for s in report["skipped"])

    def test_an_oversized_attachment_is_skipped_and_said_so(self, poll):
        raw = build_message(attachments=[("huge.pdf", b"x" * (3 * 1024 * 1024))])
        report = poll({b"1": raw}, max_mb=1)
        assert report["imported"] == 0
        assert any("larger than the 1 MB limit" in s for s in report["skipped"])

    def test_the_message_body_is_not_treated_as_an_attachment(self, poll):
        report = poll({b"1": build_message(body="Here is the contract.")})
        assert report["imported"] == 0
        assert report["candidates"] == 0


class TestHostileInput:
    """The filename comes from whoever sent the email."""

    @pytest.mark.parametrize("name,forbidden", [
        ("../../../etc/cron.d/evil.pdf", ".."),
        ("/etc/passwd.pdf", "/"),
        ("..\\..\\windows\\system32\\a.pdf", "\\"),
    ])
    def test_a_path_in_the_filename_cannot_escape_the_staging_directory(
            self, name, forbidden):
        safe = mailbox.safe_filename(name, "fallback.pdf")
        assert forbidden not in safe
        assert safe.endswith(".pdf")

    def test_a_filename_that_is_entirely_unusable_falls_back(self):
        assert mailbox.safe_filename("../..", "fallback.pdf") == "fallback.pdf"
        assert mailbox.safe_filename("", "fallback.pdf") == "fallback.pdf"

    def test_the_written_file_stays_inside_the_staging_directory(self, poll, tmp_path):
        raw = build_message(attachments=[("../../escape.pdf", b"%PDF-1 x")])
        poll({b"1": raw})
        written = list((tmp_path / "mail").glob("*"))
        assert written, "nothing was written"
        for path in written:
            assert path.parent == (tmp_path / "mail")

    def test_one_unfetchable_message_does_not_stop_the_others(self, poll):
        """A mailbox is not curated, and servers do refuse messages they have
        just listed. One failure must not cost the rest of the poll.

        The broken message comes first, so a poller that aborts on it imports
        nothing — which is exactly what removing the per-message guard does.
        """
        good = build_message(attachments=[("ok.pdf", b"%PDF-1 ok")])
        bad = build_message(attachments=[("nope.pdf", b"%PDF-1 no")])
        server = FakeImap({b"1": bad, b"2": good}, broken={b"1"})
        report = poll({b"1": bad, b"2": good}, server=server)
        assert report["imported"] == 1, "the good message was lost with the bad one"
        assert report["ok"] is False, "the failure must still be reported"
        assert any("could not be processed" in e for e in report["errors"])

    def test_a_message_that_is_not_valid_rfc822_is_survivable(self, poll):
        """Parsed as a message with no attachments rather than raising — which
        is right, but worth pinning so it stays deliberate."""
        good = build_message(attachments=[("ok.pdf", b"%PDF-1 ok")])
        report = poll({b"1": b"this is not a valid message at all", b"2": good})
        assert report["imported"] == 1


class TestExplainingItself:
    def test_a_refused_sign_in_says_what_to_check(self, poll):
        report = poll({}, connect_error="The mail server rejected the sign-in for x: no")
        assert report["ok"] is False
        assert "rejected the sign-in" in report["message"]

    def test_a_missing_folder_names_the_likely_cause(self, poll):
        report = poll({}, server=FakeImap({}, select_ok=False))
        assert report["ok"] is False
        assert "case-sensitive" in report["message"]

    def test_an_empty_mailbox_is_not_a_problem(self, poll):
        report = poll({})
        assert report["ok"] is True
        assert "no unread messages" in report["message"]

    def test_mail_with_nothing_to_ingest_says_so_rather_than_up_to_date(self, poll):
        """Distinct from "nothing new": same observable, different fix."""
        report = poll({b"1": build_message(attachments=[("notes.txt", b"hi")])},
                      extensions=(".pdf",))
        assert "none with an attachment this system ingests" in report["message"]

    def test_disabled_says_how_to_turn_it_on(self, poll):
        assert "set it to Enabled" in poll({}, enabled=False)["message"]

    def test_a_manual_poll_runs_even_when_monitoring_is_off(self, poll):
        """The button is how a setup is tested before it is switched on."""
        raw = build_message(attachments=[("a.pdf", b"%PDF-1 a")])
        report = poll({b"1": raw}, enabled=False, manual=True)
        assert report["imported"] == 1
        assert "Background monitoring is off" in report["message"]

    def test_no_host_configured_says_so(self, poll, monkeypatch, tmp_path):
        watcher = MailboxWatcher(extraction_queue=None)
        monkeypatch.setattr(watcher, "_config", lambda: {
            "enabled": True, "host": "", "port": 993, "ssl": True, "starttls": False,
            "username": "", "password": "", "folder": "INBOX", "poll_seconds": 300,
            "staging_dir": str(tmp_path), "allowed_senders": [], "max_bytes": 1000,
            "extensions": [".pdf"]})
        assert "No mail server" in watcher.poll_report()["message"]

    def test_the_last_poll_is_recorded(self, poll):
        """A poller failing every cycle must not look identical to a healthy one."""
        mailbox._last_poll = None
        poll({}, connect_error="nope")
        assert mailbox.last_poll()["ok"] is False

    def test_the_status_endpoint_reports_it(self, client, admin_headers, poll):
        mailbox._last_poll = None
        poll({}, connect_error="the server refused the connection")
        status = client.get("/api/settings/system-status", headers=admin_headers).json()
        assert status["mailbox"]["last_poll"]["ok"] is False


class TestHelpers:
    @pytest.mark.parametrize("raw,expected", [
        ("300", 300), ("", 300), ("abc", 300), ("10", 30), (None, 300),
    ])
    def test_the_poll_interval_never_raises(self, raw, expected):
        assert mailbox.poll_seconds(raw) == expected

    @pytest.mark.parametrize("raw,count", [
        ("", 0), ("a@b.com", 1), ("a@b.com, @c.com", 2), ("a@b.com\n@c.com\n", 2),
    ])
    def test_the_allowlist_accepts_commas_and_newlines(self, raw, count):
        assert len(mailbox.parse_senders(raw)) == count

    def test_a_sender_with_no_address_is_refused_when_a_list_exists(self):
        assert mailbox.sender_allowed("", ["@iks.example"]) is False
        assert mailbox.sender_allowed("not an address", ["@iks.example"]) is False

    def test_a_subdomain_does_not_match_the_parent_domain(self):
        """@iks.example must not admit evil.iks.example.attacker.com."""
        assert mailbox.sender_allowed("x@iks.example.attacker.com",
                                      ["@iks.example"]) is False

    def test_the_attachment_id_is_stable_for_a_message_and_part(self):
        assert mailbox.attachment_id("<a@b>", 2) == "mail:<a@b>#2"
