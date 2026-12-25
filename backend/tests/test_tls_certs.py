"""Uploading a TLS certificate through the admin screen.

The install used to be three files copied onto the box and a script run over
SSH, and this project got it wrong twice that way: the leaf without its
intermediate, and a leaf paired with an intermediate from a different
generation of the same CA. Both serve a site that works in a browser and fails
in Java, curl and older mobiles.

So these tests are mostly about the checks, and about the one thing the feature
deliberately does not do — install anything.
"""
import socket
import subprocess
import time

import pytest

from app.services import tls_certs


def _run(args, stdin=None):
    return subprocess.run(args, input=stdin, capture_output=True, check=True)


@pytest.fixture(scope="module")
def pki(tmp_path_factory):
    """Two CAs and leaves signed by each, so a mismatch can be a real mismatch.

    Generated rather than committed: a fixture certificate in the repository
    expires, and a test suite that starts failing on a date is worse than one
    that builds what it needs.
    """
    d = tmp_path_factory.mktemp("pki")
    for ca in ("g1", "g5"):
        _run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
              "-keyout", str(d / f"{ca}.key"), "-out", str(d / f"{ca}.crt"),
              "-days", "3650", "-subj", f"/C=US/O=Test/CN=Test {ca} CA",
              "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0"])

    def leaf(name, ca, days=365, cn="*.example.com"):
        _run(["openssl", "req", "-newkey", "rsa:2048", "-nodes",
              "-keyout", str(d / f"{name}.key"), "-out", str(d / f"{name}.csr"),
              "-subj", f"/CN={cn}"])
        ext = d / f"{name}.ext"
        ext.write_text(f"subjectAltName=DNS:{cn},DNS:{cn.lstrip('*.')}\n")
        _run(["openssl", "x509", "-req", "-in", str(d / f"{name}.csr"),
              "-CA", str(d / f"{ca}.crt"), "-CAkey", str(d / f"{ca}.key"),
              "-CAcreateserial", "-out", str(d / f"{name}.crt"),
              "-days", str(days), "-extfile", str(ext)])

    leaf("good", "g5")
    leaf("other", "g5", cn="*.elsewhere.com")
    # Expired. `openssl req -days` cannot go backwards and -not_before is not
    # in every openssl, so this one is built with `cryptography`, which the
    # project already depends on and which takes explicit dates.
    _expired(d / "expired.crt", d / "expired.key")
    return d


def _expired(cert_path, key_path):
    from datetime import datetime, timedelta, timezone

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "*.example.com")])
    past = datetime.now(timezone.utc) - timedelta(days=400)
    cert = (x509.CertificateBuilder()
            .subject_name(name).issuer_name(name)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(past)
            .not_valid_after(past + timedelta(days=1))
            .sign(key, hashes.SHA256()))
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.TraditionalOpenSSL,
        encryption_algorithm=serialization.NoEncryption()))


def read(p):
    return p.read_bytes()


class TestItReadsTheCertificate:
    def test_subject_dates_and_hostnames(self, pki):
        info = tls_certs.describe(read(pki / "good.crt"))
        assert "*.example.com" in info["subject"]
        assert info["hostnames"] == ["*.example.com", "example.com"]
        assert info["days_remaining"] > 300
        assert info["expired"] is False

    def test_a_file_that_is_not_a_certificate_is_refused(self, pki, tmp_path):
        junk = tmp_path / "notes.crt"
        junk.write_bytes(b"this is not a certificate at all")
        with pytest.raises(tls_certs.CertificateError):
            tls_certs.validate(read(junk), read(pki / "good.key"), None)


class TestTheKeyHasToMatch:
    def test_the_matching_key_passes(self, pki):
        assert tls_certs.key_matches(read(pki / "good.crt"), read(pki / "good.key"))

    def test_another_certificates_key_is_caught(self, pki):
        # nginx would refuse to start on this; better to find out at upload.
        assert not tls_certs.key_matches(read(pki / "good.crt"), read(pki / "other.key"))

    def test_the_mismatch_blocks_the_upload(self, pki):
        report = tls_certs.validate(read(pki / "good.crt"), read(pki / "other.key"), None)
        assert any("does not match" in p for p in report["problems"])


