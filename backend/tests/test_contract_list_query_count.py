"""The contracts list must not issue work proportional to the page size.

contract_out() reads c.vendor, c.department, c.assignee and c.tags, all of
which are lazy relationships. Serializing a page therefore used to fire four
extra round trips per row: 106 SQL statements for a 50-row page, and the
default page size is 200. Nothing failed — it just got slower in proportion to
how much data the customer had, which is the kind of regression that reappears
the moment someone adds a field to the serializer.

This pins the shape rather than an exact number: the statement count must not
grow with the number of rows. A reintroduced N+1 fails it immediately.
"""
from sqlalchemy import event

from app.database import SessionLocal, engine
from app.models import (
    Contract, ContractStatus, Department, LifecycleStatus, Tag, Vendor,
)


def _seed(n, prefix):
    db = SessionLocal()
    dept = Department(name=f"{prefix}-dept")
    tag = Tag(name=f"{prefix}-tag", color="#abcdef")
    db.add_all([dept, tag]); db.commit()
    for i in range(n):
        v = Vendor(name=f"{prefix}-v{i}", normalized_name=f"{prefix}-v{i}")
        db.add(v); db.flush()
        c = Contract(
            vendor_id=v.id, vendor_name_raw=v.name, contract_service="svc",
            department_id=dept.id, contract_type=f"{prefix}-type",
            status=ContractStatus.VALIDATED, lifecycle_status=LifecycleStatus.ACTIVE,
            raw_extracted={}, confidence={},
        )
        c.tags.append(tag)
        db.add(c)
    db.commit(); db.close()


def _count_statements(fn):
    seen = []

    def listen(*_a, **_k):
        seen.append(1)

    event.listen(engine, "before_cursor_execute", listen)
    try:
        result = fn()
    finally:
        event.remove(engine, "before_cursor_execute", listen)
    return len(seen), result


def test_list_query_count_does_not_grow_with_page_size(client, admin_headers):
    _seed(10, "qc-small")
    small, r1 = _count_statements(
        lambda: client.get("/api/contracts?contract_type=qc-small-type&limit=10",
                           headers=admin_headers))
    assert r1.status_code == 200, r1.text
    assert len(r1.json()["items"]) == 10

    _seed(40, "qc-large")
    large, r2 = _count_statements(
        lambda: client.get("/api/contracts?contract_type=qc-large-type&limit=40",
                           headers=admin_headers))
    assert r2.status_code == 200, r2.text
    assert len(r2.json()["items"]) == 40

    # Four-times the rows must not mean four-times the queries. Allow a couple
    # of statements of slack for per-request bookkeeping, but nothing that
    # scales: an N+1 here would be 30 extra statements at minimum.
    assert large <= small + 2, (
        f"query count grew with page size: {small} statements for 10 rows, "
        f"{large} for 40 — a lazy relationship in contract_out() is being "
        f"loaded per row"
    )
