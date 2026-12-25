"""The Content-Security-Policy is written down in three places.

frontend/vite.config.js is the one the browser specs prove the app works under.
setup-https.sh is the one production actually serves. They drifted: the script
lacked blob:, every spec stayed green, and installing a certificate stopped
contract documents from opening on the live box.
"""
import re
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]


def _directives(policy: str) -> dict[str, frozenset[str]]:
    parts = (d.split() for d in policy.split(";") if d.strip())
    return {name: frozenset(values) for name, *values in parts}


def _tested_policy() -> dict[str, frozenset[str]]:
    source = (REPO / "frontend/vite.config.js").read_text(encoding="utf-8")
    block = re.search(r"const CSP = \[(.*?)\]\.join", source, re.S).group(1)
    return _directives(";".join(re.findall(r'"([^"]+)"', block)))


def test_the_tested_policy_was_read():
    """Guards the parser: two empty dicts would also be equal."""
    assert "blob:" in _tested_policy()["frame-src"]


@pytest.mark.parametrize("path", ["setup-https.sh", "docs/DEPLOYMENT.md"])
def test_every_served_policy_is_the_tested_one(path):
    served = re.findall(r'add_header Content-Security-Policy "([^"]+)"',
                        (REPO / path).read_text(encoding="utf-8"))
    assert served, f"{path} no longer sets a policy"
    for policy in served:
        assert _directives(policy) == _tested_policy()
