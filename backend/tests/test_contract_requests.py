"""Contract request intake: submit, triage, convert to a draft."""


def _viewer(client, admin_headers):
    """Create a plain viewer + return their auth header."""
    client.post("/api/auth/users", headers=admin_headers, json={
        "email": "requester@example.com", "name": "Reqr", "password": "password123",
        "roles": ["VIEWER"],
    })
    tok = client.post("/api/auth/login", json={"email": "requester@example.com",
                                               "password": "password123"}).json()["token"]
    return {"Authorization": f"Bearer {tok}"}


def test_submit_and_triage_and_convert(client, admin_headers):
    h = _viewer(client, admin_headers)
    # A plain viewer can submit a request.
    r = client.post("/api/requests", headers=h, json={
        "title": "NDA with Globex", "counterparty_name": "Globex",
        "contract_type": "NDA", "estimated_value": 0, "priority": "high",
        "description": "Standard mutual NDA",
    })
    assert r.status_code == 200, r.text
    rid = r.json()["id"]
    assert r.json()["status"] == "SUBMITTED"

    # The requester sees only their own.
    mine = client.get("/api/requests", headers=h).json()
    assert [x["id"] for x in mine["requests"]] == [rid]
    assert mine["can_triage"] is False

    # Admin (triager) sees it and can convert it into a draft.
    allr = client.get("/api/requests", headers=admin_headers).json()
    assert any(x["id"] == rid for x in allr["requests"]) and allr["can_triage"] is True

    conv = client.post(f"/api/requests/{rid}/convert", headers=admin_headers)
    assert conv.status_code == 200, conv.text
    draft_id = conv.json()["draft_id"]
    assert conv.json()["request"]["status"] == "CONVERTED"

    # The draft exists and is pre-filled from the request.
    d = client.get(f"/api/authoring/drafts/{draft_id}", headers=admin_headers).json()
    assert d["contract_type"] == "NDA"
    assert d["fields"].get("vendor") == "Globex"
    assert d["origin"] == "request"

    # Re-converting is blocked.
    assert client.post(f"/api/requests/{rid}/convert", headers=admin_headers).status_code == 409


def test_requester_cannot_triage(client, admin_headers):
    h = _viewer(client, admin_headers)
    r = client.post("/api/requests", headers=h, json={"title": "Some request"}).json()
    # A viewer cannot convert or patch.
    assert client.post(f"/api/requests/{r['id']}/convert", headers=h).status_code == 403
    assert client.patch(f"/api/requests/{r['id']}", headers=h, json={"status": "REJECTED"}).status_code == 403


def test_reject_request(client, admin_headers):
    h = _viewer(client, admin_headers)
    r = client.post("/api/requests", headers=h, json={"title": "To reject"}).json()
    dec = client.patch(f"/api/requests/{r['id']}", headers=admin_headers,
                       json={"status": "REJECTED", "decision_reason": "duplicate of existing MSA"})
    assert dec.status_code == 200 and dec.json()["status"] == "REJECTED"
    assert dec.json()["decision_reason"] == "duplicate of existing MSA"


class TestConvertOffersEveryStartingPoint:
    """Converting a request silently picked a template matching the contract
    type. The author never chose, and could not start from the counterparty's
    paper or from last year's contract without abandoning the request."""

    def _request(self, client, headers, **over):
        body = {"title": "Radiology reporting", "contract_type": "MSA",
                "counterparty_name": "Acme Radiology LLP", "currency": "INR",
                "estimated_value": 250000, **over}
        r = client.post("/api/requests", headers=headers, json=body)
        assert r.status_code == 200, r.text
        return r.json()["id"]

    def test_default_still_picks_a_template(self, client, admin_headers):
        rid = self._request(client, admin_headers)
        out = client.post(f"/api/requests/{rid}/convert", headers=admin_headers)
        assert out.status_code == 200, out.text
        assert out.json()["draft_id"]

    def test_scratch_is_honoured(self, client, admin_headers):
        rid = self._request(client, admin_headers)
        out = client.post(f"/api/requests/{rid}/convert?origin=scratch", headers=admin_headers)
        assert out.status_code == 200, out.text
        draft = client.get(f"/api/authoring/drafts/{out.json()['draft_id']}", headers=admin_headers).json()
        assert draft["template_id"] is None, "scratch must not quietly use a template"
        # The requester's answers still pre-fill the draft.
        assert draft["fields"].get("vendor") == "Acme Radiology LLP"
        assert draft["fields"].get("currency") == "INR"

    def test_duplicate_needs_a_source_and_uses_it(self, client, admin_headers):
        import uuid

        from app.database import SessionLocal
        from app.models import Contract, ContractStatus
        db = SessionLocal()
        c = Contract(vendor_name_raw=f"Src-{uuid.uuid4().hex[:5]}", contract_type="MSA",
                     status=ContractStatus.VALIDATED, payment_term="Net 45 days",
                     extracted_text="1. Services. The Vendor shall provide reporting services.",
                     raw_extracted={}, confidence={})
        db.add(c); db.commit(); src = c.sr_no; db.close()

        rid = self._request(client, admin_headers)
        bad = client.post(f"/api/requests/{rid}/convert?origin=duplicate", headers=admin_headers)
        assert bad.status_code == 400, "duplicating without a source should be refused"

        out = client.post(f"/api/requests/{rid}/convert?origin=duplicate&source_contract_id={src}",
                          headers=admin_headers)
        assert out.status_code == 200, out.text
        draft = client.get(f"/api/authoring/drafts/{out.json()['draft_id']}", headers=admin_headers).json()
        assert draft["fields"].get("payment_term") == "Net 45 days", "the source's terms should carry"

    def test_unknown_origin_is_refused(self, client, admin_headers):
        rid = self._request(client, admin_headers)
        r = client.post(f"/api/requests/{rid}/convert?origin=teleport", headers=admin_headers)
        assert r.status_code == 400

    def test_an_imported_document_can_be_attached_to_the_request(self, client, admin_headers):
        """Starting from an upload needs a file, so the draft is created first
        and then linked — otherwise the request sits in the queue next to the
        draft it produced."""
        rid = self._request(client, admin_headers)
        d = client.post("/api/authoring/drafts", headers=admin_headers,
                        json={"origin": "scratch", "contract_type": "MSA"}).json()
        out = client.post(f"/api/requests/{rid}/link-draft?draft_id={d['id']}", headers=admin_headers)
        assert out.status_code == 200, out.text
        req = client.get("/api/requests", headers=admin_headers).json()
        mine = next(r for r in req["requests"] if r["id"] == rid)
        assert mine["status"] == "CONVERTED" and mine["draft_id"] == d["id"]

    def test_a_request_is_not_converted_twice(self, client, admin_headers):
        rid = self._request(client, admin_headers)
        client.post(f"/api/requests/{rid}/convert?origin=scratch", headers=admin_headers)
        again = client.post(f"/api/requests/{rid}/convert?origin=scratch", headers=admin_headers)
        assert again.status_code == 409
