"""The Word task pane: pairing, its own credential, and the manifest.

An Office add-in is a web page loaded into a webview inside Word. Three things
about that shape decide everything here.

**It has no session.** The webview does not share the browser's cookies, so
the task pane cannot ride the signed-in session. Asking somebody to type their
password into a pane inside Word teaches precisely the habit that phishing
depends on, and handing it an organisation-level API token would let one
person's copy of Word read the whole register. So the person signs in to the
CMS in the ordinary way, asks for a six-character code, and types that code
into the pane once. The pane trades it for a credential of its own that acts
as that person and sees exactly what they see.

**It is offline.** Office.js normally comes from Microsoft's CDN, which an
air-gapped install cannot reach, so the library is vendored and served from
this server along with the pane itself. The manifest is generated here too,
because it has to carry this install's own base URL — a manifest with somebody
else's hostname in it is the single most common reason a sideloaded add-in
shows a blank pane.

**It is sideloaded.** There is no Office Store in an air-gapped network. The
manifest goes in a shared folder that Word is told to trust, which is a
supported path and is documented in `docs/WORD_ADDIN.md`.
"""
import hashlib
import logging
import secrets
from datetime import datetime, timedelta, timezone

from sqlalchemy.orm import Session

from ..config import settings
from ..models import AddinPairing, AddinToken, User

log = logging.getLogger(__name__)

# Long enough to type from another screen, short enough to be worth nothing by
# the time somebody finds it on a sticky note.
PAIRING_TTL = timedelta(minutes=10)
# No vowels and no 0/O/1/I/5/S: this gets read off one screen and typed into
# another, and every pair below is one somebody will transcribe wrongly.
PAIRING_ALPHABET = "23467989ACDEFGHJKLMNPQRTUVWXYZ"
PAIRING_LENGTH = 6

TOKEN_PREFIX = "cmswa_"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _aware(value: datetime | None) -> datetime | None:
    """SQLite hands back naive datetimes where Postgres gives aware ones.

    Comparing a naive one to `_now()` raises, and the comparison here decides
    whether a credential has expired — so it fails closed in the worst place.
    """
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def start_pairing(db: Session, user: User) -> dict:
    """Issue a pairing code for this person, invalidating any earlier one.

    One outstanding code at a time: two live codes means a person who asked
    twice cannot tell which of them is the one they should be typing.
    """
    db.query(AddinPairing).filter(
        AddinPairing.user_id == user.id,
        AddinPairing.claimed_at.is_(None),
    ).delete(synchronize_session=False)

    code = "".join(secrets.choice(PAIRING_ALPHABET) for _ in range(PAIRING_LENGTH))
    db.add(AddinPairing(
        code_hash=_hash(code),
        user_id=user.id,
        expires_at=_now() + PAIRING_TTL,
    ))
    db.commit()
    # Returned once and never stored in the clear.
    return {"code": code, "expires_in_seconds": int(PAIRING_TTL.total_seconds())}


def claim_pairing(db: Session, code: str, label: str) -> str | None:
    """Trade a pairing code for the task pane's own credential.

    Returns the raw token once, or None if the code is unknown, expired or
    already spent — deliberately one answer for all three, so this cannot be
    used to find out which codes exist.
    """
    code = (code or "").strip().upper()
    if not code:
        return None
    pairing = (
        db.query(AddinPairing)
        .filter(AddinPairing.code_hash == _hash(code))
        .filter(AddinPairing.claimed_at.is_(None))
        .first()
    )
    if pairing is None or _aware(pairing.expires_at) < _now():
        return None

    user = db.get(User, pairing.user_id)
    if user is None or not user.is_active or user.deleted_at is not None:
        return None

    raw = TOKEN_PREFIX + secrets.token_hex(24)
    pairing.claimed_at = _now()
    db.add(AddinToken(
        user_id=user.id,
        label=(label or "Word").strip()[:200],
        prefix=raw[:12],
        token_hash=_hash(raw),
    ))
    db.commit()
    return raw


