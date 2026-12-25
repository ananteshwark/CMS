"""Tamper-evidence for the audit log and the stored documents (R12).

Two questions get asked when a contract is disputed, and neither had a better
answer than "it was on our server": is this the document that was signed, and
has the history been edited? `audit.py` described itself as an immutable audit
trail while nothing enforced that — one UPDATE would have left no trace.

The tests below do the tampering. That is the only way to show the chain is
worth having: a hash that is never checked against an altered row proves
nothing, and a verifier that passes whatever it is given is worse than none,
because somebody will rely on it.
"""
import uuid
from datetime import datetime, timedelta, timezone

import pytest

from app.audit import log_action
from app.models import AuditLog, Contract, ContractStatus
from app.services import integrity


@pytest.fixture
def session(client):
    from app.database import SessionLocal
    s = SessionLocal()
    try:
        yield s
    finally:
        s.rollback()
        s.close()


@pytest.fixture
def entries(session):
    """Five audit entries of our own, and their ids."""
    tag = uuid.uuid4().hex[:8]
    base = 900000 + (hash(tag) % 1000)
    for i in range(5):
        log_action(session, f"integ-{tag}", base + i, "UPDATE", field="f", new_value=str(i))
    session.commit()
    ids = [r.id for r in session.query(AuditLog)
           .filter(AuditLog.entity_type == f"integ-{tag}")
           .order_by(AuditLog.id).all()]
    yield {"tag": tag, "ids": ids}
    session.rollback()
    session.query(AuditLog).filter(AuditLog.entity_type == f"integ-{tag}").delete(
        synchronize_session=False)
    session.commit()


class TestTheChainIsBuilt:
    def test_every_entry_is_sealed_as_it_is_written(self, session, entries):
        rows = session.query(AuditLog).filter(AuditLog.id.in_(entries["ids"])).all()
        assert rows and all(r.entry_hash and r.prev_hash for r in rows)

    def test_each_entry_links_to_the_one_before(self, session, entries):
        rows = session.query(AuditLog).filter(
            AuditLog.id.in_(entries["ids"])).order_by(AuditLog.id).all()
        for earlier, later in zip(rows, rows[1:]):
            assert later.prev_hash == earlier.entry_hash

    def test_no_caller_has_to_remember(self, session):
        """Sealing hangs off the session, not the call site. A log_action that
        could forget would leave a gap in the one structure whose value is
        having none."""
        tag = f"hook-{uuid.uuid4().hex[:6]}"
        log_action(session, tag, 1, "CREATE")
        session.commit()
        row = session.query(AuditLog).filter(AuditLog.entity_type == tag).one()
        assert row.entry_hash
        session.query(AuditLog).filter(AuditLog.entity_type == tag).delete()
        session.commit()

    def test_a_clean_chain_verifies(self, session, entries):
        report = integrity.verify_chain(session)
        assert report["ok"], report["problems"]
        assert report["unsealed"] == 0


