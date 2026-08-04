"""R3 2.13/2.14: clause text on the list, curated top-N with polished editable text."""


def _add(client, h, ctype, text, label=None):
    return client.post("/api/clauses/versions", headers=h,
                       json={"clause_type": ctype, "text": text, "label": label}).json()


def test_list_includes_clause_text(client, admin_headers):
    _add(client, admin_headers, "Termination", "Either party may terminate on 30 days notice.")
    rows = client.get("/api/clauses?clause_type=Termination", headers=admin_headers).json()
    assert rows and rows[0]["text"].startswith("Either party may terminate")


def test_curate_marks_top_and_polishes(client, admin_headers):
    variants = [
        "the supplier warrants the goods are free from defects in material and workmanship",
        "each product shall conform to its published specifications for twelve months",
        "services will be performed in a professional and workmanlike manner",
        "the vendor guarantees uninterrupted availability of the hosted platform",
        "all deliverables are warranted to comply with applicable statutory requirements",
        "spare parts remain available for a period of five years after delivery",
        "the licensor warrants it holds all rights necessary to grant this licence",
    ]
    for t in variants:
        _add(client, admin_headers, "Warranty", t)
    res = client.post("/api/clauses/curate", headers=admin_headers,
                      json={"clause_type": "Warranty"}).json()
    assert res["curated"] == 5 and res["polished"] == 5

    curated = client.get("/api/clauses/curated?clause_type=Warranty", headers=admin_headers).json()
    assert len(curated) == 5
    ranks = [c["curated_rank"] for c in curated]
    assert ranks == [1, 2, 3, 4, 5]
    # polished text exists, is tidied (capitalized + terminal punctuation) and editable
    first = curated[0]
    assert first["polished_text"] and first["polished_text"][0].isupper()
    assert first["polished_text"].rstrip()[-1] in ".!?:;"


def test_polished_text_is_editable(client, admin_headers):
    v = _add(client, admin_headers, "Assignment", "neither party may assign without consent")
    client.post("/api/clauses/curate", headers=admin_headers, json={"clause_type": "Assignment"})
    edited = client.put(f"/api/clauses/versions/{v['id']}", headers=admin_headers,
                        json={"polished_text": "Neither party may assign this Agreement without prior written consent."}).json()
    assert edited["polished_text"].startswith("Neither party may assign this Agreement")


def test_curate_all_backfills_library(client, admin_headers):
    _add(client, admin_headers, "Governing Law", "This Agreement is governed by the laws of India.")
    res = client.post("/api/clauses/curate", headers=admin_headers, json={}).json()
    # whole-library curation touches every clause type seeded above
    assert res["entries"] >= 1 and res["curated"] >= 1
