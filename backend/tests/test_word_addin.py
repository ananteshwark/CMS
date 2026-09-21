"""Pairing a Word task pane, and what it may do once paired.

The pane holds a credential that acts as one person, so most of what matters
here is what it *cannot* do: outlive a revocation, be claimed twice, be claimed
after it expires, or reach anything without being paired at all.

What happens inside Word is not tested here and cannot be — there is no Word in
this environment. See `docs/WORD_ADDIN.md`, which says so in the same words.
"""
from datetime import timedelta

import pytest

from app.database import SessionLocal
from app.models import AddinPairing, AddinToken, User, UserRole
from app.services import word_addin

from .conftest import _token


@pytest.fixture
def db(client):
    s = SessionLocal()
    try:
        yield s
    finally:
        s.rollback()
        s.close()


@pytest.fixture
def author(db):
    """Somebody to pair as, and their bearer token for the browser side."""
    from app.auth import hash_password

    email = "addin-author@example.com"
    user = db.query(User).filter(User.email == email).first()
    if user is None:
        user = User(email=email, name="Addin Author",
                    hashed_password=hash_password("authorpass123"), role=UserRole.VALIDATOR)
        db.add(user)
        db.commit()
    yield user
    db.query(AddinToken).filter(AddinToken.user_id == user.id).delete(synchronize_session=False)
    db.query(AddinPairing).filter(AddinPairing.user_id == user.id).delete(synchronize_session=False)
    db.commit()


@pytest.fixture
def headers(client, author):
    return {"Authorization": f"Bearer {_token(client, author.email, 'authorpass123')}"}


class TestPairing:
    def test_a_code_is_traded_for_a_credential(self, client, db, author, headers):
        started = client.post("/api/addin/pair/start", headers=headers)
        assert started.status_code == 200, started.text
        code = started.json()["code"]

        claimed = client.post("/api/addin/pair/claim",
                              json={"code": code, "label": "Word on LAPTOP-7"})
        assert claimed.status_code == 200, claimed.text
        token = claimed.json()["token"]

        me = client.get("/api/addin/me", headers={"X-CMS-Addin-Token": token})
        assert me.status_code == 200
        assert me.json()["email"] == author.email

    def test_the_code_is_not_stored_in_the_clear(self, client, db, author, headers):
        code = client.post("/api/addin/pair/start", headers=headers).json()["code"]
        rows = db.query(AddinPairing).filter(AddinPairing.user_id == author.id).all()
        assert rows
        assert all(r.code_hash != code for r in rows)

    def test_a_code_is_spent_once(self, client, author, headers):
        code = client.post("/api/addin/pair/start", headers=headers).json()["code"]
        assert client.post("/api/addin/pair/claim", json={"code": code}).status_code == 200
        again = client.post("/api/addin/pair/claim", json={"code": code})
        assert again.status_code == 400

    def test_an_expired_code_is_refused(self, client, db, author, headers):
        code = client.post("/api/addin/pair/start", headers=headers).json()["code"]
        row = db.query(AddinPairing).filter(AddinPairing.user_id == author.id).first()
        row.expires_at = word_addin._now() - timedelta(minutes=1)
        db.commit()
        assert client.post("/api/addin/pair/claim", json={"code": code}).status_code == 400

    def test_asking_again_retires_the_previous_code(self, client, author, headers):
        first = client.post("/api/addin/pair/start", headers=headers).json()["code"]
        client.post("/api/addin/pair/start", headers=headers)
        # Two live codes means somebody reading one off a screen cannot tell
        # which is the one that works.
        assert client.post("/api/addin/pair/claim", json={"code": first}).status_code == 400

    def test_a_wrong_code_says_nothing_useful(self, client):
        r = client.post("/api/addin/pair/claim", json={"code": "ZZZZZZ"})
        assert r.status_code == 400
        # The same answer as expired and as already-claimed: a different one
        # would tell somebody guessing which guesses were close.
        assert r.json()["detail"] == "That code is not valid any more"

    def test_starting_a_pairing_needs_a_session(self, client):
        assert client.post("/api/addin/pair/start").status_code in (401, 403)