class TestTamperingIsVisible:
    def test_an_edited_value_is_caught(self, session, entries):
        """The single statement that used to leave no trace."""
        target = entries["ids"][2]
        session.query(AuditLog).filter(AuditLog.id == target).update(
            {"new_value": "something else"}, synchronize_session=False)
        session.commit()
        session.expire_all()
        report = integrity.verify_chain(session)
        assert not report["ok"]
        assert target in [p["id"] for p in report["problems"]]

    def test_an_edited_actor_is_caught(self, session, entries):
        """Who did it matters as much as what was done — reassigning an action
        to somebody else must not be quietly possible."""
        target = entries["ids"][1]
        session.query(AuditLog).filter(AuditLog.id == target).update(
            {"user_id": 1}, synchronize_session=False)
        session.commit()
        session.expire_all()
        assert not integrity.verify_chain(session)["ok"]

    def test_a_backdated_entry_is_caught(self, session, entries):
        target = entries["ids"][3]
        session.query(AuditLog).filter(AuditLog.id == target).update(
            {"created_at": datetime.now(timezone.utc) - timedelta(days=365)},
            synchronize_session=False)
        session.commit()
        session.expire_all()
        assert not integrity.verify_chain(session)["ok"]

    def test_a_deleted_entry_is_caught_by_the_link(self, session, entries):
        """Every surviving row still hashes correctly — the chain is what
        notices one is gone."""
        session.query(AuditLog).filter(AuditLog.id == entries["ids"][2]).delete(
            synchronize_session=False)
        session.commit()
        session.expire_all()
        report = integrity.verify_chain(session)
        assert not report["ok"]
        assert any("changed or removed" in p["reason"] for p in report["problems"])

    def test_an_inserted_entry_is_caught(self, session, entries):
        """A row written straight into the table, bypassing log_action."""
        session.add(AuditLog(entity_type=f"integ-{entries['tag']}", entity_id=1,
                             action="FORGED", entry_hash="0" * 64, prev_hash="0" * 64))
        session.commit()
        session.expire_all()
        assert not integrity.verify_chain(session)["ok"]

    def test_rehashing_the_edited_row_alone_does_not_hide_it(self, session, entries):
        """The obvious next move for somebody covering their tracks: fix the
        row's own hash. The chain is what makes that insufficient — every entry
        after it still points at the old value."""
        target = entries["ids"][1]
        row = session.get(AuditLog, target)
        row.new_value = "rewritten"
        row.entry_hash = integrity.compute_hash(row, row.prev_hash)
        session.commit()
        session.expire_all()
        report = integrity.verify_chain(session)
        assert not report["ok"]
        assert any("changed or removed" in p["reason"] for p in report["problems"])


    def test_repairing_the_link_after_a_deletion_does_not_hide_it(self, session, entries):
        """The complete cover-up, and the reason each hash covers the previous
        hash rather than merely sitting next to it.

        Delete an entry, then point the following one's `prev_hash` at the
        survivor before it — the links now read as continuous. It is caught
        because that entry's own hash was computed over the *old* prev_hash, so
        repairing the pointer invalidates the entry that carries it. Storing the
        link without covering it would leave this forgery undetectable.
        """
        removed, following = entries["ids"][2], entries["ids"][3]
        before_hash = session.get(AuditLog, entries["ids"][1]).entry_hash
        session.query(AuditLog).filter(AuditLog.id == removed).delete(
            synchronize_session=False)
        session.query(AuditLog).filter(AuditLog.id == following).update(
            {"prev_hash": before_hash}, synchronize_session=False)
        session.commit()
        session.expire_all()
        report = integrity.verify_chain(session)
        assert not report["ok"], "a repaired link hid a deleted entry"
        assert following in [p["id"] for p in report["problems"]]


class TestReportingIsHonest:
    def test_entries_predating_the_chain_are_unsealed_not_broken(self, session):
        """An install upgrading into this has a log full of unhashed rows.
        Calling that tampering would make the first verification useless."""
        tag = f"old-{uuid.uuid4().hex[:6]}"
        session.add(AuditLog(entity_type=tag, entity_id=1, action="LEGACY"))
        session.flush()
        # Strip the seal the hook just applied, reproducing a pre-upgrade row.
        session.query(AuditLog).filter(AuditLog.entity_type == tag).update(
            {"entry_hash": None, "prev_hash": None}, synchronize_session=False)
        session.commit()
        session.expire_all()
        try:
            report = integrity.verify_chain(session)
            assert report["unsealed"] >= 1
            assert report["ok"], "an unhashed legacy row must not read as tampering"
        finally:
            session.query(AuditLog).filter(AuditLog.entity_type == tag).delete()
            session.commit()

    def test_field_boundaries_cannot_be_shifted(self, session):
        """Without a separator, moving text between adjacent fields leaves the
        hash unchanged: "ab|c" and "a|bc" would agree."""
        a = AuditLog(entity_type="x", entity_id=1, action="U", old_value="ab", new_value="c")
        b = AuditLog(entity_type="x", entity_id=1, action="U", old_value="a", new_value="bc")
        a.created_at = b.created_at = datetime.now(timezone.utc)
        assert integrity.entry_payload(a) != integrity.entry_payload(b)


class TestTheApi:
    def test_an_admin_can_verify_the_chain(self, client, admin_headers, entries):
        res = client.get("/api/audit/verify", headers=admin_headers)
        assert res.status_code == 200, res.text
        assert res.json()["ok"] is True

    def test_it_is_admin_only(self, client):
        assert client.get("/api/audit/verify").status_code == 401

    def test_the_api_reports_a_broken_chain(self, client, admin_headers, session, entries):
        session.query(AuditLog).filter(AuditLog.id == entries["ids"][0]).update(
            {"action": "REWRITTEN"}, synchronize_session=False)
        session.commit()
        body = client.get("/api/audit/verify", headers=admin_headers).json()
        assert body["ok"] is False and body["problem_count"] >= 1


