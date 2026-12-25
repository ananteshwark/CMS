#!/usr/bin/env bash
# Enable HTTPS for the CMS on vendorcontracts.ikshealth.com using a purchased
# wildcard certificate (RapidSSL/DigiCert *.ikshealth.com). Designed for the
# air-gapped box — no certbot / Let's Encrypt.
#
# Run ON THE SERVER (iksdc-078). Your key stays on the box: if the key is
# passphrase-encrypted, the passphrase is typed interactively and is never
# stored anywhere except the decrypted key file (root-only, mode 600).
#
# Usage:
#   sudo bash setup-https.sh <leaf.crt> <key> [intermediate-or-cabundle.crt]
#
# Example (with the RapidSSL intermediate — recommended, gives a complete chain):
#   sudo bash setup-https.sh star_ikshealth_com.crt ikspk.txt RapidSSLTLSRSACAG1.crt
#
# If you omit the intermediate the script installs the leaf alone and WARNS —
# some clients (Java, older mobiles, curl) will then fail chain validation.
set -euo pipefail

DOMAIN="vendorcontracts.ikshealth.com"
SSL_DIR="/etc/nginx/ssl"
APP_ROOT="/opt/cms/app/frontend/dist"
BACKEND="127.0.0.1:8000"
STAMP="$(date +%Y-%m-%d-%H%M)"

LEAF="${1:?usage: sudo bash setup-https.sh <leaf.crt> <key> [intermediate.crt]}"
KEY_IN="${2:?missing key argument}"
INTER="${3:-}"

[ "$(id -u)" -eq 0 ] || { echo "!! run with sudo/root"; exit 1; }
command -v openssl >/dev/null || { echo "!! openssl not found"; exit 1; }
command -v nginx   >/dev/null || { echo "!! nginx not found";   exit 1; }
[ -f "$LEAF" ]   || { echo "!! leaf cert not found: $LEAF"; exit 1; }
[ -f "$KEY_IN" ] || { echo "!! key not found: $KEY_IN"; exit 1; }

# No intermediate given: fall back to the one shipped in certs/ beside this
# script. Forgetting it is the easy mistake — the chain then validates in a
# browser and fails in Java, curl and older mobiles, so nothing obvious goes
# wrong until a vendor integration does. The fallback is safe because the
# verify gate below still has to pass: if the bundled intermediate did not
# sign this leaf, the script stops rather than installing it.
#
# Unless the file already holds a chain. Many CAs email one PEM containing the
# leaf and its intermediate, and the upload screen says to leave the
# intermediate field empty for exactly that file. Adding the shipped
# intermediate to it would duplicate a certificate at best, and at worst refuse
# a perfectly good chain: the verify gate compares the shipped intermediate
# against the leaf, so a bundle from a different generation of the CA would be
# rejected for not matching a file nobody asked to use.
LEAF_HAS_CHAIN=0
if [ -z "$INTER" ]; then
  CERTS_IN_LEAF="$(grep -c -- '-----BEGIN CERTIFICATE-----' "$LEAF" || true)"
  if [ "${CERTS_IN_LEAF:-0}" -gt 1 ]; then
    LEAF_HAS_CHAIN=1
    echo ">> no intermediate given — this file already holds $CERTS_IN_LEAF certificates,"
    echo "   so it is installed as the chain, as it is."
  else
    BUNDLED="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/certs/RapidSSL_G5_TLS_RSA4096_SHA384_2022_CA1.crt"
    if [ -f "$BUNDLED" ]; then
      INTER="$BUNDLED"
      echo ">> no intermediate given — using the one shipped with the release:"
      echo "   $INTER"
    fi
  fi
fi

echo ">> validating the leaf certificate"
openssl x509 -in "$LEAF" -noout -subject -dates
if ! openssl x509 -in "$LEAF" -noout -checkend 0 >/dev/null; then
  echo "!! certificate has EXPIRED"; exit 1
fi

install -d -m 700 "$SSL_DIR"

