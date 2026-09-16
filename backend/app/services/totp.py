"""Time-based one-time passwords, RFC 6238 (R3).

Written against the RFC rather than pulled in as a dependency. TOTP is HMAC
over a time counter and about forty lines of standard library; a dependency
here would have to be present in the wheelhouse of every air-gapped install,
and the whole point of this feature is that it works with no network at all.
The RFC's own test vectors are in the test suite, which is the reason writing
it is safe: the specification ships with the answers.

Two things beyond the bare algorithm matter, and both are about what happens
after a code is correct rather than whether it is:

*Drift.* Phone clocks are wrong. A window of one step either side accepts a
code up to thirty seconds stale, which is the usual trade and keeps support
calls down without meaningfully widening the guessing space.

*Replay.* A correct code stays correct for its whole step, so anyone who reads
it over a shoulder — or off a proxy log — can use it again within the minute.
`verify` therefore reports which counter matched, and the caller records it:
a counter at or below the last accepted one is refused even though the code
itself is valid.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
import struct
import time
from urllib.parse import quote

# RFC 6238 defaults. Not configurable: every authenticator app assumes them,
# and a site that changed the step would find its users' codes simply wrong.
DIGITS = 6
STEP_SECONDS = 30

# Steps of clock drift tolerated either side of now.
DEFAULT_DRIFT = 1

# 160 bits, the SHA-1 block size and what RFC 4226 §4 R6 recommends.
SECRET_BYTES = 20


def generate_secret() -> str:
    """A fresh base32 secret, in the form an authenticator app expects."""
    return base64.b32encode(secrets.token_bytes(SECRET_BYTES)).decode("ascii").rstrip("=")


def _decode_secret(secret: str) -> bytes:
    # Authenticator apps show secrets unpadded and in groups; users retype them
    # with spaces and in whatever case they feel like. Accept all of that.
    cleaned = (secret or "").strip().replace(" ", "").replace("-", "").upper()
    padding = "=" * (-len(cleaned) % 8)
    return base64.b32decode(cleaned + padding, casefold=True)


def code_at(secret: str, counter: int) -> str:
    """The code for a given time step. RFC 4226 §5.3 dynamic truncation."""
    digest = hmac.new(_decode_secret(secret), struct.pack(">Q", counter), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    truncated = struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return str(truncated % (10 ** DIGITS)).zfill(DIGITS)


def counter_at(when: float | None = None) -> int:
    return int((time.time() if when is None else when) // STEP_SECONDS)


def verify(secret: str, code: str, *, drift: int = DEFAULT_DRIFT,
           after_counter: int | None = None, when: float | None = None) -> int | None:
    """The counter a correct code belongs to, or None.

    Returning the counter rather than a boolean is what makes replay
    detectable: the caller stores it and passes it back as `after_counter`, and
    a code from that step or earlier is refused however valid it is.
    """
    digits = "".join(ch for ch in (code or "") if ch.isdigit())
    if len(digits) != DIGITS:
        return None
    now = counter_at(when)
    for offset in range(-drift, drift + 1):
        candidate = now + offset
        if after_counter is not None and candidate <= after_counter:
            continue
        # compare_digest, not ==: string comparison returns early on the first
        # differing character, which leaks how much of a guess was right.
        if hmac.compare_digest(code_at(secret, candidate), digits):
            return candidate
    return None


def provisioning_uri(secret: str, account: str, issuer: str) -> str:
    """The otpauth:// URI an authenticator app reads from a QR code.

    The issuer appears twice by design — as a label prefix and as a parameter.
    Older apps read only the prefix, newer ones only the parameter, and an app
    that gets neither files the account under a blank name.
    """
    label = quote(f"{issuer}:{account}", safe="")
    return (f"otpauth://totp/{label}"
            f"?secret={secret}&issuer={quote(issuer, safe='')}"
            f"&algorithm=SHA1&digits={DIGITS}&period={STEP_SECONDS}")


# ---------------------------------------------------------------------------
# Recovery codes
# ---------------------------------------------------------------------------

RECOVERY_CODE_COUNT = 10
_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"   # no 0/O/1/I/L — these get read aloud


def generate_recovery_codes(count: int = RECOVERY_CODE_COUNT) -> list[str]:
    """Single-use codes for the phone that is lost, broken or reset.

    Without these, losing a phone means an administrator has to turn MFA off
    for that account — which is a support burden and, worse, a routine everyone
    learns, so it becomes the easiest way to attack the account.
    """
    codes = []
    for _ in range(count):
        raw = "".join(secrets.choice(_ALPHABET) for _ in range(10))
        codes.append(f"{raw[:5]}-{raw[5:]}")
    return codes


def hash_recovery_code(code: str) -> str:
    """Stored hashed, like a password: a recovery code *is* a password.

    SHA-256 rather than PBKDF2 because these are 50 bits of full-entropy random
    rather than something a person chose — there is no dictionary to run, and
    the slow hash would only cost verification time.
    """
    normalized = (code or "").strip().upper().replace("-", "").replace(" ", "")
    return hashlib.sha256(normalized.encode()).hexdigest()