class TestDocumentIntegrity:
    @pytest.fixture
    def filed(self, client, session, tmp_path):
        """A contract with a document on disk and its hash recorded."""
        path = tmp_path / f"{uuid.uuid4().hex}.pdf"
        path.write_bytes(b"%PDF-1.4\nthe agreed text\n%%EOF\n")
        c = Contract(signing_entity="IKS", vendor_name_raw="Acme",
                     contract_link=str(path), status=ContractStatus.VALIDATED)
        session.add(c)
        session.commit()
        integrity.record_document_hash(session, c)
        session.commit()
        sr_no = c.sr_no
        yield {"sr_no": sr_no, "path": path, "sha256": c.document_sha256}
        session.rollback()
        session.query(Contract).filter(Contract.sr_no == sr_no).delete()
        session.commit()

    def test_an_untouched_document_verifies(self, client, admin_headers, filed):
        res = client.get(f"/api/contracts/{filed['sr_no']}/integrity", headers=admin_headers)
        assert res.status_code == 200
        assert res.json()["status"] == "ok"

    def test_a_changed_document_is_reported(self, client, admin_headers, filed):
        """The file is on a filesystem administrators, backups and restores can
        all write to. This is the question a dispute turns on."""
        filed["path"].write_bytes(b"%PDF-1.4\nthe altered text\n%%EOF\n")
        body = client.get(f"/api/contracts/{filed['sr_no']}/integrity",
                          headers=admin_headers).json()
        assert body["status"] == "modified"
        assert body["expected"] == filed["sha256"]
        assert body["actual"] != body["expected"]

    def test_a_missing_document_is_reported(self, client, admin_headers, filed):
        filed["path"].unlink()
        body = client.get(f"/api/contracts/{filed['sr_no']}/integrity",
                          headers=admin_headers).json()
        assert body["status"] == "missing"

    def test_serving_a_changed_document_says_so_but_still_serves_it(
            self, client, admin_headers, filed):
        """Refusing would hide the evidence along with the problem: whoever is
        investigating an alteration needs the file more than anyone."""
        filed["path"].write_bytes(b"%PDF-1.4\naltered\n%%EOF\n")
        res = client.get(f"/api/contracts/{filed['sr_no']}/file", headers=admin_headers)
        assert res.status_code == 200
        assert res.headers.get("X-Document-Integrity") == "modified"

    def test_serving_an_intact_document_reports_ok(self, client, admin_headers, filed):
        res = client.get(f"/api/contracts/{filed['sr_no']}/file", headers=admin_headers)
        assert res.headers.get("X-Document-Integrity") == "ok"

    def test_a_document_filed_before_hashing_gets_a_baseline(self, client, session, filed):
        """Not reported as `ok`: nothing was verified, a baseline was taken.
        Saying otherwise would claim evidence that does not exist."""
        contract = session.get(Contract, filed["sr_no"])
        contract.document_sha256 = None
        session.commit()
        verdict = integrity.check_document(session, contract)
        assert verdict["status"] == "first_seen"
        assert contract.document_sha256 == filed["sha256"]

    def test_the_sweep_finds_the_changed_one(self, client, admin_headers, filed):
        filed["path"].write_bytes(b"%PDF-1.4\ntampered\n%%EOF\n")
        body = client.get("/api/audit/documents/verify", headers=admin_headers).json()
        assert body["ok"] is False
        assert filed["sr_no"] in [p["sr_no"] for p in body["problems"]]

    def test_the_hash_is_taken_from_ingestion_where_there_is_one(
            self, client, session, tmp_path):
        """Computed when the file arrived, which is earlier — and therefore
        better evidence — than one computed at validation."""
        from app.models import IngestionFile, IngestionStatus
        path = tmp_path / f"{uuid.uuid4().hex}.pdf"
        path.write_bytes(b"%PDF-1.4\ningested\n%%EOF\n")
        real = integrity.file_sha256(path)
        record = IngestionFile(path=str(path), filename=path.name, sha256=real,
                               size_bytes=path.stat().st_size, status=IngestionStatus.VALIDATED)
        session.add(record)
        session.flush()
        c = Contract(signing_entity="IKS", contract_link=str(path),
                     ingestion_file_id=record.id, status=ContractStatus.VALIDATED)
        session.add(c)
        session.commit()
        try:
            assert integrity.record_document_hash(session, c) == real
        finally:
            session.rollback()
            session.query(Contract).filter(Contract.sr_no == c.sr_no).delete()
            session.query(IngestionFile).filter(IngestionFile.id == record.id).delete()
            session.commit()

    def test_hashing_reads_in_chunks_not_all_at_once(self, tmp_path):
        """A scanned contract can be tens of megabytes; there is no reason to
        hold one in memory to hash it."""
        import hashlib
        path = tmp_path / "big.bin"
        payload = b"x" * (3 * 1024 * 1024 + 17)
        path.write_bytes(payload)
        assert integrity.file_sha256(path) == hashlib.sha256(payload).hexdigest()

    def test_an_unreadable_file_is_none_not_an_exception(self, tmp_path):
        assert integrity.file_sha256(tmp_path / "does-not-exist") is None
