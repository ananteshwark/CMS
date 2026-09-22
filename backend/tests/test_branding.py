"""The deployment's own name and mark.

The property that matters most here is the odd one: the brand has to be
readable *without a session*. The sign-in page is the first thing anybody sees
and the one screen that most needs to say whose system this is, so a brand that
only appeared after authentication would be missing from exactly the place it
was asked for. Several tests below are anonymous on purpose.
"""
import io

import pytest
from PIL import Image


def _png(width=1400, height=300, transparent=True):
    """A wide mark with clear space around it — the shape a logo actually is.

    Wide because that is what catches the two bugs worth catching: a favicon
    made by squashing rather than centring, and a sidebar image that is not
    constrained. Transparent because a logo sits on a themed background.
    """
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0) if transparent else (255, 255, 255, 255))
    img.paste(Image.new("RGBA", (width // 2, height // 2), (18, 89, 167, 255)),
              (width // 8, height // 4))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def no_brand(client, admin_headers):
    """Leave the deployment unbranded again.

    The TestClient is session-scoped, so a logo left behind here would be on
    every later test's sidebar — and the settings are global, not per-request.
    """
    yield
    client.delete("/api/settings/brand-logo", headers=admin_headers)
    client.put("/api/settings", json={"values": {"brand_name": "", "brand_short_name": ""}},
               headers=admin_headers)


class TestPublicReadability:
    def test_the_brand_is_readable_without_signing_in(self, client):
        r = client.get("/api/branding")
        assert r.status_code == 200, r.text
        assert set(r.json()) == {"name", "short_name", "has_logo", "version"}

    def test_an_unbranded_deployment_says_so_rather_than_guessing(self, client):
        # Empty, not "Contract Management System". The name the interface falls
        # back to is translated, and choosing it here would mean sending an
        # English name to somebody who asked to read the page in Hindi.
        body = client.get("/api/branding").json()
        assert body["name"] == ""
        assert body["short_name"] == ""
        assert body["has_logo"] is False

    def test_there_is_no_logo_to_fetch_until_one_is_set(self, client):
        assert client.get("/api/branding/logo").status_code == 404

    def test_the_logo_is_readable_without_signing_in(self, client, admin_headers, no_brand):
        client.post("/api/settings/brand-logo",
                    files={"file": ("logo.png", _png(), "image/png")},
                    headers=admin_headers)
        r = client.get("/api/branding/logo")          # no headers
        assert r.status_code == 200
        assert r.headers["content-type"] == "image/png"
        assert r.content


class TestUpload:
    def test_only_an_administrator_may_set_the_logo(self, client, no_brand):
        r = client.post("/api/settings/brand-logo",
                        files={"file": ("logo.png", _png(), "image/png")})
        assert r.status_code in (401, 403)
        assert client.get("/api/branding").json()["has_logo"] is False

    def test_uploading_reports_the_brand_back(self, client, admin_headers, no_brand):
        r = client.post("/api/settings/brand-logo",
                        files={"file": ("logo.png", _png(), "image/png")},
                        headers=admin_headers)
        assert r.status_code == 200, r.text
        assert r.json()["has_logo"] is True
        assert r.json()["version"]

    def test_the_very_first_upload_reports_the_brand_back(self, client, admin_headers, no_brand):
        """The same thing, on a deployment that has never had a logo.

        Worth its own test because the one above cannot fail: by the time it
        runs the settings rows exist, so storing a filename updates a row the
        session already has and reads back correctly either way. Only an
        INSERT leaves the row pending, and a pending row is invisible to the
        ``Session.get`` behind ``get_setting`` — which is exactly how the first
        version of this answered "no logo" immediately after storing one.

        Deleting the rows, rather than blanking them, is what makes the next
        write an INSERT and puts the fresh-install path back under the test.
        """
        from app.database import SessionLocal
        from app.models import AppSetting

        db = SessionLocal()
        db.query(AppSetting).filter(AppSetting.key.in_(
            ["brand_logo_file", "brand_favicon_file", "brand_logo_version"])).delete(
                synchronize_session=False)
        db.commit()
        db.close()

        r = client.post("/api/settings/brand-logo",
                        files={"file": ("logo.png", _png(), "image/png")},
                        headers=admin_headers)
        assert r.status_code == 200, r.text
        assert r.json()["has_logo"] is True, "stored a logo and then reported none"
        assert r.json()["version"]

    def test_transparency_survives_the_upload(self, client, admin_headers, no_brand):
        client.post("/api/settings/brand-logo",
                    files={"file": ("logo.png", _png(), "image/png")},
                    headers=admin_headers)
        data = client.get("/api/branding/logo").content
        with Image.open(io.BytesIO(data)) as img:
            # Flattened onto white — which is what the letterhead writer does —
            # this would be a white brick in a dark sidebar.
            assert img.mode == "RGBA"
            assert img.getchannel("A").getextrema()[0] == 0, "no transparent pixels left"

    def test_an_oversized_mark_is_brought_down_to_size(self, client, admin_headers, no_brand):
        client.post("/api/settings/brand-logo",
                    files={"file": ("logo.png", _png(4000, 1200), "image/png")},
                    headers=admin_headers)
        with Image.open(io.BytesIO(client.get("/api/branding/logo").content)) as img:
            assert img.width <= 512 and img.height <= 256
            assert img.width / img.height == pytest.approx(4000 / 1200, rel=0.02), \
                "the mark was distorted rather than scaled"

    def test_the_favicon_is_square_without_squashing_the_mark(self, client, admin_headers, no_brand):
        client.post("/api/settings/brand-logo",
                    files={"file": ("logo.png", _png(1400, 300), "image/png")},
                    headers=admin_headers)
        r = client.get("/api/branding/logo?which=favicon")
        assert r.status_code == 200
        with Image.open(io.BytesIO(r.content)) as fav:
            assert fav.size == (64, 64)
            # A 1400x300 mark stretched into a square is unreadable at the 16px
            # a favicon is actually seen at. Centred on a transparent square,
            # the rows above and below the mark stay empty.
            assert fav.getpixel((32, 1))[3] == 0, "the mark was stretched to fill the square"

    def test_a_file_that_is_not_an_image_is_refused(self, client, admin_headers, no_brand):
        r = client.post("/api/settings/brand-logo",
                        files={"file": ("logo.png", b"this is not a PNG", "image/png")},
                        headers=admin_headers)
        assert r.status_code == 400
        assert "image" in r.json()["detail"].lower()

    def test_a_disallowed_extension_never_reaches_the_decoder(self, client, admin_headers, no_brand):
        r = client.post("/api/settings/brand-logo",
                        files={"file": ("logo.svg", b"<svg/>", "image/svg+xml")},
                        headers=admin_headers)
        assert r.status_code == 415

    def test_replacing_the_logo_changes_the_version(self, client, admin_headers, no_brand):
        first = client.post("/api/settings/brand-logo",
                            files={"file": ("a.png", _png(), "image/png")},
                            headers=admin_headers).json()["version"]
        second = client.post("/api/settings/brand-logo",
                             files={"file": ("b.png", _png(900, 200), "image/png")},
                             headers=admin_headers).json()["version"]
        # The URL is otherwise identical across a replacement, so without this
        # the old mark stays on screen until a browser decides to re-check —
        # which reads as the upload not having worked.
        assert first != second

    def test_replacing_the_logo_does_not_leave_the_old_files_behind(
            self, client, admin_headers, no_brand):
        import os

        from app.config import settings

        client.post("/api/settings/brand-logo", files={"file": ("a.png", _png(), "image/png")},
                    headers=admin_headers)
        after_one = len(os.listdir(settings.BRAND_DIR))
        for _ in range(3):
            client.post("/api/settings/brand-logo",
                        files={"file": ("a.png", _png(), "image/png")}, headers=admin_headers)
        assert len(os.listdir(settings.BRAND_DIR)) == after_one


class TestRemoval:
    def test_removing_the_logo_falls_back_to_the_placeholder(self, client, admin_headers, no_brand):
        client.post("/api/settings/brand-logo", files={"file": ("l.png", _png(), "image/png")},
                    headers=admin_headers)
        assert client.delete("/api/settings/brand-logo", headers=admin_headers).status_code == 200
        assert client.get("/api/branding").json()["has_logo"] is False
        # The interface draws its own mark when there is none, so 404 here is
        # the working state, not a broken one.
        assert client.get("/api/branding/logo").status_code == 404

    def test_removing_a_logo_that_is_not_there_says_so(self, client, admin_headers):
        assert client.delete("/api/settings/brand-logo", headers=admin_headers).status_code == 404

    def test_only_an_administrator_may_remove_the_logo(self, client, admin_headers, no_brand):
        client.post("/api/settings/brand-logo", files={"file": ("l.png", _png(), "image/png")},
                    headers=admin_headers)
        assert client.delete("/api/settings/brand-logo").status_code in (401, 403)
        assert client.get("/api/branding").json()["has_logo"] is True

    def test_removing_the_logo_leaves_the_name_alone(self, client, admin_headers, no_brand):
        client.put("/api/settings", json={"values": {"brand_name": "Acme Contracts"}},
                   headers=admin_headers)
        client.post("/api/settings/brand-logo", files={"file": ("l.png", _png(), "image/png")},
                    headers=admin_headers)
        client.delete("/api/settings/brand-logo", headers=admin_headers)
        assert client.get("/api/branding").json()["name"] == "Acme Contracts"


class TestNames:
    def test_the_name_is_an_ordinary_setting(self, client, admin_headers, no_brand):
        r = client.put("/api/settings",
                       json={"values": {"brand_name": "Acme Contracts", "brand_short_name": "Acme"}},
                       headers=admin_headers)
        assert r.status_code == 200, r.text
        body = client.get("/api/branding").json()
        assert body["name"] == "Acme Contracts"
        assert body["short_name"] == "Acme"

    def test_a_name_that_is_only_whitespace_counts_as_unset(self, client, admin_headers, no_brand):
        client.put("/api/settings", json={"values": {"brand_name": "   "}}, headers=admin_headers)
        # Otherwise the interface swaps its own name for a blank space and the
        # sign-in page loses its heading.
        assert client.get("/api/branding").json()["name"] == ""

    def test_the_filenames_are_not_editable_through_the_settings_form(self, client, admin_headers):
        # They are written by the upload and point at files on disk; a typo
        # here would silently unhook the logo from its image.
        r = client.put("/api/settings", json={"values": {"brand_logo_file": "../../etc/passwd"}},
                       headers=admin_headers)
        assert r.status_code == 400
        assert "brand_logo_file" in r.json()["detail"]

    def test_the_settings_payload_carries_the_names(self, client, admin_headers):
        body = client.get("/api/settings", headers=admin_headers).json()
        assert "brand_name" in body and "brand_short_name" in body
        # ...and not the internal filenames, which would otherwise be echoed
        # back on save and trip the unknown-setting guard.
        assert "brand_logo_file" not in body
        assert "brand_favicon_file" not in body
