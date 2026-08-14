"""AI run recording and human-verdict capture (I1), plus the confidence and
abstention rules (I4).

Every AI-backed feature records what it produced and under which model/prompt.
The value is not the log — it is the `outcome` column: whether a human accepted,
edited or rejected the output. That is the only trustworthy measure of whether
the AI is actually helping, and the thing an auditor asks for.
"""
from __future__ import annotations

import hashlib
import logging
import time
from contextlib import contextmanager
from datetime import datetime, timezone

from sqlalchemy.orm import Session

from ..models import AiRun

log = logging.getLogger(__name__)

# Retrieval below this similarity is too weak to answer from — say so instead of
# guessing (I4). Calibrated against measured behaviour of the concept embedding:
# unrelated text tops out around 0.17, genuine matches run 0.29 and above.
ABSTAIN_BELOW = 0.22

# An absolute floor alone is not enough: the more documents in the corpus, the
# more chances one scores highly by luck. So the best hit must also stand out
# from the rest of the retrieved set, not merely clear the floor.
STANDOUT_RATIO = 1.35


def input_hash(*parts: object) -> str:
    joined = "␟".join("" if p is None else str(p) for p in parts)
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()


def _model_info(db: Session) -> tuple[str | None, str | None]:
    try:
        from .ai_client import _resolve
        provider, _key, model, _base = _resolve(db)
        return provider, model
    except Exception:
        return None, None


@contextmanager
def record(db: Session, feature: str, *, entity_type: str | None = None,
           entity_id: int | None = None, user_id: int | None = None,
           prompt_version: str | None = None, inputs: object = None):
    """Wrap an AI call so the run is recorded whether it succeeds, falls back or
    fails. Yields a mutable dict the caller fills in:

        with record(db, "summary", entity_id=c.sr_no) as run:
            run["output"] = text
            run["ai_used"] = True
    """
    provider, model = _model_info(db)
    started = time.perf_counter()
    run: dict = {"output": None, "ai_used": False, "confidence": None,
                 "verified": None, "tokens_in": None, "tokens_out": None}
    try:
        yield run
    finally:
        try:
            entry = AiRun(
                feature=feature, entity_type=entity_type, entity_id=entity_id,
                provider=provider, model=model, prompt_version=prompt_version,
                ai_used=bool(run.get("ai_used")),
                input_hash=input_hash(inputs) if inputs is not None else None,
                output=(str(run.get("output"))[:8000] if run.get("output") is not None else None),
                tokens_in=run.get("tokens_in"), tokens_out=run.get("tokens_out"),
                latency_ms=int((time.perf_counter() - started) * 1000),
                confidence=run.get("confidence"), verified=run.get("verified"),
                user_id=user_id,
            )
            db.add(entry)
            db.flush()
            run["id"] = entry.id
        except Exception:  # auditing must never break the feature it observes
            log.exception("Failed to record AI run for %s", feature)


def set_outcome(db: Session, run_id: int, outcome: str, user_id: int | None,
                note: str | None = None) -> AiRun | None:
    """Record what the human did with an AI output."""
    if outcome not in ("accepted", "rejected", "edited"):
        raise ValueError("outcome must be accepted, rejected or edited")
    entry = db.get(AiRun, run_id)
    if entry is None:
        return None
    entry.outcome = outcome
    entry.outcome_by_id = user_id
    entry.outcome_at = datetime.now(timezone.utc)
    entry.outcome_note = note
    return entry


def should_abstain(scores: list[float]) -> bool:
    """Whether retrieval is too weak to answer from (I4).

    Two conditions, because either alone is fooled:
      * the best match must clear the noise floor; and
      * with several candidates, the best must stand clear of the pack — a flat
        spread of mediocre scores means nothing actually matched, however many
        documents came back.

    Better to say "I don't have this" than to narrate confidently from unrelated
    documents, which is exactly what a plausible-sounding wrong answer looks like.
    """
    if not scores:
        return True
    ranked = sorted((s for s in scores if s is not None), reverse=True)
    if not ranked:
        return True
    best = ranked[0]
    if best < ABSTAIN_BELOW:
        return True
    if len(ranked) >= 3:
        rest = ranked[1:]
        median = sorted(rest)[len(rest) // 2]
        if median > 0 and best < median * STANDOUT_RATIO:
            return True
    return False


def acceptance_stats(db: Session, feature: str | None = None) -> dict:
    """How often humans keep what the AI produced — the honest quality signal."""
    q = db.query(AiRun)
    if feature:
        q = q.filter(AiRun.feature == feature)
    rows = q.all()
    judged = [r for r in rows if r.outcome]
    by_feature: dict[str, dict] = {}
    for r in rows:
        f = by_feature.setdefault(r.feature, {"runs": 0, "ai_used": 0, "accepted": 0,
                                              "edited": 0, "rejected": 0, "judged": 0})
        f["runs"] += 1
        if r.ai_used:
            f["ai_used"] += 1
        if r.outcome:
            f["judged"] += 1
            f[r.outcome] = f.get(r.outcome, 0) + 1
    return {
        "total_runs": len(rows),
        "judged": len(judged),
        "acceptance_rate": (round(sum(1 for r in judged if r.outcome == "accepted") / len(judged), 3)
                            if judged else None),
        "by_feature": [{"feature": k, **v} for k, v in sorted(by_feature.items())],
    }
