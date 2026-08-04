"""Lightweight text embeddings with an offline fallback.

Clause clustering (2.1) prefers real vector similarity. On an air-gapped
deployment there is no embedding service, so this module computes a deterministic
character-n-gram hashing vector (the "hashing trick"): every 3-gram is hashed
into a fixed-dimension vector and the result is L2-normalized. Cosine similarity
over these vectors clusters near-duplicate wording well without any dependency or
network call. If a provider embeddings endpoint is wired in later, `embed` can be
swapped to use it while keeping this as the fallback.
"""
from __future__ import annotations

import hashlib
import math
import re

DIM = 256


def _tokens(text: str) -> list[str]:
    norm = re.sub(r"\s+", " ", (text or "").lower()).strip()
    # word tokens plus character 3-grams for robustness to small edits
    words = re.findall(r"[a-z0-9]+", norm)
    grams = [norm[i:i + 3] for i in range(max(0, len(norm) - 2))]
    return words + grams


def embed(text: str) -> list[float]:
    vec = [0.0] * DIM
    for tok in _tokens(text):
        h = int(hashlib.md5(tok.encode("utf-8")).hexdigest(), 16)
        idx = h % DIM
        sign = 1.0 if (h >> 8) & 1 else -1.0
        vec[idx] += sign
    norm = math.sqrt(sum(v * v for v in vec))
    if norm == 0:
        return vec
    return [v / norm for v in vec]


def cosine(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


def cluster(items: list[tuple[int, str]], threshold: float = 0.82) -> list[list[int]]:
    """Greedy clustering of (id, text) by cosine similarity. Returns lists of ids;
    singletons are omitted by the caller if desired."""
    vectors = {i: embed(t) for i, t in items}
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
