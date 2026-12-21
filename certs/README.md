# Certificates shipped with the release

## What is here

`RapidSSL_G5_TLS_RSA4096_SHA384_2022_CA1.crt` — the DigiCert intermediate CA
that signs the `*.ikshealth.com` wildcard certificate. Public information: every
TLS handshake sends it. Valid until **2032-06-01**.

It is in the repository because the production box has no internet access and
cannot fetch it from DigiCert when it turns out to be missing. nginx must serve
`leaf + intermediate`; with the leaf alone, browsers often succeed while Java
clients, older mobiles and curl fail chain validation — a failure that looks
like "it works for me".

`setup-https.sh` uses this file automatically when no intermediate is passed,
and verifies it actually signed the leaf before installing anything.

## What is NOT here, and will not be

**The leaf certificate.** It expires every few months — the current one on
2027-06-16 — so a copy committed here would be stale for most of its life, and
the release would appear to carry a certificate that is no longer valid. It
belongs on the box, next to its key.

**The private key.** Never. Not in git, not in a release tarball, not in a chat
message. The key and the leaf travel together, out of band, directly to the
server, and the key stays there.

## Which intermediate is the right one

DigiCert has more than one generation of the RapidSSL intermediate in
circulation — `RapidSSL TLS RSA CA G1` and the G5 one here — and they look
alike. Only the one that signed your leaf completes the chain. Check before
installing:

```bash
openssl x509 -in <leaf>.crt -noout -issuer    # must name the same CA
openssl x509 -in <intermediate>.crt -noout -subject
openssl verify -partial_chain -CAfile <intermediate>.crt <leaf>.crt
```

If a future certificate is issued under a different intermediate, drop that one
in here and pass it to `setup-https.sh` as the third argument; the script
refuses a pair that does not match, so a wrong guess cannot reach nginx.
