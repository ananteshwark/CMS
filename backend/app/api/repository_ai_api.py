"""Repository-scale AI endpoints (G6): per-contract abstract, a rebuild-index
job, semantic search, and contract Q&A. Router mounted under /repo-ai plus a
couple of contract-scoped routes registered on the contracts router."""
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..audit import log_action
from ..auth import require_admin, require_validator, require_viewer
from ..database import get_db
from ..models import Contract, ContractStatus, User
from ..serializers import contract_out

router = APIRouter(prefix="/repo-ai", tags=["repo-ai"])


class AskRequest(BaseModel):
    question: str
    limit: int = 6


@router.post("/contracts/{sr_no}/summarize")
def summarize_contract(sr_no: int, db: Session = Depends(get_db),
                       user: User = Depends(require_validator)):
    """(Re)generate the AI abstract + key-terms card and refresh the embedding."""
    from ..services.contract_ai import index_contract
    c = db.get(Contract, sr_no)
    if c is None or c.deleted_at is not None:
        raise HTTPException(404, "Contract not found")
    index_contract(db, c)
    log_action(db, "contract", sr_no, "AI_SUMMARY", user_id=user.id)
    db.commit()
    return {"summary": c.ai_summary, "key_terms": c.ai_key_terms or [],
            "ai_indexed_at": c.ai_indexed_at.isoformat() if c.ai_indexed_at else None}


@router.post("/reindex")
def reindex(summarize: bool = True, limit: int = 500, db: Session = Depends(get_db),
            user: User = Depends(require_admin)):
    """Build/refresh the abstract + embedding for validated contracts that need
    it. Bounded per call (resumable) so a large repository can be indexed in
    batches. summarize=false only (re)computes embeddings."""
    from ..services.contract_ai import index_contract
    q = (
        db.query(Contract)
        .filter(Contract.status == ContractStatus.VALIDATED, Contract.deleted_at.is_(None))
        .filter(Contract.ai_indexed_at.is_(None))
        .order_by(Contract.sr_no)
        .limit(min(limit, 1000))
    )
    rows = q.all()
    for c in rows:
        index_contract(db, c, summarize=summarize)
    remaining = (
        db.query(Contract)
        .filter(Contract.status == ContractStatus.VALIDATED, Contract.deleted_at.is_(None),
                Contract.ai_indexed_at.is_(None))
        .count()
    ) - len(rows)
    log_action(db, "contract", 0, "AI_REINDEX", user_id=user.id, new_value=f"{len(rows)} indexed")
    db.commit()
    return {"indexed": len(rows), "remaining": max(0, remaining)}


@router.get("/search")
def semantic_search(q: str, limit: int = 10, db: Session = Depends(get_db),
                    _: User = Depends(require_viewer)):
    """Hybrid keyword + vector search over validated contracts. Keyword hits (on
    the extracted text / summary) are unioned with the top vector matches and
    ranked by a blended score, so exact terms and semantic matches both surface."""
    from ..services.contract_ai import semantic_search as vsearch
    query = (q or "").strip()
    if not query:
        return {"results": []}
    base = (
        db.query(Contract)
        .filter(Contract.status == ContractStatus.VALIDATED, Contract.deleted_at.is_(None))
    )
    indexed = base.filter(Contract.embedding.isnot(None)).all()
    vec = {r["contract"].sr_no: r["score"] for r in vsearch(db, query, limit=limit * 3, candidates=indexed)}

    like = f"%{query}%"
    kw_rows = base.filter(
        (Contract.extracted_text.ilike(like)) | (Contract.ai_summary.ilike(like))
        | (Contract.contract_service.ilike(like)) | (Contract.signing_entity.ilike(like))
    ).limit(limit * 3).all()
    kw_ids = {c.sr_no for c in kw_rows}

    by_id = {c.sr_no: c for c in indexed}
    for c in kw_rows:
        by_id.setdefault(c.sr_no, c)

    blended = []
    for sr, c in by_id.items():
        v = vec.get(sr, 0.0)
        score = 0.7 * v + (0.3 if sr in kw_ids else 0.0)
        if score <= 0:
            continue
        blended.append((score, v, sr in kw_ids, c))
    blended.sort(key=lambda t: -t[0])
    results = [{
        "sr_no": c.sr_no, "score": round(score, 4), "vector_score": round(v, 4),
        "keyword_hit": kw, "summary": c.ai_summary,
        "vendor_name": c.signing_entity or c.vendor_name_raw,
        "contract_type": c.contract_type, "contract_service": c.contract_service,
    } for score, v, kw, c in blended[:limit]]
    return {"results": results, "indexed_count": len(indexed)}


@router.post("/ask")
def ask_contracts(payload: AskRequest, db: Session = Depends(get_db),
                  user: User = Depends(require_viewer)):
    """Answer a natural-language question over the repository (RAG): retrieve the
    most relevant contracts, then answer with the configured model, citing the
    contracts used. With AI off, returns the retrieved passages as the answer so
    the feature still helps offline."""
    from ..services.ai_client import AIUnavailable, ai_enabled, llm_text
    from ..services.contract_ai import semantic_search as vsearch
    question = (payload.question or "").strip()
    if not question:
        raise HTTPException(400, "Ask a question")
    indexed = (
        db.query(Contract)
        .filter(Contract.status == ContractStatus.VALIDATED, Contract.deleted_at.is_(None),
                Contract.embedding.isnot(None))
        .all()
    )
    hits = vsearch(db, question, limit=min(payload.limit, 10), candidates=indexed)
    citations = [{
        "sr_no": h["contract"].sr_no, "score": h["score"],
        "vendor_name": h["contract"].signing_entity or h["contract"].vendor_name_raw,
        "summary": h["contract"].ai_summary,
    } for h in hits]

    if not hits:
        return {"answer": "No indexed contracts matched that question. Try re-indexing the repository.",
                "citations": [], "ai": False}

    if ai_enabled(db):
        context = "\n\n".join(
            f"[Contract #{h['contract'].sr_no} — {h['contract'].signing_entity or h['contract'].vendor_name_raw or 'unknown'}]\n"
            f"{h['contract'].ai_summary or ''}\n{(h['contract'].extracted_text or '')[:2500]}"
            for h in hits
        )
        prompt = (
            "Answer the question using ONLY the contract excerpts below. Cite the "
            "contract numbers you rely on like [#123]. If the answer isn't in the "
            "excerpts, say so.\n\n"
            f"QUESTION: {question}\n\nCONTRACTS:\n{context}"
        )
        try:
            answer = llm_text(db, prompt, system="You are a contracts analyst. Cite sources as [#n].",
                              max_tokens=600).strip()
            log_action(db, "contract", 0, "AI_ASK", user_id=user.id, new_value=question[:200])
            db.commit()
            return {"answer": answer, "citations": citations, "ai": True}
        except AIUnavailable:
            pass
    # Offline fallback: hand back the most relevant summaries.
    lines = [f"[#{c['sr_no']}] {c['vendor_name'] or 'Contract'}: {c['summary'] or '(no summary)'}"
             for c in citations]
    return {"answer": "AI is not configured, so here are the most relevant contracts:\n\n" + "\n\n".join(lines),
            "citations": citations, "ai": False}
