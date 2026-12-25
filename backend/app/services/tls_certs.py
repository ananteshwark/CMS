"""Uploading a TLS certificate through the admin screen.

The certificate was installed by copying three files onto the box and running
setup-https.sh over SSH. That is fine for somebody who has a shell there and
knows which of the four files the CA emailed is which — and it is the step this
project has got wrong twice: installing the leaf without its intermediate, and
pairing a leaf with an intermediate from a different generation of the same CA.
Both produce a site that works in a browser and fails in Java, curl and older
mobiles, which is the hardest kind of broken to notice.

So this does the checking, where the checks can be shown to the person doing it
rather than scrolled past in a terminal.

**What it does not do is install anything.** The backend runs as `cms`. It
cannot write to /etc/nginx/ssl and it cannot reload nginx, and it should not be
able to: a web application that can replace the TLS certificate of the host it
runs on is a web application whose worst day is much worse. Upload validates and
stages; applying is a privileged step somebody takes deliberately, and the
screen says so and prints the command.

That split is the design, not a limitation to work around later. The valuable
half is the validation and the visibility — knowing what is being served and
when it expires, which nothing here could answer before.

Two consequences worth stating:

*The key is written 0600 and never read back.* No endpoint returns key material,
the staged key is not served, and nothing logs it. The only thing recorded about
it is whether it matches the certificate.

*A staged certificate is not a live one.* The screen distinguishes what nginx is
serving now from what is waiting to be applied, because conflating them is how
somebody concludes a renewal is done when it has not been installed.
"""
from __future__ import annotations

import logging
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from ..config import settings

log = logging.getLogger(__name__)

#: Where uploads are staged. Not /etc/nginx/ssl: the app cannot write there, and
#: should not be able to.
STAGING = Path(settings.TLS_STAGING_DIR)

#: What nginx is actually serving, per setup-https.sh.
LIVE_FULLCHAIN = Path("/etc/nginx/ssl/vendorcontracts.fullchain.crt")
#: Where to ask nginx itself, when that file is not readable. DOMAIN in
#: setup-https.sh.
LIVE_ADDRESS = "127.0.0.1:443"
LIVE_HOST = "vendorcontracts.ikshealth.com"

#: The command the screen prints, and the whole of the privileged half.
#:
#: It used to name setup-https.sh under /opt/cms/app, which deploy.sh does not
#: install there — so the screen asked for a path that did not exist. What does
#: exist on a box kept up to date from the repository is the checkout, and
#: update-from-repo.sh --certs-only reads this directory out of the deployed
#: .env, checks the upload against what nginx already serves, installs it
#: through setup-https.sh and then clears the staging directory. The direct
#: setup-https.sh form still works and is in docs/DEPLOYMENT.md, which is why
#: the staged paths are reported alongside this.
APPLY_COMMAND = "sudo bash /opt/cms/src/update-from-repo.sh --certs-only"

CERT_EXTS = {".crt", ".pem", ".cer", ".ca-bundle"}
KEY_EXTS = {".key", ".pem", ".txt"}
MAX_BYTES = 128 * 1024          # a certificate is a few KB; a chain a few more


class CertificateError(Exception):
    """The upload is not usable, with a reason a person can act on."""


def _openssl(args: list[str], stdin: bytes | None = None) -> str:
    """Run openssl and return stdout. Never put key material in an argument."""
    try:
        done = subprocess.run(["openssl", *args], input=stdin, capture_output=True, timeout=15)
    except FileNotFoundError as exc:
        raise CertificateError("openssl is not installed on this server.") from exc
    except subprocess.TimeoutExpired as exc:
        raise CertificateError("openssl did not finish — is the file a certificate?") from exc
    if done.returncode != 0:
        raise CertificateError(
            (done.stderr or b"").decode("utf-8", "replace").strip().splitlines()[-1:][0]
            if done.stderr else "openssl could not read the file.")
    return done.stdout.decode("utf-8", "replace")


def _field(text: str, prefix: str) -> str | None:
    for line in text.splitlines():
        if line.startswith(prefix):
            return line[len(prefix):].strip()
    return None