def user_for_token(db: Session, raw: str | None) -> User | None:
    """The person a task-pane credential belongs to, or None.

    Records `last_used_at` so the device list can say "this one has not been
    used since March", which is how somebody decides what to revoke.
    """
    if not raw or not raw.startswith(TOKEN_PREFIX):
        return None
    token = (
        db.query(AddinToken)
        .filter(AddinToken.token_hash == _hash(raw))
        .filter(AddinToken.revoked_at.is_(None))
        .first()
    )
    if token is None:
        return None
    user = db.get(User, token.user_id)
    if user is None or not user.is_active or user.deleted_at is not None:
        return None
    token.last_used_at = _now()
    db.commit()
    return user


def list_devices(db: Session, user: User) -> list[dict]:
    rows = (
        db.query(AddinToken)
        .filter(AddinToken.user_id == user.id)
        .filter(AddinToken.revoked_at.is_(None))
        .order_by(AddinToken.created_at.desc())
        .all()
    )
    return [{
        "id": r.id,
        "label": r.label,
        "prefix": r.prefix,
        "created_at": r.created_at.isoformat() if r.created_at else None,
        "last_used_at": r.last_used_at.isoformat() if r.last_used_at else None,
    } for r in rows]


def revoke(db: Session, user: User, token_id: int) -> bool:
    """Revoke one of *this* person's devices.

    Scoped to the caller on purpose: revocation is for "my laptop was taken",
    and one person should not be able to unpair another's Word by guessing an
    id.
    """
    token = (
        db.query(AddinToken)
        .filter(AddinToken.id == token_id)
        .filter(AddinToken.user_id == user.id)
        .filter(AddinToken.revoked_at.is_(None))
        .first()
    )
    if token is None:
        return False
    token.revoked_at = _now()
    db.commit()
    return True


def purge_expired(db: Session) -> int:
    """Drop pairing codes nobody claimed. Spent ones are kept as a record."""
    n = (
        db.query(AddinPairing)
        .filter(AddinPairing.claimed_at.is_(None))
        .filter(AddinPairing.expires_at < _now())
        .delete(synchronize_session=False)
    )
    db.commit()
    return n


def base_url() -> str:
    return settings.APP_BASE_URL.rstrip("/")


# The add-in's identity in Word. Fixed, because changing it makes every
# already-installed copy a different add-in.
ADDIN_ID = "8b6f6d24-0a1a-4f0b-9f4e-2f4c1a7e51cc"


def manifest_xml() -> str:
    """The manifest Word reads, carrying this install's own base URL.

    Generated rather than shipped as a file: the URLs in it must match the
    server the add-in will actually talk to, and a manifest with the wrong
    host in it fails as a blank pane with nothing in any log to explain it.
    """
    url = base_url()
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<OfficeApp xmlns="http://schemas.microsoft.com/office/appforoffice/1.1"
           xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
           xmlns:bt="http://schemas.microsoft.com/office/officeappbasictypes/1.0"
           xmlns:ov="http://schemas.microsoft.com/office/taskpaneappversionoverrides"
           xsi:type="TaskPaneApp">
  <Id>{ADDIN_ID}</Id>
  <Version>1.0.0.0</Version>
  <ProviderName>Contract Management System</ProviderName>
  <DefaultLocale>en-US</DefaultLocale>
  <DisplayName DefaultValue="Contract Management System"/>
  <Description DefaultValue="Draft and revise contracts against the CMS register without leaving Word."/>
  <IconUrl DefaultValue="{url}/api/addin/icon-32.png"/>
  <HighResolutionIconUrl DefaultValue="{url}/api/addin/icon-80.png"/>
  <SupportUrl DefaultValue="{url}/"/>
  <AppDomains>
    <AppDomain>{url}</AppDomain>
  </AppDomains>
  <Hosts>
    <Host Name="Document"/>
  </Hosts>
  <Requirements>
    <Sets DefaultMinVersion="1.1">
      <Set Name="WordApi" MinVersion="1.1"/>
    </Sets>
  </Requirements>
  <DefaultSettings>
    <SourceLocation DefaultValue="{url}/api/addin/taskpane.html"/>
  </DefaultSettings>
  <Permissions>ReadWriteDocument</Permissions>
</OfficeApp>
"""
