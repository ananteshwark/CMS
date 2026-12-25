"""The deployment's own name and mark, so the interface is not always ours.

This system is installed on a customer's own hardware and used by their staff
all day. "Contract Management System" is what it is, not who they are, and an
administrator should be able to put their organisation's name and logo on it
without a rebuild — an air-gapped site cannot patch a string and redeploy.

Three things are configurable and nothing else. The name, the short name the
sidebar has room for, and a logo. Colours are deliberately not here: an
arbitrary accent has to stay legible against both the light and the dark theme,
and that is a promise this module cannot keep.

Where the bytes live follows ``letterhead``: files on disk, filenames in
``AppSetting``. Keeping images out of the settings row means the admin page's
payload stays small and the logo is an ordinary file the backup script already
sweeps up. Two things differ from a letterhead, both on purpose:

  * **Alpha is preserved.** A letterhead is flattened onto white because it is
    printed on paper that is already white. A logo sits on a sidebar that has a
    dark theme, and a flattened one would be a white brick in it.
  * **A square rendition is stored beside it.** A browser tab is square and a
    logo usually is not, so a wide mark scaled into a favicon becomes a smear.
    The square is made once, here, rather than by every caller.
"""
from __future__ import annotations

import io
import logging
import uuid
from pathlib import Path

from sqlalchemy.orm import Session

from ..config import settings
from .settings_store import get_setting, set_setting

log = logging.getLogger(__name__)

# What an administrator may upload. Everything is stored as PNG.
LOGO_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
MAX_LOGO_BYTES = 4 * 1024 * 1024

# A mark in a sidebar is displayed at about 32px tall and on a login card at
# about 64px. 512 across is generous for both on a high-density screen, and caps
# what a careless upload of a print-resolution asset costs every page load.
MAX_LOGO_WIDTH = 512
MAX_LOGO_HEIGHT = 256

# Favicons are asked for at 16, 32 and 48; 64 covers all three when the browser
# scales down, and scaling down is the direction that looks acceptable.
FAVICON_PX = 64

# Where the filenames are recorded. These are internal: they are written by the
# upload, never typed into the settings form, and are listed in INTERNAL_KEYS in
# settings_store so the form neither shows them nor trips over them on save.
LOGO_FILE_KEY = "brand_logo_file"
FAVICON_FILE_KEY = "brand_favicon_file"
# Bumped on every change so a replaced logo appears at once rather than after
# the browser's cache decides otherwise. The URL is otherwise identical.
VERSION_KEY = "brand_logo_version"

NAME_KEY = "brand_name"
SHORT_NAME_KEY = "brand_short_name"


def _dir() -> Path:
    path = Path(settings.BRAND_DIR)
    path.mkdir(parents=True, exist_ok=True)
    return path


