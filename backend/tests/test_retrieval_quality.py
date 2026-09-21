"""Measuring whether search finds the right clause (R16).

The existing retrieval eval asked whether paraphrases scored above unrelated
text on eleven hand-picked pairs. That is a separability property and no answer
at all to the question a user has — when I ask this, does the right passage come
back *first*, out of everything? A system can pass every pair and bury the
answer at rank forty.

So most of this file tests the measuring instrument rather than the retrieval,
because a metric that cannot be trusted is worse than no metric: it gets quoted.
A perfect ranker must score 1.0, a ranker that buries the answer must score 0,
recall must not fall as k grows, and MRR must be the reciprocal of the rank it
claims to be.

The last class is the guard rail: the configured provider must keep clearing a
floor on the **held-out** questions, which nothing has been tuned against. The
floor is deliberately on that set — a gate on the development set could be
passed by adding the right synonym, which is not the same as retrieval getting
better, and measuring that distinction is the whole point of this work.
"""
import pytest

from app.services import retrieval_eval


def ranker_returning(order):
    return lambda _query: list(order)


class TestTheInstrument:
    def test_a_perfect_ranker_scores_one(self):
        corpus = {"a": "alpha", "b": "beta", "c": "gamma"}
        queries = [("q1", {"a"}), ("q2", {"a"})]
        m = retrieval_eval.measure(ranker_returning(["a", "b", "c"]),
                                   corpus=corpus, queries=queries, label="perfect")
        assert m.recall == {1: 1.0, 3: 1.0, 5: 1.0}
        assert m.mrr == 1.0
        assert m.misses == []

    def test_a_ranker_that_buries_the_answer_scores_zero(self):
        corpus = {str(i): "x" for i in range(10)}
        queries = [("q", {"9"})]
        m = retrieval_eval.measure(ranker_returning([str(i) for i in range(10)]),
                                   corpus=corpus, queries=queries, label="bad")
        assert m.recall == {1: 0.0, 3: 0.0, 5: 0.0}
        assert m.mrr == pytest.approx(0.1)
        assert m.misses[0]["rank"] == 10

    def test_recall_never_falls_as_k_grows(self):
        """A metric that can go down when you look further is not recall, and
        anybody reading it would draw the wrong conclusion."""
        corpus = {str(i): "x" for i in range(8)}
        queries = [("q1", {"0"}), ("q2", {"2"}), ("q3", {"4"}), ("q4", {"7"})]
        m = retrieval_eval.measure(ranker_returning([str(i) for i in range(8)]),
                                   corpus=corpus, queries=queries, label="mixed")
        values = [m.recall[k] for k in sorted(m.recall)]
        assert values == sorted(values)

    def test_the_reciprocal_rank_is_the_reciprocal_of_the_rank(self):
        corpus = {"a": "x", "b": "x", "c": "x"}
        m = retrieval_eval.measure(ranker_returning(["a", "b", "c"]),
                                   corpus=corpus, queries=[("q", {"c"})], label="third")
        assert m.mrr == pytest.approx(1 / 3)

    def test_any_relevant_passage_in_the_top_k_counts(self):
        """Several passages can answer one question; finding either is a hit."""
        corpus = {"a": "x", "b": "x", "c": "x"}
        m = retrieval_eval.measure(ranker_returning(["b", "a", "c"]),
                                   corpus=corpus, queries=[("q", {"a", "b"})], label="either")
        assert m.recall[1] == 1.0

    def test_a_missed_query_is_kept_with_what_came_back_instead(self):
        """The failures are the point of running this — a score with no examples
        cannot be acted on."""
        corpus = {str(i): "x" for i in range(10)}
        m = retrieval_eval.measure(ranker_returning([str(i) for i in range(10)]),
                                   corpus=corpus, queries=[("why", {"9"})], label="bad")
        miss = m.misses[0]
        assert miss["query"] == "why"
        assert miss["expected"] == ["9"]
        assert miss["returned"] == ["0", "1", "2"]

    def test_the_ranking_is_deterministic_when_scores_tie(self):
        """Otherwise recall@1 drifts between runs and two providers cannot be
        compared at all."""
        corpus = {"b": "identical text", "a": "identical text", "c": "identical text"}
        first = retrieval_eval.keyword_rank("nothing in common", corpus)
        second = retrieval_eval.keyword_rank("nothing in common", corpus)
        assert first == second == sorted(corpus)


class TestTheGoldenSets:
    def test_every_query_points_at_a_passage_that_exists(self):
        """A typo in an id would silently become a permanent miss and drag the
        score down for a reason nobody could find."""
        for label, queries in (("development", retrieval_eval.QUERIES),
                               ("held-out", retrieval_eval.HELD_OUT)):
            for query, relevant in queries:
                missing = relevant - set(retrieval_eval.CORPUS)
                assert not missing, f"{label}: {query!r} expects {missing}"

    def test_the_two_sets_share_no_questions(self):
        """The held-out set is only worth having while nothing has been tuned
        against it."""
        dev = {q for q, _ in retrieval_eval.QUERIES}
        held = {q for q, _ in retrieval_eval.HELD_OUT}
        assert not (dev & held)

    def test_the_corpus_is_big_enough_for_the_number_to_mean_anything(self):
        """Recall@5 over a corpus of six is nearly free."""
        assert len(retrieval_eval.CORPUS) >= 15
        assert len(retrieval_eval.HELD_OUT) >= 12

    def test_the_queries_do_not_quote_the_contract_at_the_contract(self):
        """The claim of semantic retrieval is that it closes the gap between how
        people ask and how contracts are written. A query set phrased in the
        document's own words would never test it — and would quietly score well.
        """
        legalese = ("indemnif", "hereunder", "shall not exceed", "force majeure",
                    "governing law", "subcontract", "intellectual property")
        for query, _ in retrieval_eval.HELD_OUT:
            lowered = query.lower()
            assert not any(word in lowered for word in legalese), query