class TestTheIntermediateHasToBeTheRightOne:
    def test_the_issuing_intermediate_completes_the_chain(self, pki):
        assert tls_certs.chain_is_complete(read(pki / "good.crt"), read(pki / "g5.crt"))

    def test_a_different_generation_does_not(self, pki):
        # The failure this feature exists for: the two are indistinguishable by
        # eye and the wrong one only breaks non-browser clients.
        assert not tls_certs.chain_is_complete(read(pki / "good.crt"), read(pki / "g1.crt"))

    def test_the_wrong_one_blocks_the_upload_and_names_both(self, pki):
        report = tls_certs.validate(read(pki / "good.crt"), read(pki / "good.key"),
                                    read(pki / "g1.crt"))
        problem = " ".join(report["problems"])
        assert "did not issue this certificate" in problem
        # Naming both is the point: "the chain is wrong" leaves somebody
        # comparing four files by eye, which is how it went wrong to begin with.
        assert "Test g5 CA" in problem and "Test g1 CA" in problem

    def test_no_intermediate_is_a_warning_not_a_refusal(self, pki):
        report = tls_certs.validate(read(pki / "good.crt"), read(pki / "good.key"), None)
        assert report["problems"] == []
        assert any("Java clients" in w for w in report["warnings"])

    def test_a_leaf_that_already_bundles_its_chain_needs_no_second_file(self, pki, tmp_path):
        bundle = tmp_path / "fullchain.pem"
        bundle.write_bytes(read(pki / "good.crt") + read(pki / "g5.crt"))
        report = tls_certs.validate(bundle.read_bytes(), read(pki / "good.key"), None)
        assert report["chain_bundled"] is True
        assert report["problems"] == []
        assert not any("Java clients" in w for w in report["warnings"])


class TestExpiry:
    def test_an_expired_certificate_is_refused(self, pki):
        report = tls_certs.validate(read(pki / "expired.crt"), read(pki / "expired.key"), None)
        assert any("expired" in p for p in report["problems"])

    def test_expiring_soon_warns_but_still_uploads(self, pki, tmp_path):
        """The certificate that says "three weeks left" is the one being
        uploaded to fix that. Refusing it would be backwards."""
        _run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
              "-keyout", str(tmp_path / "soon.key"), "-out", str(tmp_path / "soon.crt"),
              "-subj", "/CN=*.example.com", "-days", "10"])
        report = tls_certs.validate(read(tmp_path / "soon.crt"),
                                    read(tmp_path / "soon.key"), None)
        assert report["problems"] == []
        assert any("expires in" in w for w in report["warnings"])


class TestStaging:
    def test_the_key_is_written_private(self, pki, monkeypatch, tmp_path):
        monkeypatch.setattr(tls_certs, "STAGING", tmp_path / "stage")
        out = tls_certs.stage(read(pki / "good.crt"), read(pki / "good.key"),
                              read(pki / "g5.crt"))
        from pathlib import Path
        key = Path(out["key_path"])
        # 0600: a private key readable by anything else on the box is a key to
        # treat as disclosed.
        assert oct(key.stat().st_mode)[-3:] == "600"
        assert oct(Path(out["key_path"]).parent.stat().st_mode)[-3:] == "700"

    def test_it_reports_the_command_that_installs_it(self, pki, monkeypatch, tmp_path):
        monkeypatch.setattr(tls_certs, "STAGING", tmp_path / "stage")
        out = tls_certs.stage(read(pki / "good.crt"), read(pki / "good.key"),
                              read(pki / "g5.crt"))
        # The command has to be one that exists on the box. It names the script
        # that runs as root and installs what was staged — not a path under
        # /opt/cms/app, where deploy.sh installs no scripts at all.
        assert out["apply_command"] == tls_certs.APPLY_COMMAND
        assert "--certs-only" in out["apply_command"]
        assert "/opt/cms/app/setup-https.sh" not in out["apply_command"]
        # The paths are still reported, for the direct setup-https.sh route.
        assert out["intermediate_path"].endswith("intermediate.crt")
        assert tls_certs.staged()["key_path"] == out["key_path"]

    def test_staged_never_returns_key_material(self, pki, monkeypatch, tmp_path):
        monkeypatch.setattr(tls_certs, "STAGING", tmp_path / "stage")
        tls_certs.stage(read(pki / "good.crt"), read(pki / "good.key"), None)
        blob = repr(tls_certs.staged())
        assert "PRIVATE KEY" not in blob
        assert tls_certs.staged()["has_key"] is True

    def test_discarding_removes_it(self, pki, monkeypatch, tmp_path):
        monkeypatch.setattr(tls_certs, "STAGING", tmp_path / "stage")
        tls_certs.stage(read(pki / "good.crt"), read(pki / "good.key"), None)
        assert tls_certs.discard() is True
        assert tls_certs.staged() is None
        assert tls_certs.discard() is False


