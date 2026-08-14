"""Repository-scale AI for contracts (G6): per-contract abstract + key-terms
card, an offline embedding for semantic search, and the retrieval that powers
"chat with contracts". Everything degrades gracefully with AI off — the summary
falls back to a deterministic template and search uses the offline hashing
embedding, so the feature works fully air-gapped.
"""
from __future__ import annotations

from datetime import datetime, timezone

from ..models import Contract
from .embeddings import cosine, embed


def _fmt_date(d) -> str | None:
    return d.isoformat() if d else None


def _money(contract: Contract) -> str | None:
    if contract.contract_value is None:
        return None
    return f"{contract.currency or ''} {contract.contract_value:,.2f}".strip()


def key_terms(contract: Contract) -> list[dict]:
    """Deterministic key-terms card: the fields that matter at a glance."""
    pairs = [
        ("Counterparty", contract.signing_entity or contract.vendor_name_raw),
        ("Type", contract.contract_type),
        ("Service", contract.contract_service),
        ("Value", _money(contract)),
        ("Start", _fmt_date(contract.start_date)),
        ("End", _fmt_date(contract.end_date)),
        ("Payment", contract.payment_term),
        ("Notice", contract.notice_period),
    ]
    return [{"label": k, "value": v} for k, v in pairs if v]


def _fallback_summary(contract: Contract, terms: list[dict]) -> str:
    who = contract.signing_entity or contract.vendor_name_raw or "the counterparty"
    kind = contract.contract_type or "agreement"
    bits = [f"This {kind} is with {who}"]
    if contract.contract_service:
        bits.append(f"for {contract.contract_service}")
    val = _money(contract)
    if val:
        bits.append(f"valued at {val}")
    span = None
    if contract.start_date and contract.end_date:
        span = f"running {contract.start_date.isoformat()} to {contract.end_date.isoformat()}"
    elif contract.end_date:
        span = f"expiring {contract.end_date.isoformat()}"
    if span:
        bits.append(span)
    text = ", ".join(bits) + "."
    if contract.notice_period:
        text += f" Notice period: {contract.notice_period}."
    return text


def build_summary(db, contract: Contract) -> dict:
    """Generate (and store) the abstract + key-terms card. AI-authored when a
    model is configured, deterministic otherwise."""
    from .ai_client import AIUnavailable, ai_enabled, llm_text

    terms = key_terms(contract)
    summary = None
    if ai_enabled(db):
        facts = "\n".join(f"- {t['label']}: {t['value']}" for t in terms)
        body = (contract.extracted_text or "")[:8000]
        prompt = (
            "You are contract counsel. Write a single, plain-language paragraph "
            "(3-4 sentences) abstracting the contract below for a busy reviewer: "
            "what it is, who the parties are, the commercial substance, and any "
            "notable term (renewal, termination, liability). No preamble.\n\n"
            f"KEY FACTS:\n{facts}\n\nCONTRACT TEXT:\n{body}"
        )
        try:
            summary = llm_text(db, prompt, system="Reply with the paragraph only.", max_tokens=300).strip()
        except AIUnavailable:
            summary = None
    if not summary:
        summary = _fallback_summary(contract, terms)
    contract.ai_summary = summary
    contract.ai_key_terms = terms
    return {"summary": summary, "key_terms": terms}


def _index_text(contract: Contract) -> str:
    """Text fed to the embedding: the abstract + key facts + a slice of body."""
    parts = [contract.ai_summary or "",
             contract.contract_service or "", contract.service_summary or "",
             contract.signing_entity or contract.vendor_name_raw or "",
             contract.contract_type or "",
             (contract.extracted_text or "")[:4000]]
    return "\n".join(p for p in parts if p)


def index_contract(db, contract: Contract, *, summarize: bool = True) -> None:
    """Compute the abstract (optional) and the embedding, marking it indexed."""
    if summarize:
        build_summary(db, contract)
    contract.embedding = embed(_index_text(contract))
    contract.ai_indexed_at = datetime.now(timezone.utc)


def semantic_search(db, query: str, limit: int = 10, candidates=None) -> list[dict]:
    """Rank indexed contracts by cosine similarity to the query embedding. Only
    contracts with a stored embedding participate; callers pre-filter candidates
    (e.g. by status/permission) via `candidates` (a list of Contract)."""
    qv = embed(query or "")
    rows = candidates
    if rows is None:
        rows = db.query(Contract).filter(Contract.embedding.isnot(None)).all()
    scored = []
    for c in rows:
        if not c.embedding:
            continue
        scored.append((cosine(qv, c.embedding), c))
    scored.sort(key=lambda t: -t[0])
    return [{"contract": c, "score": round(s, 4)} for s, c in scored[:limit]]
