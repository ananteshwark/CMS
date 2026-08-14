"""Phase I — AI you can audit, evaluate and roll back."""
import uuid


def _seed(text="The Company shall pay each invoice within Net 45 days."):
    from app.database import SessionLocal
    from app.models import Contract, ContractStatus
    db = SessionLocal()
    c = Contract(vendor_name_raw=f"I-{uuid.uuid4().hex[:5]}", contract_type="MSA",
                 status=ContractStatus.VALIDATED, extracted_text=text,
                 raw_extracted={}, confidence={})
    db.add(c); db.commit(); sr = c.sr_no; db.close()
    return sr


class TestI1Audit:
    def test_summary_generation_is_recorded(self, client, admin_headers):
        sr = _seed()
        client.post(f"/api/repo-ai/contracts/{sr}/summarize", headers=admin_headers)
        runs = client.get("/api/ai/runs?feature=summary&limit=50", headers=admin_headers).json()["runs"]
        mine = [r for r in runs if r["entity_id"] == sr]
        assert mine, "generating an abstract must leave an audit record"
        r = mine[0]
        assert r["feature"] == "summary"
        assert r["ai_used"] is False, "no model configured in tests — the fallback is recorded as such"
        assert r["output"], "the produced text is retained"
        assert r["latency_ms"] is not None

    def test_obligation_extraction_is_recorded(self, client, admin_headers):
        sr = _seed("The Vendor shall submit a monthly SLA report to the Company.")
        client.post(f"/api/contracts/{sr}/obligations/extract", headers=admin_headers)
        runs = client.get("/api/ai/runs?feature=obligations&limit=50", headers=admin_headers).json()["runs"]
        assert any(r["entity_id"] == sr for r in runs)

    def test_human_verdict_is_captured(self, client, admin_headers):
        sr = _seed()
        client.post(f"/api/repo-ai/contracts/{sr}/summarize", headers=admin_headers)
        runs = client.get("/api/ai/runs?feature=summary&limit=50", headers=admin_headers).json()["runs"]
        run_id = next(r["id"] for r in runs if r["entity_id"] == sr)

        out = client.post(f"/api/ai/runs/{run_id}/outcome", headers=admin_headers,
                          json={"outcome": "accepted", "note": "reads correctly"}).json()
        assert out["outcome"] == "accepted" and out["outcome_at"]

    def test_invalid_outcome_rejected(self, client, admin_headers):
        sr = _seed()
        client.post(f"/api/repo-ai/contracts/{sr}/summarize", headers=admin_headers)
        runs = client.get("/api/ai/runs?feature=summary&limit=50", headers=admin_headers).json()["runs"]
        run_id = next(r["id"] for r in runs if r["entity_id"] == sr)
        assert client.post(f"/api/ai/runs/{run_id}/outcome", headers=admin_headers,
                           json={"outcome": "vibes"}).status_code == 400

    def test_unjudged_filter(self, client, admin_headers):
        sr = _seed()
        client.post(f"/api/repo-ai/contracts/{sr}/summarize", headers=admin_headers)
        runs = client.get("/api/ai/runs?unjudged=true&limit=100", headers=admin_headers).json()["runs"]
        assert all(r["outcome"] is None for r in runs)

    def test_stats_reports_acceptance(self, client, admin_headers):
        sr = _seed()
        client.post(f"/api/repo-ai/contracts/{sr}/summarize", headers=admin_headers)
        runs = client.get("/api/ai/runs?feature=summary&limit=50", headers=admin_headers).json()["runs"]
        client.post(f"/api/ai/runs/{next(r['id'] for r in runs if r['entity_id'] == sr)}/outcome",
                    headers=admin_headers, json={"outcome": "accepted"})
        s = client.get("/api/ai/stats", headers=admin_headers).json()
        assert s["total_runs"] >= 1 and s["judged"] >= 1
        assert any(f["feature"] == "summary" for f in s["by_feature"])


