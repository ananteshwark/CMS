"""Tests for contract types and tags (categorization + filtering)."""


class TestContractTypes:
    def test_type_vocabulary_and_filter(self, client, admin_headers):
        from app.database import SessionLocal
        from app.models import Contract, ContractStatus
        db = SessionLocal()
        c = Contract(vendor_name_raw="TypedVendor", contract_service="svc",
                     contract_type="NDA", status=ContractStatus.VALIDATED,
                     raw_extracted={}, confidence={})
        db.add(c); db.commit(); sr = c.sr_no; db.close()

        # vocabulary endpoint returns the configured list
        types = client.get("/api/contracts/types", headers=admin_headers).json()["types"]
        assert "NDA" in types and "MSA" in types

        # the contract carries its type through the serializer
        got = client.get(f"/api/contracts/{sr}", headers=admin_headers).json()
        assert got["contract_type"] == "NDA"

        # filtering by type narrows the list
        listed = client.get("/api/contracts?contract_type=NDA", headers=admin_headers).json()
        assert any(x["sr_no"] == sr for x in listed["items"])
        empty = client.get("/api/contracts?contract_type=Lease", headers=admin_headers).json()
        assert all(x["sr_no"] != sr for x in empty["items"])


class TestTags:
    def _contract(self, contract_type=None):
        from app.database import SessionLocal
        from app.models import Contract, ContractStatus
        db = SessionLocal()
        c = Contract(vendor_name_raw="TagVendor", contract_service="svc",
                     status=ContractStatus.VALIDATED, raw_extracted={}, confidence={})
        db.add(c); db.commit(); sr = c.sr_no; db.close()
        return sr

    def test_create_assign_filter_and_delete(self, client, admin_headers):
        sr = self._contract()
        tag = client.post("/api/tags", headers=admin_headers,
                          json={"name": "Urgent", "color": "#c00"}).json()
        assert tag["name"] == "Urgent"

        # duplicate name is rejected
        assert client.post("/api/tags", headers=admin_headers,
                           json={"name": "urgent"}).status_code == 409

        # assign to the contract
        r = client.put(f"/api/contracts/{sr}/tags", headers=admin_headers,
                       json={"tag_ids": [tag["id"]]})
        assert r.status_code == 200
        assert [t["name"] for t in r.json()["tags"]] == ["Urgent"]

        # the contract now reports the tag, and the tag count reflects usage
        got = client.get(f"/api/contracts/{sr}", headers=admin_headers).json()
        assert [t["name"] for t in got["tags"]] == ["Urgent"]
        listed_tags = client.get("/api/tags", headers=admin_headers).json()
        assert next(t for t in listed_tags if t["id"] == tag["id"])["contract_count"] == 1

        # filter contracts by tag
        by_tag = client.get(f"/api/contracts?tag_id={tag['id']}", headers=admin_headers).json()
        assert any(x["sr_no"] == sr for x in by_tag["items"])

        # unknown tag id is rejected
        assert client.put(f"/api/contracts/{sr}/tags", headers=admin_headers,
                          json={"tag_ids": [999999]}).status_code == 404

        # deleting the tag detaches it from the contract
        assert client.delete(f"/api/tags/{tag['id']}", headers=admin_headers).status_code == 200
        got = client.get(f"/api/contracts/{sr}", headers=admin_headers).json()
        assert got["tags"] == []

    def test_deleted_tag_name_can_be_reused(self, client, admin_headers):
        t1 = client.post("/api/tags", headers=admin_headers, json={"name": "Seasonal"}).json()
        assert client.delete(f"/api/tags/{t1['id']}", headers=admin_headers).status_code == 200
        # re-creating the same name revives the row instead of erroring
        t2 = client.post("/api/tags", headers=admin_headers, json={"name": "Seasonal"}).json()
        assert t2["id"] == t1["id"]
