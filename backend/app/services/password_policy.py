"""What counts as an acceptable password, and who decides.

Until this existed the whole policy was ``Field(min_length=8)`` on three
schemas. Eight characters was the only rule, "password" passed it, so did the
person's own name, and an administrator who needed something stronger — because
their auditor asked, or because the deployment sits on a network they do not
control — had nothing to turn.

The rules here are the ones that are worth having:

*Length, and composition if you want it.* Length does most of the work;
character-class requirements are off by default because they mostly teach people
to write ``Password1!``. They are here because some organisations are required
to have them, not because they are a good idea.

*A password may not be one of the obvious ones, or the person's own name or
email.* This catches far more real weakness than any composition rule, costs
nothing, and is on by default. It cannot lock anybody out: it applies when a
password is being set, never when one is being used.

*A new password may not be the old one.* "Change your password" that accepts
the same password back is a no-op wearing the costume of a security control.

**Rotation is deliberately absent.** The obvious next setting is "expire
passwords every 90 days", and it is the one thing here that would make the
system less safe rather than more. Forced rotation drives people to a pattern
they can increment — the same password with a number on the end — which is
weaker than what it replaced and easier to guess once anybody sees one instance
of it. NIST SP 800-63B recommends against it for exactly this reason. If a
password is believed compromised it should be changed *then*, which an
administrator can already do.

**The configured minimum cannot go below the one the system shipped with.** An
administrator can tighten the policy and not loosen it past ``FLOOR``: a
settings screen that lets somebody set the minimum length to 4 is a footgun
handed over with a smile, and the person clicking it is rarely the person who
will answer for it.
"""
from __future__ import annotations

import re

from sqlalchemy.orm import Session

from .settings_store import get_setting

#: The shortest password this system will accept, whatever the setting says.
FLOOR = 8

#: Passwords common enough that trying them is the first thing anybody does.
#: Kept short and embedded on purpose — this install is air-gapped, so a list
#: that has to be downloaded is a list that is never there. Compared
#: case-insensitively and with trailing digits stripped, which is what turns 200
#: entries into most of the ones people actually pick.
COMMON = frozenset("""
password passw0rd pass letmein welcome admin administrator root toor guest
qwerty qwertyuiop asdfgh zxcvbn 123456 1234567 12345678 123456789 1234567890
abc123 abcd1234 iloveyou monkey dragon sunshine princess football baseball
master shadow superman batman trustno1 starwars whatever qazwsx login
changeme default secret temp temporary test testing demo sample
contract contracts company corporate office work india bharat
summer winter spring autumn january february december
"""
.split())

_CLASSES = (
    ("password_require_lower", re.compile(r"[a-z]"), "a lower-case letter"),
    ("password_require_upper", re.compile(r"[A-Z]"), "an upper-case letter"),
    ("password_require_digit", re.compile(r"[0-9]"), "a digit"),
    ("password_require_symbol", re.compile(r"[^A-Za-z0-9]"), "a symbol"),
)


def _flag(db: Session, key: str, default: bool = False) -> bool:
    raw = (get_setting(db, key) or "").strip().lower()
    if raw in ("true", "1", "yes"):
        return True
    if raw in ("false", "0", "no"):
        return False
    return default


def min_length(db: Session) -> int:
    try:
        configured = int((get_setting(db, "password_min_length") or FLOOR))
    except (TypeError, ValueError):
        configured = FLOOR
    # Tighten, never loosen. A settings screen that lets somebody set this to 4
    # is a footgun handed over with a smile.
    return max(FLOOR, min(configured, 128))


def policy(db: Session) -> dict:
    """The rules, in a form a sign-up form can state before anybody types.

    Refusing a password after the fact and only then saying what was wanted is
    the most annoying possible way to enforce a rule, and it teaches people to
    guess.
    """
    return {
        "min_length": min_length(db),
        "require_lower": _flag(db, "password_require_lower"),
        "require_upper": _flag(db, "password_require_upper"),
        "require_digit": _flag(db, "password_require_digit"),
        "require_symbol": _flag(db, "password_require_symbol"),
        "block_common": _flag(db, "password_block_common", default=True),
        "block_reuse": _flag(db, "password_block_reuse", default=True),
    }


def _looks_common(password: str) -> bool:
    bare = password.strip().lower()
    if bare in COMMON:
        return True
    # "password2024", "welcome1" — the same word with a year or a digit on the
    # end is the same password, and is exactly what forced rotation produces.
    stripped = re.sub(r"[0-9!@#$%^&*._-]+$", "", bare)
    return bool(stripped) and stripped in COMMON


def problems(db: Session, password: str, *, name: str | None = None,
             email: str | None = None, current_hash: str | None = None) -> list[str]:
    """Every reason this password is not acceptable, worst first, or an empty list.

    Every reason rather than the first: telling somebody their password is too
    short, watching them fix it, and then telling them it also needs a digit is
    how a form earns its reputation.
    """
    rules = policy(db)
    found: list[str] = []
    password = password or ""

    if len(password) < rules["min_length"]:
        found.append(f"It must be at least {rules['min_length']} characters long.")
    for key, pattern, described in _CLASSES:
        flag = key.replace("password_require_", "require_")
        if rules[flag] and not pattern.search(password):
            found.append(f"It must contain {described}.")

    if rules["block_common"]:
        if _looks_common(password):
            found.append("That is one of the most commonly used passwords. "
                         "Please choose something else.")
        else:
            bare = password.strip().lower()
            own = {(email or "").split("@")[0].lower(), (name or "").lower()}
            # A password containing your own name or the part of your address
            # before the @ is the first thing anybody who knows you would try.
            if any(part and len(part) >= 4 and part in bare for part in own):
                found.append("It must not contain your own name or email address.")

    if rules["block_reuse"] and current_hash:
        from ..auth import verify_password
        try:
            if verify_password(password, current_hash):
                found.append("It must be different from your current password.")
        except (ValueError, TypeError):
            pass          # an unreadable stored hash is not the user's problem
    return found


def describe(db: Session) -> str:
    """One sentence stating the rules, for a form and for an error message."""
    rules = policy(db)
    parts = [f"at least {rules['min_length']} characters"]
    wanted = [described for key, _pattern, described in _CLASSES
              if rules[key.replace("password_require_", "require_")]]
    if wanted:
        parts.append("including " + ", ".join(wanted))
    if rules["block_common"]:
        parts.append("and not a commonly used password or your own name")
    return "Passwords must be " + ", ".join(parts) + "."
