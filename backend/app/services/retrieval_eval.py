"""Does retrieval actually find the right clause? (R16)

There was already an eval for retrieval, and it measured the wrong thing. It
took eleven hand-picked pairs and asked whether paraphrases scored above
unrelated text — a separability property, useful, and no answer at all to the
question a user has: *when I ask this, does the right passage come back first
out of five hundred?* A system can pass every pair and still bury the answer at
rank forty, because ranking against one distractor is not ranking against a
corpus.

So this measures recall@k and mean reciprocal rank over a corpus, which is what
the information-retrieval literature uses and what makes two providers
comparable. The numbers are unglamorous on purpose: recall@1 says how often the
first result was right, and that is the number a person feels.

Two rules keep it honest.

*The corpus and queries below are held out.* They were written for this harness
and none of them tuned the embedding — the pairs that did live in `evals.py`
and are deliberately not reused here. A retrieval score computed on its own
tuning set measures memorisation and flatters every change made to it.

*The queries are phrased as people ask them*, not as the contract says it. "Who
pays if we get sued" rather than "indemnification clause" — because the whole
claim of semantic retrieval is that it closes that gap, and a query set written
in the document's own words would never test it.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field

log = logging.getLogger(__name__)

# A corpus of contract passages: several per topic, plus passages that use
# similar vocabulary for different purposes, which is where ranking gets hard.
# Held out from the tuning pairs in evals.py.
CORPUS: dict[str, str] = {
    "indemnity-vendor": (
        "The Supplier shall defend, indemnify and hold harmless the Company and its "
        "officers from and against any third party claim arising out of the "
        "Supplier's negligence or breach of this Agreement."
    ),
    "indemnity-customer": (
        "The Company shall indemnify the Supplier against claims arising from "
        "content or materials supplied by the Company to the Supplier."
    ),
    "liability-cap": (
        "The aggregate liability of either party under this Agreement shall not "
        "exceed the total fees paid in the twelve months preceding the claim."
    ),
    "liability-uncapped": (
        "Nothing in this Agreement limits either party's liability for death or "
        "personal injury caused by negligence, or for fraud."
    ),
    "payment-terms": (
        "The Company shall pay each undisputed invoice within forty-five days of "
        "receipt. Invoices shall be submitted monthly in arrears."
    ),
    "late-payment": (
        "Interest shall accrue on any overdue amount at 1.5% per month from the "
        "due date until payment is received in full."
    ),
    "termination-convenience": (
        "Either party may terminate this Agreement for convenience by giving not "
        "less than ninety days prior written notice to the other party."
    ),
    "termination-cause": (
        "Either party may terminate this Agreement immediately on written notice "
        "if the other commits a material breach which is not remedied within "
        "thirty days of notice requiring it to be remedied."
    ),
    "auto-renewal": (
        "This Agreement shall renew automatically for successive periods of twelve "
        "months unless either party gives notice of non-renewal at least sixty "
        "days before the end of the then-current term."
    ),
    "confidentiality": (
        "Each party shall keep confidential all information disclosed by the other "
        "which is marked confidential or would reasonably be understood to be "
        "confidential, and shall not disclose it to any third party."
    ),
    "data-protection": (
        "The Supplier shall process personal data only on documented instructions "
        "from the Company and shall implement appropriate technical and "
        "organisational measures to protect it."
    ),
    "service-levels": (
        "The Supplier shall maintain availability of the platform of at least "
        "99.5% measured monthly, excluding scheduled maintenance notified in "
        "advance."
    ),
    "service-credits": (
        "Where availability falls below the committed level, the Company shall be "
        "entitled to a credit of 5% of the monthly fee for each full percentage "
        "point below the target, claimable within thirty days of the month end."
    ),
    "insurance": (
        "The Supplier shall maintain professional indemnity insurance of not less "
        "than five crore rupees and public liability insurance for the term of "
        "this Agreement and for six years thereafter."
    ),
    "assignment": (
        "Neither party may assign or transfer this Agreement without the prior "
        "written consent of the other, such consent not to be unreasonably "
        "withheld, save to an affiliate or in connection with a merger."
    ),
    "governing-law": (
        "This Agreement is governed by the laws of India and the courts of Mumbai "
        "shall have exclusive jurisdiction over any dispute arising from it."
    ),
    "force-majeure": (
        "Neither party shall be liable for failure to perform caused by events "
        "beyond its reasonable control, including acts of God, war, epidemic or "
        "failure of public infrastructure."
    ),
    "ip-ownership": (
        "All intellectual property rights in the deliverables created under this "
        "Agreement shall vest in the Company on payment, and the Supplier grants a "
        "licence to any pre-existing materials embedded in them."
    ),
    "subcontracting": (
        "The Supplier shall not subcontract any part of the services without prior "
        "written approval, and remains responsible for the acts and omissions of "
        "any approved subcontractor."
    ),
    "audit-rights": (
        "The Company may, on reasonable notice and no more than once a year, audit "
        "the Supplier's records relating to the charges under this Agreement."
    ),
}

# (question as a person would type it, the passages that answer it).
# Written in ordinary words rather than the contract's — closing that gap is the
# entire claim of semantic retrieval, and a query set phrased in the document's
# own vocabulary would never test it.
QUERIES: list[tuple[str, set[str]]] = [
    ("who pays if we get sued by someone else", {"indemnity-vendor", "indemnity-customer"}),
    ("is there a limit on how much they owe us if things go wrong", {"liability-cap"}),
    ("how long do we have to settle their bills", {"payment-terms"}),
    ("what happens if we pay late", {"late-payment"}),
    ("can we walk away without a reason", {"termination-convenience"}),
    ("can we get out if they keep breaking the agreement", {"termination-cause"}),
    ("does this roll over on its own", {"auto-renewal"}),
    ("are they allowed to talk about our business", {"confidentiality"}),
    ("what do they have to do with our customers' personal information",
     {"data-protection"}),
    ("how much uptime did they promise", {"service-levels"}),
    ("do we get money back when the service is down", {"service-credits"}),
    ("do they have to carry cover in case something goes wrong", {"insurance"}),
    ("can they hand this contract to another company", {"assignment"}),
    ("which country's courts decide a dispute", {"governing-law"}),
    ("what if a flood stops them working", {"force-majeure"}),
    ("who owns what they build for us", {"ip-ownership"}),
    ("can they get somebody else to do the work", {"subcontracting"}),
    ("can we check their invoicing", {"audit-rights"}),
]

# A second set, written after the lexicon was tuned against the one above and
# never used to change it. This is the honest number.
#
# The distinction matters and is easy to lose: once a query set has been used to
# decide what to add to the lexicon, its score measures the tuning as much as the
# retrieval. QUERIES is now a development set. HELD_OUT is the test set, phrased
# with words deliberately not added to the lexicon, and it is the one to quote.
HELD_OUT: list[tuple[str, set[str]]] = [
    ("if their engineer breaks something at our site who is liable",
     {"indemnity-vendor"}),
    ("what is the most we could ever recover from them", {"liability-cap"}),
    ("when is their invoice due", {"payment-terms"}),
    ("is there a penalty for paying after the due date", {"late-payment"}),
    ("how much warning before we can end it", {"termination-convenience"}),
    ("what if they do not fix a serious problem", {"termination-cause"}),
    ("will the term extend by itself next year", {"auto-renewal"}),
    ("may they show our documents to a competitor", {"confidentiality"}),
    ("what safeguards apply to patient records", {"data-protection"}),
    ("what availability are they committed to", {"service-levels"}),
    ("what do we receive if they miss the target", {"service-credits"}),
    ("what indemnity cover must they hold", {"insurance"}),
    ("may this be transferred to a buyer of their business", {"assignment"}),
    ("where would a claim be heard", {"governing-law"}),
    ("are they excused if a cyclone shuts the region", {"force-majeure"}),
    ("do we end up owning the software", {"ip-ownership"}),
    ("may a different firm perform part of this", {"subcontracting"}),
    ("may we examine the amounts they charged", {"audit-rights"}),
]

# The ranks reported. 1 is what a person feels; 5 is what fits on a screen.
CUTOFFS = (1, 3, 5)

_WORD = re.compile(r"[a-z0-9]+")


@dataclass
class Measurement:
    provider: str
    queries: int = 0
    recall: dict[int, float] = field(default_factory=dict)
    mrr: float = 0.0
    misses: list[dict] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "provider": self.provider,
            "queries": self.queries,
            "recall": {str(k): round(v, 3) for k, v in sorted(self.recall.items())},
            "mrr": round(self.mrr, 3),
            "misses": self.misses,
        }


def keyword_rank(query: str, corpus: dict[str, str]) -> list[str]:
    """A word-overlap baseline, for comparison.

    Present so the semantic numbers mean something. "Recall@1 of 0.7" is
    unreadable on its own; "0.7 against 0.3 for word overlap" says whether the
    embedding is earning its place.
    """
    terms = set(_WORD.findall(query.lower()))
    scored = []
    for doc_id, text in corpus.items():
        words = set(_WORD.findall(text.lower()))
        overlap = len(terms & words) / (len(terms) or 1)
        scored.append((overlap, doc_id))
    # Ties broken by id so the ranking is deterministic — otherwise recall@1
    # would vary between runs and the number could not be compared.
    scored.sort(key=lambda t: (-t[0], t[1]))
    return [doc_id for _, doc_id in scored]


def semantic_rank(query: str, corpus: dict[str, str], db=None,
                  provider: str | None = None) -> list[str]:
    from .embeddings import cosine, embed

    qv = embed(query, db, provider=provider) if provider else embed(query, db)
    scored = []
    for doc_id, text in corpus.items():
        dv = embed(text, db, provider=provider) if provider else embed(text, db)
        scored.append((cosine(qv, dv), doc_id))
    scored.sort(key=lambda t: (-t[0], t[1]))
    return [doc_id for _, doc_id in scored]


def measure(ranker, corpus: dict[str, str] | None = None,
            queries: list[tuple[str, set[str]]] | None = None,
            label: str = "") -> Measurement:
    """Recall@k and MRR for a ranking function.

    Recall@k here is "did any relevant passage make the top k" — with one or two
    right answers per query the alternative definitions coincide, and this one
    is the question a reader is actually asking.
    """
    corpus = CORPUS if corpus is None else corpus
    queries = QUERIES if queries is None else queries
    out = Measurement(provider=label, queries=len(queries))
    hits = {k: 0 for k in CUTOFFS}
    reciprocal = 0.0

    for query, relevant in queries:
        ranking = ranker(query)
        position = next((i + 1 for i, doc_id in enumerate(ranking) if doc_id in relevant), None)
        for k in CUTOFFS:
            if position is not None and position <= k:
                hits[k] += 1
        if position:
            reciprocal += 1.0 / position
        if position is None or position > max(CUTOFFS):
            # Kept, not counted and forgotten: the failures are the point of
            # running this, and a score with no examples cannot be acted on.
            out.misses.append({
                "query": query,
                "expected": sorted(relevant),
                "rank": position,
                "returned": ranking[:3],
            })

    total = len(queries) or 1
    out.recall = {k: hits[k] / total for k in CUTOFFS}
    out.mrr = reciprocal / total
    return out


def measure_semantic(db=None, provider: str | None = None,
                     queries: list[tuple[str, set[str]]] | None = None) -> Measurement:
    from .embeddings import active_provider

    label = provider or (active_provider(db) if db is not None else "concept")
    return measure(lambda q: semantic_rank(q, CORPUS, db, provider),
                   queries=queries, label=label)


def measure_keyword() -> Measurement:
    return measure(lambda q: keyword_rank(q, CORPUS), label="keyword baseline")


def compare(db=None, providers: list[str] | None = None,
            held_out: bool = True) -> dict:
    """Every provider this install can actually run, on the same questions.

    The point is to make the choice evidential. Carrying a neural encoder into
    an air-gapped deployment is a real cost in tarball size and install
    complexity, and it should be paid because the numbers justify it rather than
    because it sounds better than hashing.
    """
    from .embeddings import EMBEDDING_VERSIONS, active_provider, provider_available

    queries = HELD_OUT if held_out else QUERIES
    wanted = providers or list(EMBEDDING_VERSIONS)
    rows = [measure(lambda q: keyword_rank(q, CORPUS), queries=queries,
                    label="keyword baseline").as_dict()]
    for name in wanted:
        # Asked before it is run, not caught afterwards: an absent neural model
        # does not raise, it quietly returns the concept provider's vectors, and
        # the row would then be that provider measured against itself.
        if not provider_available(name, db):
            rows.append({"provider": name, "queries": 0, "recall": {}, "mrr": 0.0,
                         "misses": [],
                         "unavailable": "Not installed on this server, so it was "
                                        "not measured."})
            continue
        try:
            rows.append(measure_semantic(db, provider=name, queries=queries).as_dict())
        except Exception as exc:
            log.info("Provider %s failed during the retrieval eval: %s", name, exc)
            rows.append({"provider": name, "queries": 0, "recall": {}, "mrr": 0.0,
                         "misses": [], "unavailable": f"{exc}"})
    return {
        "active": active_provider(db) if db is not None else None,
        "set": "held-out" if held_out else "development",
        "corpus_size": len(CORPUS),
        "query_count": len(queries),
        "cutoffs": list(CUTOFFS),
        "results": rows,
        "note": (("Held out: these questions were written after the lexicon was "
                  "tuned and never used to change it. This is the number to quote.")
                 if held_out else
                 ("Development set: the lexicon was tuned against these questions, "
                  "so the score measures the tuning as much as the retrieval.")),
    }