# ---- 1. Build the certificate chain nginx will serve --------------------------
FULLCHAIN="$SSL_DIR/vendorcontracts.fullchain.crt"
if [ -n "$INTER" ] && [ -f "$INTER" ]; then
  echo ">> building fullchain (leaf + intermediate)"
  echo "   intermediate: $(openssl x509 -in "$INTER" -noout -subject 2>/dev/null | sed 's/^subject=//')"
  # The intermediate has to be the one that ISSUED this leaf. A different
  # generation of the same CA's intermediate — RapidSSL G1 where the leaf was
  # issued under G5, or the reverse — is the likely mistake when somebody is
  # handed "the new certificate", and the two are indistinguishable by eye.
  #
  # This used to warn and carry on. Carrying on means nginx -t passes (it only
  # reads the file, it does not validate the chain), nginx reloads, and the site
  # serves a chain that Java clients, older mobiles and curl reject — with one
  # WARN line, already scrolled past, as the only sign. A chain that cannot
  # validate is an outage for some callers, so it stops here instead, while the
  # old config is still live.
  if ! openssl verify -partial_chain -CAfile "$INTER" "$LEAF" >/dev/null 2>&1; then
    echo "!! this intermediate did not issue this leaf — refusing to install it."
    echo "   leaf issuer: $(openssl x509 -in "$LEAF" -noout -issuer | sed 's/^issuer=//')"
    echo "   you gave:    $(openssl x509 -in "$INTER" -noout -subject | sed 's/^subject=//')"
    echo
    echo "   Those two must match. Use the intermediate (or *.ca-bundle) that came"
    echo "   with THIS leaf; a newer one from the CA's site is for newer leaves."
    echo "   nginx has not been touched and the current certificate is still live."
    echo "   To install it anyway, re-run the same command with FORCE_CHAIN=1 set:"
    echo "     FORCE_CHAIN=1 sudo -E bash setup-https.sh <leaf> <key> <intermediate>"
    [ "${FORCE_CHAIN:-0}" = 1 ] || exit 1
    echo "   FORCE_CHAIN=1 — proceeding with a chain that does not validate."
  fi
  cat "$LEAF" "$INTER" > "$FULLCHAIN"
elif [ "$LEAF_HAS_CHAIN" = 1 ]; then
  echo ">> installing the supplied file as the chain ($CERTS_IN_LEAF certificates)"
  cp "$LEAF" "$FULLCHAIN"
else
  echo ">> NO intermediate supplied — installing the leaf ONLY."
  echo "   Re-run with the intermediate that came with the cert (a *.ca-bundle"
  echo "   or second .crt) for a complete chain."
  cp "$LEAF" "$FULLCHAIN"
fi
chmod 644 "$FULLCHAIN"

# ---- 2. Decrypt the private key (interactive passphrase if encrypted) ---------
KEY_OUT="$SSL_DIR/vendorcontracts.key"
if head -1 "$KEY_IN" | grep -q "ENCRYPTED"; then
  echo ">> decrypting the private key — enter the passphrase when prompted"
  openssl pkey -in "$KEY_IN" -out "$KEY_OUT"   # writes an unencrypted PKCS#8 key
else
  echo ">> key is already unencrypted — copying as-is"
  cp "$KEY_IN" "$KEY_OUT"
fi
chmod 600 "$KEY_OUT"
chown root:root "$KEY_OUT"

# ---- 3. Verify the key matches the certificate --------------------------------
# NOTE: use `openssl rsa -modulus` for the KEY — `openssl pkey` has no -modulus
# option (it errors "Unknown cipher: modulus" and yields an empty digest, which
# looks like a false mismatch). `openssl x509 -modulus` is correct for the cert.
echo ">> verifying key matches certificate"
CRT_MOD="$(openssl x509 -in "$LEAF"    -noout -modulus | openssl md5)"
KEY_MOD="$(openssl rsa  -in "$KEY_OUT" -noout -modulus | openssl md5)"
if [ "$CRT_MOD" != "$KEY_MOD" ]; then
  echo "!! KEY DOES NOT MATCH CERT (modulus mismatch) — aborting, nginx untouched"
  echo "   cert: $CRT_MOD"
  echo "   key : $KEY_MOD"
  rm -f "$KEY_OUT"
  exit 1
fi
echo "   OK  key and certificate match"

# ---- 4. Locate + back up the existing site config -----------------------------
if [ -d /etc/nginx/sites-available ]; then
  CONF="/etc/nginx/sites-available/cms"
  ENABLED="/etc/nginx/sites-enabled/cms"
else
  CONF="/etc/nginx/conf.d/cms.conf"
  ENABLED=""
fi
if [ -f "$CONF" ]; then
  cp -a "$CONF" "$CONF.bak.$STAMP"
  echo ">> backed up existing config to $CONF.bak.$STAMP"
fi

