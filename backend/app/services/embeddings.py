"""Text embeddings with pluggable providers (G1).

Three providers, chosen by the ``embedding_provider`` setting:

``concept`` (default)
    Domain-aware: maps contract wording onto canonical concept tokens via
    ``legal_lexicon`` before hashing, so paraphrases converge. Pure Python, no
    dependencies — the air-gapped default.
``hashing``
    The original character-n-gram hashing vector. Kept for compatibility and as
    the last-resort fallback; it cannot match a paraphrase.
``sentence_transformers``
    A real neural encoder, when the site can afford the dependency and has the
    model on disk. Falls back to ``concept`` if unavailable.

Vectors carry a ``version`` so a provider change can be detected and the index
rebuilt rather than silently mixing incompatible spaces.
"""
from __future__ import annotations

import hashlib
import logging
import math
import re

log = logging.getLogger(__name__)

DIM = 256

# Bump when a provider's output space changes so stale vectors are re-indexed.
EMBEDDING_VERSIONS = {"hashing": 1, "concept": 2, "sentence_transformers": 3}

_st_model = None
_st_failed = False


def _tokens_hashing(text: str) -> list[str]:
    norm = re.sub(r"\s+", " ", (text or "").lower()).strip()
    words = re.findall(r"[a-z0-9]+", norm)
    grams = [norm[i:i + 3] for i in range(max(0, len(norm) - 2))]
    return words + grams


def _hash_tokens(tokens: list[str], dim: int = DIM) -> list[float]:
    vec = [0.0] * dim
    for tok in tokens:
        h = int(hashlib.md5(tok.encode("utf-8")).hexdigest(), 16)
        idx = h % dim
        sign = 1.0 if (h >> 8) & 1 else -1.0
        vec[idx] += sign
    norm = math.sqrt(sum(v * v for v in vec))
    if norm == 0:
        return vec
    return [v / norm for v in vec]


def embed_hashing(text: str) -> list[float]:
    return _hash_tokens(_tokens_hashing(text))


def embed_concept(text: str) -> list[float]:
    """Concept-expanded embedding: domain phrases become shared tokens, so
    "shall indemnify" and "will hold harmless" land close together."""
    from .legal_lexicon import expand
    tokens = expand(text)
    if not tokens:
        return [0.0] * DIM
    # Character trigrams of the normalized text keep some lexical signal so
    # near-identical wording still scores highest of all.
    from .legal_lexicon import normalize
    norm = normalize(text)
    grams = [norm[i:i + 3] for i in range(max(0, len(norm) - 2))]
    return _hash_tokens(tokens + grams)


def _load_sentence_transformer(model_name: str):
    global _st_model, _st_failed
    if _st_model is not None or _st_failed:
        return _st_model
    try:
        from sentence_transformers import SentenceTransformer
        _st_model = SentenceTransformer(model_name)
    except Exception:
        log.warning("sentence-transformers unavailable; falling back to the concept provider")
        _st_failed = True
        _st_model = None
    return _st_model


def embed_sentence_transformer(text: str, model_name: str) -> list[float] | None:
    model = _load_sentence_transformer(model_name)
    if model is None:
        return None
    try:
        vec = model.encode(text or "", normalize_embeddings=True)
        return [float(x) for x in vec]
    except Exception:
        log.exception("sentence-transformer encode failed")
        return None


def active_provider(db=None) -> str:
    if db is None:
        return "concept"
    try:
        from .settings_store import get_setting
        return (get_setting(db, "embedding_provider") or "concept").strip() or "concept"
    except Exception:
        return "concept"


def embedding_version(db=None) -> int:
    return EMBEDDING_VERSIONS.get(active_provider(db), 0)


def embed(text: str, db=None) -> list[float]:
    """Embed with the configured provider. `db` is optional so the function stays
    usable from contexts without a session (tests, offline tools)."""
    provider = active_provider(db)
    if provider == "hashing":
        return embed_hashing(text)
    if provider == "sentence_transformers":
        from .settings_store import get_setting
        name = (get_setting(db, "embedding_model") if db else "") or "all-MiniLM-L6-v2"
        vec = embed_sentence_transformer(text, name)
        if vec is not None:
            return vec
        # fall through to the concept provider rather than returning nothing
    return embed_concept(text)


def cosine(a: list[float], b: list[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    return sum(x * y for x, y in zip(a, b))


def cluster(items: list[tuple[int, str]], threshold: float = 0.82) -> list[list[int]]:
    """Greedy clustering of (id, text) by cosine similarity. Returns lists of ids;
    singletons are omitted by the caller if desired."""
    vectors = {i: embed_hashing(t) for i, t in items}
    ids = [i for i, _ in items]
    assigned: set[int] = set()
    clusters: list[list[int]] = []
    for i in ids:
        if i in assigned:
            continue
        group = [i]
        assigned.add(i)
        for j in ids:
            if j in assigned:
                continue
            if cosine(vectors[i], vectors[j]) >= threshold:
                group.append(j)
                assigned.add(j)
        clusters.append(group)
    return clusters