class TestTheCredential:
    def test_nothing_works_without_it(self, client):
        for path in ("/api/addin/me", "/api/addin/drafts", "/api/addin/clauses"):
            assert client.get(path).status_code == 401, path

    def test_a_made_up_token_is_refused(self, client):
        r = client.get("/api/addin/me", headers={"X-CMS-Addin-Token": "cmswa_" + "0" * 48})
        assert r.status_code == 401

    def test_revoking_it_stops_the_pane_immediately(self, client, author, headers):
        code = client.post("/api/addin/pair/start", headers=headers).json()["code"]
        token = client.post("/api/addin/pair/claim", json={"code": code}).json()["token"]
        pane = {"X-CMS-Addin-Token": token}
        assert client.get("/api/addin/me", headers=pane).status_code == 200

        listed = client.get("/api/addin/devices", headers=headers).json()
        assert len(listed) == 1
        gone = client.delete(f"/api/addin/devices/{listed[0]['id']}", headers=headers)
        assert gone.status_code == 200
        # "My laptop was taken" has to have an answer narrower than a password
        # change, and it has to take effect on the next request.
        assert client.get("/api/addin/me", headers=pane).status_code == 401

    def test_one_person_cannot_revoke_another_persons_device(self, client, db, author, headers,
                                                             admin_headers):
        code = client.post("/api/addin/pair/start", headers=headers).json()["code"]
        token = client.post("/api/addin/pair/claim", json={"code": code}).json()["token"]
        mine = client.get("/api/addin/devices", headers=headers).json()[0]

        # The admin is a different person; this is not an admin power.
        assert client.delete(f"/api/addin/devices/{mine['id']}",
                             headers=admin_headers).status_code == 404
        assert client.get("/api/addin/me", headers={"X-CMS-Addin-Token": token}).status_code == 200

    def test_deactivating_the_person_stops_their_pane(self, client, db, author, headers):
        code = client.post("/api/addin/pair/start", headers=headers).json()["code"]
        token = client.post("/api/addin/pair/claim", json={"code": code}).json()["token"]
        pane = {"X-CMS-Addin-Token": token}
        assert client.get("/api/addin/me", headers=pane).status_code == 200

        author.is_active = False
        db.commit()
        try:
            # Deprovisioning has to reach every credential the person holds,
            # not only the browser session.
            assert client.get("/api/addin/me", headers=pane).status_code == 401
        finally:
            author.is_active = True
            db.commit()

    def test_the_stored_token_is_a_hash(self, client, db, author, headers):
        code = client.post("/api/addin/pair/start", headers=headers).json()["code"]
        token = client.post("/api/addin/pair/claim", json={"code": code}).json()["token"]
        rows = db.query(AddinToken).filter(AddinToken.user_id == author.id).all()
        assert rows
        assert all(r.token_hash != token for r in rows)
        assert all(token.startswith(r.prefix) for r in rows)


class TestWhatThePaneReads:
    @pytest.fixture
    def pane(self, client, author, headers):
        code = client.post("/api/addin/pair/start", headers=headers).json()["code"]
        token = client.post("/api/addin/pair/claim", json={"code": code}).json()["token"]
        return {"X-CMS-Addin-Token": token}

    def test_it_says_who_it_is_acting_as(self, client, pane, author):
        body = client.get("/api/addin/me", headers=pane).json()
        # Shown in the pane so nobody edits a contract believing they are
        # somebody else.
        assert body["email"] == author.email
        assert body["role"]

    def test_drafts_and_clauses_answer(self, client, pane):
        assert client.get("/api/addin/drafts", headers=pane).status_code == 200
        assert client.get("/api/addin/clauses", headers=pane).status_code == 200
        assert client.get("/api/addin/clauses?q=indemn", headers=pane).status_code == 200

    def test_a_missing_draft_is_a_404(self, client, pane):
        assert client.get("/api/addin/drafts/99999999/text", headers=pane).status_code == 404

    def test_approved_clauses_come_first(self, client, db, pane):
        from app.models import ClauseLibraryEntry, ClauseVersion

        entry = ClauseLibraryEntry(clause_type="AddinTest")
        db.add(entry)
        db.flush()
        db.add(ClauseVersion(entry_id=entry.id, text="unapproved wording",
                             legal_approved=False, usage_count=99))
        db.add(ClauseVersion(entry_id=entry.id, text="approved wording",
                             legal_approved=True, usage_count=1))
        db.commit()
        try:
            rows = client.get("/api/addin/clauses?q=AddinTest", headers=pane).json()
            assert len(rows) >= 2
            # The playbook only works if the approved wording is the easy one
            # to reach — even when a worse one is used more often.
            assert rows[0]["approved"] is True
        finally:
            db.query(ClauseVersion).filter(ClauseVersion.entry_id == entry.id).delete(
                synchronize_session=False)
            db.query(ClauseLibraryEntry).filter(ClauseLibraryEntry.id == entry.id).delete(
                synchronize_session=False)
            db.commit()


class TestManifest:
    def test_it_carries_this_installs_own_address(self, client):
        from app.config import settings

        r = client.get("/api/addin/manifest.xml")
        assert r.status_code == 200
        xml = r.text
        base = settings.APP_BASE_URL.rstrip("/")
        # A manifest with somebody else's hostname in it is the commonest
        # reason a sideloaded add-in shows a blank pane with nothing logged.
        assert f"{base}/api/addin/taskpane.html" in xml
        assert f"<AppDomain>{base}</AppDomain>" in xml

    def test_it_is_well_formed_and_shaped_like_a_task_pane(self, client):
        import xml.etree.ElementTree as ET

        root = ET.fromstring(client.get("/api/addin/manifest.xml").text)
        ns = {"o": "http://schemas.microsoft.com/office/appforoffice/1.1"}
        assert root.tag.endswith("OfficeApp")
        assert root.get("{http://www.w3.org/2001/XMLSchema-instance}type") == "TaskPaneApp"
        assert root.find("o:Id", ns).text == word_addin.ADDIN_ID
        assert root.find("o:Permissions", ns).text == "ReadWriteDocument"
        assert root.find("o:Hosts/o:Host", ns).get("Name") == "Document"

    def test_the_identity_does_not_drift(self, client):
        # Changing this makes every already-installed copy a different add-in,
        # which means every machine has to be visited again.
        assert word_addin.ADDIN_ID == "8b6f6d24-0a1a-4f0b-9f4e-2f4c1a7e51cc"


