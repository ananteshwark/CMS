"""Multi-factor authentication policy and enrolment (R3).

A stolen password previously yielded the entire contract portfolio in one
request. This is the second factor, and the rules around it that decide whether
it actually protects anything:

*Enrolment is two steps.* A secret is issued, then a code proves the phone
holds it. Turning MFA on at step one would lock out anyone whose enrolment was
interrupted — a closed tab is not an authentication event.

*Requiring it is a role policy, not a per-user flag.* "Every administrator must
have MFA" is the sentence a security review asks for, and it has to keep
applying to the administrator appointed next week.

*Turning it off needs both factors.* Otherwise the disable endpoint is simply a
way to remove the second factor using only the first.
"""
from __future__ import annotations

from datetime import datetime, timezone

from ..models import MfaRecoveryCode, User, UserRole
from . import totp
from .settings_store import get_setting


class MfaError(Exception):
    """Wrong or reused code; the message is safe to show a user."""


def required_roles(db) -> set[UserRole]:
    """Roles whose members must hold a second factor."""
    roles = set()
    for name in (get_setting(db, "mfa_required_roles") or "").split(","):
        name = name.strip().upper()
        if not name:
            continue
        try:
            roles.add(UserRole(name))
        except ValueError:
            continue  # an unknown name must not silently require nothing else
    return roles


def is_required_for(db, user: User) -> bool:
    from ..auth import user_roles

    return bool(user_roles(user) & required_roles(db))


def status(db, user: User) -> dict:
    """What the account holder needs to know about their own second factor."""
    unused = (
        db.query(MfaRecoveryCode)
        .filter(MfaRecoveryCode.user_id == user.id, MfaRecoveryCode.used_at.is_(None))
        .count()
    )
    required = is_required_for(db, user)
    return {
        "enabled": bool(user.mfa_enabled),
        "required": required,
        # The state that matters operationally: policy says this person needs a
        # second factor and they have not set one up yet.
        "enrolment_pending": required and not user.mfa_enabled,
        "confirmed_at": user.mfa_confirmed_at.isoformat() if user.mfa_confirmed_at else None,
        "recovery_codes_remaining": unused,
    }


def begin_enrolment(db, user: User, issuer: str) -> dict:
    """Issue a secret and the URI an authenticator app scans.

    Re-issuing on every call is deliberate: a half-finished enrolment leaves a
    secret nobody holds, and continuing with it would mean a code from an app
    the user already deleted still worked.
    """
    if user.mfa_enabled:
        raise MfaError("Two-factor authentication is already on for this account. "
                       "Turn it off first if you want to set up a new device.")
    secret = totp.generate_secret()
    user.mfa_secret = secret
    user.mfa_last_counter = None
    db.commit()
    return {
        "secret": secret,
        "uri": totp.provisioning_uri(secret, user.email, issuer),
        # Shown alongside the QR so an app that cannot scan (or a desktop
        # authenticator) still has a way in.
        "manual_entry": secret,
    }


def confirm_enrolment(db, user: User, code: str) -> list[str]:
    """Prove the phone holds the secret, switch MFA on, and issue recovery codes.

    The plaintext recovery codes are returned once and never again — they are
    stored hashed, so this return value is the only time they exist in readable
    form. That is the point of them being recovery codes rather than a second
    copy of the secret.
    """
    if not user.mfa_secret:
        raise MfaError("Start the setup again — no pending enrolment was found.")
    if user.mfa_enabled:
        raise MfaError("Two-factor authentication is already on for this account.")
    counter = totp.verify(user.mfa_secret, code)
    if counter is None:
        raise MfaError("That code is not right. Check your authenticator app and try again.")
    user.mfa_enabled = True
    user.mfa_confirmed_at = datetime.now(timezone.utc)
    user.mfa_last_counter = counter
    codes = _issue_recovery_codes(db, user)
    db.commit()
    return codes