class TestI2Evals:
    def test_all_suites_pass_on_the_current_build(self, client, admin_headers):
        out = client.post("/api/ai/evals/run", headers=admin_headers).json()
        assert out["ok"] is True, f"eval regressions: {out['suites']}"
        assert out["total"] >= 20

    def test_retrieval_suite_guards_the_original_defect(self, client, admin_headers):
        out = client.post("/api/ai/evals/run?suites=retrieval", headers=admin_headers).json()
        suite = out["suites"][0]
        assert suite["name"] == "retrieval"
        assert suite["failed"] == 0, suite["failures"]

    def test_evals_catch_a_regression(self, client, admin_headers):
        """Switching back to the legacy embedding must fail the retrieval suite —
        proof the harness would actually catch this class of regression."""
        client.put("/api/settings", headers=admin_headers,
                   json={"values": {"embedding_provider": "hashing"}})
        try:
            out = client.post("/api/ai/evals/run?suites=retrieval", headers=admin_headers).json()
            assert out["ok"] is False, "the legacy embedding should fail the golden set"
        finally:
            client.put("/api/settings", headers=admin_headers,
                       json={"values": {"embedding_provider": "concept"}})

    def test_named_suite_selection(self, client, admin_headers):
        out = client.post("/api/ai/evals/run?suites=citations,concepts",
                          headers=admin_headers).json()
        assert {s["name"] for s in out["suites"]} == {"citations", "concepts"}


class TestI3Registry:
    def test_registry_lists_features(self, client, admin_headers):
        feats = client.get("/api/ai/registry", headers=admin_headers).json()["features"]
        names = {f["feature"] for f in feats}
        assert {"summary", "obligations", "ask"} <= names
        for f in feats:
            assert f["version"] and f["prompt"]

    def test_prompt_override_is_reflected(self, client, admin_headers):
        from app.database import SessionLocal
        from app.services.settings_store import set_setting
        db = SessionLocal()
        set_setting(db, "prompt_summary", "CUSTOM PROMPT {body}")
        db.commit(); db.close()
        try:
            feats = client.get("/api/ai/registry", headers=admin_headers).json()["features"]
            summary = next(f for f in feats if f["feature"] == "summary")
            assert summary["customized"] is True
            assert "CUSTOM PROMPT" in summary["prompt"]
            assert "+custom" in summary["version"]
        finally:
            db = SessionLocal(); set_setting(db, "prompt_summary", ""); db.commit(); db.close()

    def test_render_tolerates_a_bad_placeholder(self):
        from app.database import SessionLocal
        from app.services.prompt_registry import render
        db = SessionLocal()
        try:
            version, text = render(db, "summary", {"facts": "x"})  # `body` missing
            assert version and isinstance(text, str)
        finally:
            db.close()

    def test_registry_is_admin_only(self, client):
        assert client.get("/api/ai/registry").status_code in (401, 403)


class TestI4Abstention:
    def test_abstains_when_retrieval_is_weak(self, client, admin_headers):
        r = client.post("/api/repo-ai/ask", headers=admin_headers, json={
            "question": "zzqx unrelated gibberish nothing matches this at all wxyz"}).json()
        # Either nothing was retrieved, or it abstained — never a confident answer.
        assert r.get("abstained") or not r["citations"]

    def test_answers_when_retrieval_is_strong(self, client, admin_headers):
        marker = f"QTOKEN{uuid.uuid4().hex[:6].upper()}"
        sr = _seed(f"The {marker} maintenance agreement provides 24x7 support coverage.")
        client.post(f"/api/repo-ai/contracts/{sr}/summarize", headers=admin_headers)
        r = client.post("/api/repo-ai/ask", headers=admin_headers,
                        json={"question": f"tell me about {marker} support coverage"}).json()
        assert not r.get("abstained"), "a strong match should not abstain"
        assert any(c["sr_no"] == sr for c in r["citations"])

    def test_should_abstain_helper(self):
        from app.services.ai_audit import should_abstain
        assert should_abstain([]) is True
        assert should_abstain([0.01, 0.05]) is True
        assert should_abstain([0.5]) is False

    def test_abstains_when_nothing_stands_out(self):
        """A flat spread of mediocre scores means nothing actually matched, no
        matter how many documents came back."""
        from app.services.ai_audit import should_abstain
        assert should_abstain([0.30, 0.29, 0.28, 0.28, 0.27]) is True
        assert should_abstain([0.62, 0.28, 0.27, 0.26]) is False