class TestStaticFiles:
    def test_the_pane_is_served_without_a_session(self, client):
        # Word's webview fetches this before anybody has paired.
        r = client.get("/api/addin/taskpane.html")
        assert r.status_code == 200
        assert "text/html" in r.headers["content-type"]

    def test_the_script_is_served(self, client):
        r = client.get("/api/addin/taskpane.js")
        assert r.status_code == 200
        assert "javascript" in r.headers["content-type"]

    def test_a_missing_asset_explains_itself(self, client):
        # office.js is vendored at build time and may not be present. The
        # symptom otherwise is a blank pane and nothing in any log.
        r = client.get("/api/addin/office.js")
        if r.status_code == 404:
            assert "WORD_ADDIN" in r.json()["detail"]

    @pytest.mark.parametrize("name", [
        "../config.py", "../../app/config.py", "....//config.py",
        "secrets.env", "taskpane.html.bak", "taskpane.js/../config.py",
    ])
    def test_it_serves_nothing_but_the_list(self, name):
        """Called directly, not over HTTP.

        Going through the test client proves nothing here: Starlette
        normalises `/api/addin/../config.py` away before the handler is
        reached, so removing the allowlist entirely left the HTTP version of
        this test green. Calling the function is what exercises *this* code —
        and an anonymous endpoint that takes a filename is the classic way to
        read /etc/passwd.
        """
        from fastapi import HTTPException

        from app.api.addin_api import static_file

        with pytest.raises(HTTPException) as caught:
            static_file(name)
        assert caught.value.status_code == 404, f"{name} was served"

    def test_it_does_serve_what_is_on_the_list(self):
        # The counterpart: a check that refuses everything is not a check.
        from app.api.addin_api import static_file

        assert static_file("taskpane.html").status_code == 200


class TestThePaneSource:
    """Four properties of the pane that can be checked without Word.

    A source-level assertion is a weak test in general and the right one here:
    each of these is a rule about what the file must never contain, which is
    what a lint rule is. What the pane *does* when Word runs it is not covered
    by anything, and cannot be from this environment.
    """

    @staticmethod
    def _code(text: str) -> str:
        """The file with its comments removed.

        Without this the checks below fail on the comments that explain them —
        the pane says "textContent, never innerHTML" and the page says it does
        not use Microsoft's CDN, and both sentences contain the string being
        forbidden.
        """
        import re
        text = re.sub(r"/\*[\s\S]*?\*/", "", text)
        text = re.sub(r"^\s*//.*$", "", text, flags=re.M)
        return re.sub(r"<!--[\s\S]*?-->", "", text)

    @pytest.fixture
    def source(self):
        from app.api.addin_api import STATIC
        return self._code((STATIC / "taskpane.js").read_text())

    def test_it_never_writes_innerhtml(self, source):
        # Clause text is whatever was learned from a real contract, and this
        # pane has the document open. Every insertion goes through
        # textContent, and the day one does not is the day this fails.
        assert "innerHTML" not in source
        assert "outerHTML" not in source
        assert "insertAdjacentHTML" not in source
        assert "document.write" not in source

    def test_office_js_comes_from_this_server(self):
        from app.api.addin_api import STATIC
        html = self._code((STATIC / "taskpane.html").read_text())
        # An air-gapped install cannot reach Microsoft's CDN, and the symptom
        # of trying is a pane that loads and then does nothing at all, because
        # Office.onReady never fires and no error is raised.
        assert "appsforoffice.microsoft.com" not in html
        assert 'src="office.js"' in html

    def test_it_sends_the_header_the_api_reads(self, source):
        # The dependency reads X-CMS-Addin-Token; FastAPI derives that from
        # the parameter name, so the two can drift apart silently.
        import inspect

        from app.api import addin_api
        param = inspect.signature(addin_api.addin_user).parameters
        assert "x_cms_addin_token" in param
        assert "X-CMS-Addin-Token" in source

    def test_it_drops_the_credential_on_a_401(self, source):
        # Revoked from the account page, or the person deactivated. Without
        # this the pane keeps a dead credential and fails every action with no
        # way back to the pairing screen.
        block = source.split("res.status === 401")[1][:400]
        assert "writeToken(null)" in block
        assert "show('pairing')" in block