def describe(pem: bytes) -> dict:
    """Subject, issuer, validity and SANs of the first certificate in ``pem``."""
    out = _openssl(["x509", "-noout", "-subject", "-issuer", "-enddate", "-startdate",
                    "-ext", "subjectAltName"], stdin=pem)
    not_after = _field(out, "notAfter=")
    expires = None
    if not_after:
        try:
            expires = datetime.strptime(not_after, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
        except ValueError:
            pass
    sans = sorted({m.group(1) for m in re.finditer(r"DNS:([^,\s]+)", out)})
    days = None
    if expires is not None:
        days = (expires - datetime.now(timezone.utc)).days
    return {
        "subject": _field(out, "subject="),
        "issuer": _field(out, "issuer="),
        "not_before": _field(out, "notBefore="),
        "not_after": not_after,
        "expires_at": expires.isoformat() if expires else None,
        "days_remaining": days,
        "hostnames": sans,
        "expired": bool(days is not None and days < 0),
    }


def _count_certs(pem: bytes) -> int:
    return pem.count(b"-----BEGIN CERTIFICATE-----")


def key_matches(cert_pem: bytes, key_pem: bytes) -> bool:
    """Do the certificate and the key belong together?

    Compared by public key, which never needs the private half to leave this
    function, and which is what nginx will check at load time anyway — better
    to find out here than when the service refuses to start.
    """
    cert_pub = _openssl(["x509", "-noout", "-pubkey"], stdin=cert_pem)
    try:
        key_pub = _openssl(["pkey", "-pubout"], stdin=key_pem)
    except CertificateError as exc:
        raise CertificateError(
            "The private key could not be read. If it is passphrase-protected, "
            "decrypt it before uploading — nginx cannot load an encrypted key "
            f"either. ({exc})") from exc
    return cert_pub.strip() == key_pub.strip()


def chain_is_complete(cert_pem: bytes, inter_pem: bytes) -> bool:
    """Did this intermediate issue this leaf?

    The check the whole feature exists for. DigiCert has more than one
    generation of the RapidSSL intermediate in circulation and they are
    indistinguishable by eye; only the one that signed the leaf completes the
    chain, and the wrong one fails for non-browser clients only.
    """
    with _tmp(inter_pem) as ca_path:
        try:
            _openssl(["verify", "-partial_chain", "-CAfile", str(ca_path), "/dev/stdin"],
                     stdin=cert_pem)
            return True
        except CertificateError:
            return False


class _tmp:
    """A short-lived 0600 file, for the one openssl flag that needs a path."""

    def __init__(self, data: bytes):
        self._data = data
        self._path: Path | None = None

    def __enter__(self) -> Path:
        STAGING.mkdir(parents=True, exist_ok=True)
        STAGING.chmod(0o700)
        import secrets
        self._path = STAGING / f".verify-{secrets.token_hex(8)}"
        self._path.write_bytes(self._data)
        self._path.chmod(0o600)
        return self._path

    def __exit__(self, *exc) -> None:
        if self._path is not None:
            self._path.unlink(missing_ok=True)


def validate(cert_pem: bytes, key_pem: bytes, inter_pem: bytes | None) -> dict:
    """Everything that is wrong with this upload, or a description of it.

    Returns ``{"certificate": {...}, "problems": [...], "warnings": [...]}``.
    Problems block staging; warnings do not, because "this expires in three
    weeks" is something to know rather than a reason to refuse the upload of
    the certificate that says so.
    """
    problems: list[str] = []
    warnings: list[str] = []

    if _count_certs(cert_pem) == 0:
        raise CertificateError("That file contains no certificate. The leaf is "
                               "usually the .crt or .cer the CA sent.")
    info = describe(cert_pem)

    if info["expired"]:
        problems.append(f"This certificate expired on {info['not_after']}.")
    elif info["days_remaining"] is not None and info["days_remaining"] < 21:
        warnings.append(f"It expires in {info['days_remaining']} days "
                        f"({info['not_after']}).")

    if not key_matches(cert_pem, key_pem):
        problems.append("The private key does not match this certificate. They are "
                        "not a pair — nginx would refuse to start.")

    # A leaf file that already contains the whole chain is common; the second
    # certificate in it is the intermediate, so no separate upload is needed.
    bundled = _count_certs(cert_pem) > 1
    if inter_pem and _count_certs(inter_pem) == 0:
        problems.append("The intermediate file contains no certificate.")
    elif inter_pem:
        if not chain_is_complete(cert_pem, inter_pem):
            inter_info = describe(inter_pem)
            problems.append(
                "That intermediate did not issue this certificate, so the chain "
                "would be incomplete. The certificate says its issuer is "
                f"“{info['issuer']}”; the intermediate you uploaded is "
                f"“{inter_info['subject']}”. Those have to match.")
    elif not bundled:
        warnings.append(
            "No intermediate was uploaded and this file holds only the leaf. "
            "Browsers will usually accept it; Java clients, curl and older "
            "mobiles will not. The release ships the current DigiCert "
            "intermediate, which the install step uses by default.")

    return {"certificate": info, "problems": problems, "warnings": warnings,
            "chain_bundled": bundled}


def stage(cert_pem: bytes, key_pem: bytes, inter_pem: bytes | None) -> dict:
    """Write a validated upload where a privileged step can pick it up."""
    STAGING.mkdir(parents=True, exist_ok=True)
    STAGING.chmod(0o700)
    leaf = STAGING / "leaf.crt"
    key = STAGING / "privkey.key"
    leaf.write_bytes(cert_pem)
    leaf.chmod(0o600)
    key.write_bytes(key_pem)
    key.chmod(0o600)          # before anything else can read it
    inter = None
    if inter_pem:
        inter = STAGING / "intermediate.crt"
        inter.write_bytes(inter_pem)
        inter.chmod(0o600)
    log.info("TLS certificate staged in %s (key written 0600, not logged)", STAGING)
    return {
        "staged_at": datetime.now(timezone.utc).isoformat(),
        "leaf_path": str(leaf),
        "key_path": str(key),
        "intermediate_path": str(inter) if inter else None,
        "apply_command": APPLY_COMMAND,
    }


def staged() -> dict | None:
    """What is waiting to be applied, if anything. Never the key itself."""
    leaf = STAGING / "leaf.crt"
    if not leaf.exists():
        return None
    try:
        info = describe(leaf.read_bytes())
    except CertificateError:
        return None
    inter = STAGING / "intermediate.crt"
    key = STAGING / "privkey.key"
    return {
        "certificate": info,
        "has_key": key.exists(),
        "has_intermediate": inter.exists(),
        "staged_at": datetime.fromtimestamp(leaf.stat().st_mtime, timezone.utc).isoformat(),
        "leaf_path": str(leaf),
        "key_path": str(key),
        "intermediate_path": str(inter) if inter.exists() else None,
        "apply_command": APPLY_COMMAND,
    }


def _served_chain() -> bytes:
    """The certificates nginx presents, asked for over a local TLS handshake.

    Only what any client of the site is sent, so it needs no privilege. Raises
    CertificateError when nothing answers.
    """
    out = _openssl(["s_client", "-connect", LIVE_ADDRESS, "-servername", LIVE_HOST,
                    "-showcerts"], stdin=b"")
    return "\n".join(re.findall(
        r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", out, re.S)).encode()


def live() -> dict | None:
    """What nginx is serving now.

    Null when there is no certificate — which is the normal answer on a box
    serving plain HTTP, and should not read as an error.

    The file is tried first, but on a real install this process cannot read it:
    setup-https.sh keeps /etc/nginx/ssl 0700 root because the key is in there
    too, and the service runs as `cms`. That used to escape as PermissionError
    and fail the whole Certificates card on exactly the boxes that had a
    certificate. Loosening the directory to suit a status line is the wrong
    trade, so nginx is asked instead.
    """
    try:
        try:
            pem = LIVE_FULLCHAIN.read_bytes()
        except PermissionError:
            pem = _served_chain()
        info = describe(pem)
    except (CertificateError, OSError):
        return None
    info["chain_length"] = _count_certs(pem)
    # One certificate means the leaf is being served alone: the failure that
    # looks fine in a browser.
    info["chain_complete"] = info["chain_length"] > 1
    return info


def discard() -> bool:
    """Remove a staged upload. Used when somebody uploads the wrong file."""
    removed = False
    for name in ("leaf.crt", "privkey.key", "intermediate.crt"):
        p = STAGING / name
        if p.exists():
            p.unlink()
            removed = True
    return removed