class TestWhatIsBeingServed:
    def test_a_leaf_only_chain_is_reported_as_incomplete(self, pki, monkeypatch, tmp_path):
        live = tmp_path / "fullchain.crt"
        live.write_bytes(read(pki / "good.crt"))
        monkeypatch.setattr(tls_certs, "LIVE_FULLCHAIN", live)
        info = tls_certs.live()
        # The failure that looks fine in a browser. Saying "1 certificate" is
        # the only way anybody notices it from the screen.
        assert info["chain_length"] == 1
        assert info["chain_complete"] is False

    def test_a_complete_chain_is_reported_as_complete(self, pki, monkeypatch, tmp_path):
        live = tmp_path / "fullchain.crt"
        live.write_bytes(read(pki / "good.crt") + read(pki / "g5.crt"))
        monkeypatch.setattr(tls_certs, "LIVE_FULLCHAIN", live)
        assert tls_certs.live()["chain_complete"] is True

    def test_no_certificate_installed_is_not_an_error(self, monkeypatch, tmp_path):
        """Plain HTTP is a normal state for a box, not a fault to report."""
        monkeypatch.setattr(tls_certs, "LIVE_FULLCHAIN", tmp_path / "absent.crt")
        assert tls_certs.live() is None

    class _RootOnly:
        """/etc/nginx/ssl as the service user sees it. A chmod would not do:
        the suite may run as root, which reads straight through it — and that
        is how this went unnoticed."""
        def exists(self):
            raise PermissionError(13, "Permission denied")
        read_bytes = exists

    def test_a_root_only_certificate_is_read_from_nginx_instead(self, pki, monkeypatch):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            address = f"127.0.0.1:{s.getsockname()[1]}"
        server = subprocess.Popen(
            ["openssl", "s_server", "-accept", address, "-cert", str(pki / "good.crt"),
             "-key", str(pki / "good.key"), "-cert_chain", str(pki / "g5.crt"), "-quiet"],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            monkeypatch.setattr(tls_certs, "LIVE_FULLCHAIN", self._RootOnly())
            monkeypatch.setattr(tls_certs, "LIVE_ADDRESS", address)
            deadline = time.monotonic() + 10
            while (info := tls_certs.live()) is None and time.monotonic() < deadline:
                time.sleep(0.1)
        finally:
            server.kill()
            server.wait()
        assert info["subject"] == tls_certs.describe(read(pki / "good.crt"))["subject"]
        assert info["chain_length"] == 2
        assert info["chain_complete"] is True

    def test_root_only_and_nothing_answering_is_not_an_error(self, monkeypatch):
        monkeypatch.setattr(tls_certs, "LIVE_FULLCHAIN", self._RootOnly())
        monkeypatch.setattr(tls_certs, "LIVE_ADDRESS", "127.0.0.1:1")
        assert tls_certs.live() is None


class TestTheEndpoints:
    def _files(self, pki, leaf="good", key="good", inter="g5"):
        files = {
            "certificate": ("leaf.crt", read(pki / f"{leaf}.crt"), "application/x-pem-file"),
            "private_key": ("leaf.key", read(pki / f"{key}.key"), "application/x-pem-file"),
        }
        if inter:
            files["intermediate"] = (f"{inter}.crt", read(pki / f"{inter}.crt"),
                                     "application/x-pem-file")
        return files

    def test_a_good_upload_is_staged(self, client, admin_headers, pki, monkeypatch, tmp_path):
        monkeypatch.setattr(tls_certs, "STAGING", tmp_path / "stage")
        r = client.post("/api/settings/tls", headers=admin_headers, files=self._files(pki))
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["problems"] == []
        assert body["apply_command"] == tls_certs.APPLY_COMMAND
        assert "PRIVATE KEY" not in r.text

    def test_a_mismatched_intermediate_is_refused(self, client, admin_headers, pki,
                                                   monkeypatch, tmp_path):
        monkeypatch.setattr(tls_certs, "STAGING", tmp_path / "stage")
        r = client.post("/api/settings/tls", headers=admin_headers,
                        files=self._files(pki, inter="g1"))
        assert r.status_code == 400
        assert "did not issue" in r.json()["detail"]
        # Nothing staged: a half-written certificate somebody later applies is
        # worse than a rejected upload.
        assert not (tmp_path / "stage" / "leaf.crt").exists()

    def test_a_mismatched_key_is_refused(self, client, admin_headers, pki,
                                          monkeypatch, tmp_path):
        monkeypatch.setattr(tls_certs, "STAGING", tmp_path / "stage")
        r = client.post("/api/settings/tls", headers=admin_headers,
                        files=self._files(pki, key="other", inter=None))
        assert r.status_code == 400
        assert "does not match" in r.json()["detail"]

    def test_only_an_administrator_can_upload(self, client, pki, db_viewer_headers=None):
        client.cookies.clear()
        r = client.post("/api/settings/tls", files=self._files(pki))
        # The certificate of the host is not a thing any signed-in user changes.
        assert r.status_code in (401, 403)

    def test_the_status_endpoint_separates_live_from_staged(self, client, admin_headers,
                                                             pki, monkeypatch, tmp_path):
        monkeypatch.setattr(tls_certs, "STAGING", tmp_path / "stage")
        monkeypatch.setattr(tls_certs, "LIVE_FULLCHAIN", tmp_path / "none.crt")
        client.post("/api/settings/tls", headers=admin_headers, files=self._files(pki))
        body = client.get("/api/settings/tls", headers=admin_headers).json()
        # Uploaded is not installed, and the screen must be able to say which.
        assert body["live"] is None
        assert body["staged"] is not None
        assert "PRIVATE KEY" not in str(body)
