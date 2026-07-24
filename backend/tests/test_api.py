"""API integration tests against the real app (see conftest.py)."""
import uuid


def _new_email():
    return f"user-{uuid.uuid4().hex[:8]}@example.com"


class TestUserManagement:
    def test_create_update_deactivate_delete(self, client, admin_headers):
        email = _new_email()
        # create
        r = client.post("/api/auth/users", headers=admin_headers,
                        json={"email": email, "name": "Temp", "password": "password123", "role": "VIEWER"})
        assert r.status_code == 200, r.text
        uid = r.json()["id"]
        assert r.json()["role"] == "VIEWER"

        # promote to validator
        r = client.patch(f"/api/auth/users/{uid}", headers=admin_headers, json={"role": "VALIDATOR"})
        assert r.status_code == 200 and r.json()["role"] == "VALIDATOR"

        # deactivate -> that user can no longer log in
        r = client.patch(f"/api/auth/users/{uid}", headers=admin_headers, json={"is_active": False})
        assert r.status_code == 200 and r.json()["is_active"] is False
        r = client.post("/api/auth/login", json={"email": email, "password": "password123"})
        assert r.status_code == 401

        # reactivate + reset password, then login with the new password
        client.patch(f"/api/auth/users/{uid}", headers=admin_headers, json={"is_active": True})
        r = client.post(f"/api/auth/users/{uid}/reset-password", headers=admin_headers,
                        json={"new_password": "brandnew123"})
        assert r.status_code == 200
        r = client.post("/api/auth/login", json={"email": email, "password": "brandnew123"})
        assert r.status_code == 200

        # soft delete -> gone from list and cannot log in
        r = client.delete(f"/api/auth/users/{uid}", headers=admin_headers)
        assert r.status_code == 200
        listed = client.get("/api/auth/users", headers=admin_headers).json()
        assert uid not in [u["id"] for u in listed]
        r = client.post("/api/auth/login", json={"email": email, "password": "brandnew123"})
        assert r.status_code == 401

    def test_cannot_delete_or_demote_last_admin(self, client, admin_headers):
        me = client.get("/api/auth/me", headers=admin_headers).json()
        # deleting yourself is blocked
        r = client.delete(f"/api/auth/users/{me['id']}", headers=admin_headers)
        assert r.status_code == 400
        # demoting the only admin is blocked
        r = client.patch(f"/api/auth/users/{me['id']}", headers=admin_headers, json={"role": "VIEWER"})
        assert r.status_code == 400

    def test_change_own_password(self, client, admin_headers):
        email = _new_email()
        client.post("/api/auth/users", headers=admin_headers,
                    json={"email": email, "name": "Pw", "password": "initial123", "role": "VIEWER"})
        token = client.post("/api/auth/login", json={"email": email, "password": "initial123"}).json()["token"]
        h = {"Authorization": f"Bearer {token}"}
        # wrong current password rejected
        r = client.post("/api/auth/change-password", headers=h,
                        json={"current_password": "wrong", "new_password": "updated123"})
        assert r.status_code == 401
        # correct current password succeeds
        r = client.post("/api/auth/change-password", headers=h,
                        json={"current_password": "initial123", "new_password": "updated123"})
        assert r.status_code == 200
        assert client.post("/api/auth/login", json={"email": email, "password": "updated123"}).status_code == 200

    def test_role_enforcement(self, client, admin_headers):
        # a viewer cannot access admin-only endpoints
        email = _new_email()
        client.post("/api/auth/users", headers=admin_headers,
                    json={"email": email, "name": "V", "password": "viewer12345", "role": "VIEWER"})
        token = client.post("/api/auth/login", json={"email": email, "password": "viewer12345"}).json()["token"]
        h = {"Authorization": f"Bearer {token}"}
        assert client.get("/api/auth/users", headers=h).status_code == 403
        assert client.get("/api/settings", headers=h).status_code == 403
        assert client.get("/api/audit", headers=h).status_code == 403
        # but read-only screens are fine
        assert client.get("/api/dashboard", headers=h).status_code == 200


class TestAudit:
    def test_global_audit_records_user_actions(self, client, admin_headers):
        # creating a user writes an audit row
        client.post("/api/auth/users", headers=admin_headers,
                    json={"email": _new_email(), "name": "Aud", "password": "password123", "role": "VIEWER"})
        r = client.get("/api/audit?entity_type=user", headers=admin_headers)
        assert r.status_code == 200
        data = r.json()
        assert data["total"] >= 1
        assert any(item["action"] == "CREATE" for item in data["items"])


class TestContractsPaginationAndRestore:
    def _seed_contract(self, status="PENDING_VALIDATION"):
        from app.database import SessionLocal
        from app.models import Contract, ContractStatus
        db = SessionLocal()
        c = Contract(vendor_name_raw="PagerVendor", contract_service="svc",
                     status=ContractStatus(status), raw_extracted={}, confidence={})
        db.add(c); db.commit(); sr = c.sr_no; db.close()
        return sr

    def test_pagination_envelope(self, client, admin_headers):
        for _ in range(3):
            self._seed_contract()
        r = client.get("/api/contracts?limit=2&offset=0", headers=admin_headers)
        assert r.status_code == 200
        body = r.json()
        assert "total" in body and body["total"] >= 3
        assert len(body["items"]) == 2

    def test_reject_then_restore(self, client, admin_headers):
        sr = self._seed_contract()
        r = client.post(f"/api/contracts/{sr}/reject", headers=admin_headers, json={"reason": "not a contract"})
        assert r.status_code == 200 and r.json()["status"] == "REJECTED"
        # restore brings it back to the queue
        r = client.post(f"/api/contracts/{sr}/restore", headers=admin_headers)
        assert r.status_code == 200 and r.json()["status"] == "PENDING_VALIDATION"
        assert r.json()["rejection_reason"] is None
        # a fresh pending contract cannot be restored
        sr2 = self._seed_contract()
        assert client.post(f"/api/contracts/{sr2}/restore", headers=admin_headers).status_code == 400


class TestEmailTest:
    def test_dry_run_email_test(self, client, admin_headers):
        # default env has EMAIL_DRY_RUN=true, so this logs instead of sending
        r = client.post("/api/settings/email-test", headers=admin_headers, json={"to": "someone@example.com"})
        assert r.status_code == 200, r.text
        assert r.json()["dry_run"] is True