def _issue_recovery_codes(db, user: User) -> list[str]:
    db.query(MfaRecoveryCode).filter(MfaRecoveryCode.user_id == user.id).delete(
        synchronize_session=False)
    codes = totp.generate_recovery_codes()
    for code in codes:
        db.add(MfaRecoveryCode(user_id=user.id, code_hash=totp.hash_recovery_code(code)))
    return codes


def regenerate_recovery_codes(db, user: User, code: str) -> list[str]:
    """Replace the set, proving possession first — otherwise a borrowed session
    could mint itself a permanent way back in."""
    check(db, user, code)
    codes = _issue_recovery_codes(db, user)
    db.commit()
    return codes


def check(db, user: User, code: str) -> str:
    """Verify a TOTP code or a recovery code. Returns which was used.

    Raises rather than returning False so a caller cannot forget to look at the
    result — the failure mode of a boolean here is an unguarded endpoint.
    """
    if not user.mfa_enabled or not user.mfa_secret:
        raise MfaError("Two-factor authentication is not set up for this account.")
    cleaned = (code or "").strip()
    if not cleaned:
        raise MfaError("Enter the code from your authenticator app.")

    counter = totp.verify(user.mfa_secret, cleaned, after_counter=user.mfa_last_counter)
    if counter is not None:
        user.mfa_last_counter = counter
        db.commit()
        return "totp"

    # A digits-only string that failed is a wrong (or reused) authenticator
    # code, not a recovery code: saying so is more useful than a generic error,
    # and reveals nothing an attacker does not already know from trying it.
    row = (
        db.query(MfaRecoveryCode)
        .filter(MfaRecoveryCode.user_id == user.id,
                MfaRecoveryCode.code_hash == totp.hash_recovery_code(cleaned),
                MfaRecoveryCode.used_at.is_(None))
        .first()
    )
    if row is not None:
        row.used_at = datetime.now(timezone.utc)
        db.commit()
        return "recovery"

    if cleaned.replace(" ", "").isdigit():
        raise MfaError("That code is not right, or it has already been used. "
                       "Wait for your app to show the next one.")
    raise MfaError("That code is not right. Use a code from your authenticator app, "
                   "or one of your recovery codes.")


def require_step_up(db, user: User, code: str | None, action: str) -> None:
    """Re-prove the second factor before a high-consequence action.

    A session is long-lived and slides, so by the time somebody purges records
    or exports the whole register the password may have been typed hours ago on
    a machine now unattended. Step-up asks again at the moment it matters.

    Silently skipped for a user with no second factor: this is a second lock on
    a door, not a reason to refuse someone who never had a key. What makes it
    bite is the role policy that requires MFA in the first place.
    """
    if not user.mfa_enabled:
        return
    if not code:
        raise MfaError(f"Enter a code from your authenticator app to confirm: {action}.")
    check(db, user, code)


def disable(db, user: User, code: str) -> None:
    """Turn MFA off, proving both factors first.

    The password is checked by the caller; the code is checked here. Skipping
    either would make this endpoint a way to strip the second factor using only
    the first, which is the same as not having one.
    """
    check(db, user, code)
    if is_required_for(db, user):
        raise MfaError("Your role requires two-factor authentication, so it cannot be "
                       "turned off. An administrator can change the policy in Settings.")
    user.mfa_enabled = False
    user.mfa_secret = None
    user.mfa_confirmed_at = None
    user.mfa_last_counter = None
    db.query(MfaRecoveryCode).filter(MfaRecoveryCode.user_id == user.id).delete(
        synchronize_session=False)
    db.commit()


def admin_reset(db, user: User) -> None:
    """Clear a user's second factor, for the phone that is genuinely gone.

    Recorded by the caller in the audit log. This is the account-takeover path
    of last resort, which is why it is an administrator action on somebody
    else's account and never a self-service one.
    """
    user.mfa_enabled = False
    user.mfa_secret = None
    user.mfa_confirmed_at = None
    user.mfa_last_counter = None
    db.query(MfaRecoveryCode).filter(MfaRecoveryCode.user_id == user.id).delete(
        synchronize_session=False)
    db.commit()