def _normalize(data: bytes) -> tuple[bytes, bytes, int, int]:
    """``(logo_png, favicon_png, width, height)`` from an uploaded image.

    Raises ValueError with a message meant for the administrator who uploaded
    it, rather than a traceback meant for us.
    """
    from PIL import Image, UnidentifiedImageError

    try:
        with Image.open(io.BytesIO(data)) as img:
            img.load()
            # RGBA throughout: a logo is usually transparent around its mark,
            # and that transparency is what lets it sit on the sidebar in
            # either theme instead of in a box of its own colour.
            img = img.convert("RGBA")

            if img.width > MAX_LOGO_WIDTH or img.height > MAX_LOGO_HEIGHT:
                img.thumbnail((MAX_LOGO_WIDTH, MAX_LOGO_HEIGHT), Image.LANCZOS)

            logo = io.BytesIO()
            img.save(logo, format="PNG", optimize=True)

            # The favicon is the mark centred on a transparent square, not the
            # logo stretched into one: a wide mark squashed to 1:1 is unreadable
            # at 16px, which is the size it is actually seen at.
            square = Image.new("RGBA", (FAVICON_PX, FAVICON_PX), (0, 0, 0, 0))
            mark = img.copy()
            mark.thumbnail((FAVICON_PX, FAVICON_PX), Image.LANCZOS)
            square.paste(mark, ((FAVICON_PX - mark.width) // 2,
                                (FAVICON_PX - mark.height) // 2))
            favicon = io.BytesIO()
            square.save(favicon, format="PNG", optimize=True)

            return logo.getvalue(), favicon.getvalue(), img.width, img.height
    except UnidentifiedImageError as exc:
        raise ValueError("That file is not an image we can read. "
                         "Upload a PNG, JPEG, WebP or GIF.") from exc
    except OSError as exc:
        raise ValueError(f"That image could not be read: {exc}") from exc


def _unlink(name: str | None) -> None:
    if not name:
        return
    try:
        (_dir() / name).unlink()
    except OSError:
        # A missing file is the state we wanted anyway; a permission problem is
        # worth a line in the log but not worth failing the upload that is
        # already written and recorded.
        log.warning("Could not remove old brand image: %s", name)


def save_logo(db: Session, data: bytes) -> dict:
    """Store (or replace) the logo. Returns what :func:`brand` returns."""
    logo_png, favicon_png, width, height = _normalize(data)

    old_logo = get_setting(db, LOGO_FILE_KEY)
    old_favicon = get_setting(db, FAVICON_FILE_KEY)

    stem = uuid.uuid4().hex
    logo_name = f"{stem}.png"
    favicon_name = f"{stem}-favicon.png"
    (_dir() / logo_name).write_bytes(logo_png)
    (_dir() / favicon_name).write_bytes(favicon_png)

    set_setting(db, LOGO_FILE_KEY, logo_name)
    set_setting(db, FAVICON_FILE_KEY, favicon_name)
    set_setting(db, VERSION_KEY, stem)
    # `set_setting` on a key with no row yet leaves it pending, and the
    # `Session.get` behind `get_setting` does not see a pending row — so the
    # brand read back below is the *old* one unless this flush happens first.
    # The first upload on a fresh install is exactly that case, and it reported
    # "no logo" immediately after storing one.
    db.flush()

    # Only once the new pair is on disk and recorded: a failure above leaves the
    # old logo working, which is better than leaving none.
    _unlink(old_logo)
    _unlink(old_favicon)

    log.info("Brand logo replaced (%dx%d)", width, height)
    return brand(db)


def clear_logo(db: Session) -> bool:
    """Remove the logo, falling the interface back to the placeholder mark."""
    logo = get_setting(db, LOGO_FILE_KEY)
    favicon = get_setting(db, FAVICON_FILE_KEY)
    if not logo and not favicon:
        return False
    set_setting(db, LOGO_FILE_KEY, "")
    set_setting(db, FAVICON_FILE_KEY, "")
    set_setting(db, VERSION_KEY, "")
    db.flush()          # so the caller's brand() sees the removal — as above
    _unlink(logo)
    _unlink(favicon)
    return True


def image_bytes(db: Session, which: str = "logo") -> bytes | None:
    """The stored PNG, or None when there is no logo or its file has vanished."""
    key = FAVICON_FILE_KEY if which == "favicon" else LOGO_FILE_KEY
    name = get_setting(db, key)
    if not name:
        return None
    path = _dir() / name
    try:
        return path.read_bytes()
    except OSError:
        # Recorded but not on disk — a restore that missed the directory, say.
        # Reading this as "no logo" puts the placeholder back, which is a
        # working interface; raising would be a broken sidebar on every page.
        log.warning("Brand image missing on disk: %s", path)
        return None


def brand(db: Session) -> dict:
    """What the browser needs to render the brand.

    The names come back exactly as they were typed, and empty when unset —
    the interface falls back to its own translated name, so what this returns
    is an override and never a default. Deciding that here would mean sending
    an English name to a reader who asked for Hindi.
    """
    return {
        "name": (get_setting(db, NAME_KEY) or "").strip(),
        "short_name": (get_setting(db, SHORT_NAME_KEY) or "").strip(),
        "has_logo": bool(get_setting(db, LOGO_FILE_KEY)),
        "version": get_setting(db, VERSION_KEY) or "",
    }