# ---- 5. Write the HTTP->HTTPS + HTTPS server blocks ---------------------------
# `listen 443 ssl http2;` is the version-portable form (works on nginx < 1.25,
# where the standalone `http2 on;` directive does not exist).
echo ">> writing $CONF"
cat > "$CONF" <<NGINX
# Managed by setup-https.sh — CMS on ${DOMAIN}

# Redirect all plain HTTP to HTTPS.
# NOTE: if a load balancer UPSTREAM already terminates TLS and forwards plain
# HTTP to this box, delete this first server block to avoid a redirect loop and
# keep only the :443 block (or have the LB forward to :443).
server {
    listen 80;
    listen [::]:80;
    server_name ${DOMAIN};
    return 301 https://\$host\$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name ${DOMAIN};

    ssl_certificate     ${FULLCHAIN};
    ssl_certificate_key ${KEY_OUT};
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_ciphers         HIGH:!aNULL:!MD5;
    ssl_prefer_server_ciphers on;
    ssl_session_cache   shared:SSL:10m;
    ssl_session_timeout 1d;
    add_header Strict-Transport-Security "max-age=31536000" always;

    # Security headers. Kept identical to CSP in frontend/vite.config.js, which
    # the browser specs run under, and to the block in docs/DEPLOYMENT.md;
    # tests/test_deploy_config.py fails when they differ. This copy once lacked
    # blob:, so installing a certificate stopped every contract document from
    # opening: the file is fetched with auth and shown from an object URL.
    add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob:; worker-src 'self' blob:; frame-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "DENY" always;
    add_header Referrer-Policy "no-referrer" always;

    root ${APP_ROOT};
    index index.html;

    # Uploaded contract documents can be large; allow big request bodies
    client_max_body_size 64m;

    # API + document downloads -> uvicorn
    location /api/ {
        proxy_pass http://${BACKEND};
        proxy_set_header Host              \$host;
        proxy_set_header X-Real-IP         \$remote_addr;
        proxy_set_header X-Forwarded-For   \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 300s;    # extraction/report calls can be slow
    }

    # SPA fallback for client-side routing
    location / {
        try_files \$uri \$uri/ /index.html;
    }
}
NGINX

# ---- 6. Enable + reload -------------------------------------------------------
if [ -n "$ENABLED" ]; then
  ln -sf "$CONF" "$ENABLED"
  rm -f /etc/nginx/sites-enabled/default
fi

echo ">> testing nginx configuration"
if ! nginx -t; then
  echo "!! nginx -t failed — restoring previous config"
  [ -f "$CONF.bak.$STAMP" ] && cp -a "$CONF.bak.$STAMP" "$CONF"
  exit 2
fi

echo ">> reloading nginx"
systemctl reload nginx || nginx -s reload

echo ">> verifying HTTPS locally"
# Not just "is a certificate served" — that is true of a broken chain too, which
# is what this probe used to accept. What matters is whether a client can
# validate it, so read the verify code.
PROBE="$(echo | openssl s_client -connect 127.0.0.1:443 -servername "${DOMAIN}" 2>/dev/null || true)"
if ! printf '%s' "$PROBE" | grep -q 'BEGIN CERTIFICATE'; then
  echo "   WARN local https probe served no certificate — check: journalctl -u nginx -n 30"
else
  VERIFY="$(printf '%s' "$PROBE" | grep -m1 'Verify return code' || echo 'Verify return code: unknown')"
  CHAIN_DEPTH="$(printf '%s' "$PROBE" | grep -c 'BEGIN CERTIFICATE' || true)"
  echo "   serving $CHAIN_DEPTH certificate(s) — $VERIFY"
  if printf '%s' "$VERIFY" | grep -q 'code: 0 '; then
    echo "   OK  the chain validates against this box's trust store"
  else
    echo "   NOTE this box could not validate the chain. Two different causes:"
    echo "        the chain really is incomplete, or this box simply does not"
    echo "        carry the CA's root. Settle it from a client machine:"
    echo "          echo | openssl s_client -connect ${DOMAIN}:443 -servername ${DOMAIN} 2>/dev/null | grep 'Verify return code'"
  fi
fi

echo
echo ">> done. HTTPS enabled for https://${DOMAIN}"
echo "   Verify the full chain from a CLIENT machine with:"
echo "     echo | openssl s_client -connect ${DOMAIN}:443 -servername ${DOMAIN} 2>/dev/null | grep 'Verify return code'"
if [ -z "$INTER" ] && [ "$LEAF_HAS_CHAIN" = 0 ]; then
  echo "   (Remember to re-run with the intermediate for a complete chain.)"
fi