class TestWhatTheNumbersSay:
    def test_the_baseline_is_computed_so_the_score_can_be_read(self):
        """"Recall@1 of 0.7" is unreadable alone; against word overlap it says
        whether the embedding is earning its place."""
        out = retrieval_eval.compare()
        assert out["results"][0]["provider"] == "keyword baseline"
        assert out["results"][0]["recall"]

    def test_each_comparison_actually_runs_the_set_it_names(self):
        """The label is cheap; running the right questions is the thing. These
        two sets score very differently, which is the whole finding — a
        comparison that named one and ran the other would hide it."""
        held = retrieval_eval.compare(held_out=True)
        dev = retrieval_eval.compare(held_out=False)
        assert held["set"] == "held-out" and dev["set"] == "development"
        assert held["query_count"] == len(retrieval_eval.HELD_OUT)
        assert dev["query_count"] == len(retrieval_eval.QUERIES)

        def concept(out):
            return next(r for r in out["results"] if r["provider"] == "concept")
        assert concept(held)["recall"] != concept(dev)["recall"]
        assert concept(held) == retrieval_eval.measure_semantic(
            provider="concept", queries=retrieval_eval.HELD_OUT).as_dict()

    def test_each_set_carries_the_warning_that_belongs_to_it(self):
        """Showing only the tuned number is how a search engine comes to look
        excellent and feel poor. The two notes say opposite things and must not
        be interchangeable."""
        dev_note = retrieval_eval.compare(held_out=False)["note"]
        held_note = retrieval_eval.compare(held_out=True)["note"]
        assert dev_note != held_note
        assert "Development set" in dev_note
        assert "measures the tuning" in dev_note
        assert "number to quote" in held_note

    def test_an_absent_provider_is_named_as_absent_not_measured_as_a_fallback(self):
        """`embed` falls back to the concept provider when the neural model is
        missing — right for serving, wrong for measuring. Run anyway, the row
        would carry concept's numbers under the neural name, the table would
        show the two scoring identically, and somebody would conclude the
        encoder was not worth installing when it had never run.
        """
        from app.services import embeddings

        rows = {r["provider"]: r for r in retrieval_eval.compare()["results"]}
        st = rows.get("sentence_transformers")
        assert st is not None, "an absent provider must still appear in the table"
        if embeddings.provider_available("sentence_transformers"):
            assert st["recall"], "an installed provider should have been measured"
            # Numbers identical to the concept provider's in every respect are
            # the fallback's signature, not a coincidence: it means the encoder
            # was reported available and then quietly not used.
            concept = rows["concept"]
            assert not (st["recall"] == concept["recall"]
                        and st["mrr"] == concept["mrr"]
                        and st["misses"] == concept["misses"]), \
                "sentence_transformers scored exactly as concept — it was not run"
        else:
            assert "unavailable" in st
            assert not st["recall"]
            concept = rows["concept"]
            assert st.get("mrr") != concept["mrr"] or not concept["mrr"]

    def test_the_configured_provider_clears_a_floor_on_the_held_out_questions(self):
        """The regression gate.

        On the held-out set, because a gate on the development set could be
        passed by adding one synonym — which is not retrieval getting better.
        The floor is set below today's measurement, so it catches a regression
        rather than pinning the exact number.
        """
        m = retrieval_eval.measure_semantic(queries=retrieval_eval.HELD_OUT)
        assert m.recall[5] >= 0.5, m.as_dict()
        assert m.mrr >= 0.25, m.as_dict()

    def test_the_lexicon_additions_did_not_regress_the_held_out_set(self):
        """They were written against the development questions and generalise to
        none of these. Keeping them is fine; believing they improved search in
        general is not, and this is where that would show up."""
        concept = retrieval_eval.measure_semantic(provider="concept",
                                                  queries=retrieval_eval.HELD_OUT)
        hashing = retrieval_eval.measure_semantic(provider="hashing",
                                                  queries=retrieval_eval.HELD_OUT)
        assert concept.recall[5] >= hashing.recall[5] - 0.1


class TestTheEndpoint:
    def test_an_author_can_see_both_numbers(self, client, admin_headers):
        body = client.get("/api/ai/retrieval-quality", headers=admin_headers).json()
        assert body["held_out"]["set"] == "held-out"
        assert body["development"]["set"] == "development"
        assert body["held_out"]["results"]

    def test_a_viewer_cannot(self, client, session_viewer_headers):
        res = client.get("/api/ai/retrieval-quality", headers=session_viewer_headers)
        assert res.status_code in (401, 403)


@pytest.fixture
def session_viewer_headers(client):
    import uuid

    from app.auth import hash_password
    from app.database import SessionLocal
    from app.models import User, UserRole

    email = f"viewer-{uuid.uuid4().hex[:8]}@example.com"
    db = SessionLocal()
    db.add(User(email=email, name="Viewer", hashed_password=hash_password("viewerpass123"),
                role=UserRole.VIEWER))
    db.commit()
    login = client.post("/api/auth/login", json={"email": email, "password": "viewerpass123"})
    client.cookies.clear()
    yield {"Authorization": f"Bearer {login.json()['token']}"}
    from datetime import datetime, timezone
    user = db.query(User).filter(User.email == email).one()
    user.deleted_at = datetime.now(timezone.utc)
    user.is_active = False
    db.commit()
    db.close()
