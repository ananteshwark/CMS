#!/usr/bin/env bash
# Update the server from the git repository, on a box that can reach it.
#
# Run ON THE SERVER.
#
# Usage:  sudo bash update-from-repo.sh [options]
#
#   --branch <name>   branch to deploy (default: the checkout's current branch,
#                     or the remote's default branch on a first clone)
#   --src <path>      where the checkout lives (default /opt/cms/src)
#   --app-dir <path>  where the app runs  (default /opt/cms/app)
#   --remote <url>    clone from here on the first run (or CMS_REMOTE)
#   --with-wheels     also vendor the wheels, so the next deploy works offline
#   --skip-certs      leave a certificate uploaded from Settings staged
#   --certs-only      install that certificate and deploy no code
#   --yes             do not ask before deploying
#   -h, --help
#
# ---------------------------------------------------------------------------
# What this does, and what it deliberately does not
#
# It does NOT reimplement deploying. package-offline.sh already turns a commit
# into exactly what deploy.sh consumes, and deploy.sh already backs up both
# halves, installs the locked dependencies, restarts, waits for /api/health
# through the migrations, verifies the served bundle, and rolls back when the
# backend does not come up. All of that is tested. A second implementation of
# it, differing in the details, is how a deploy path acquires a rollback that
# has never run.
#
# So this fetches, builds from the checkout, and hands the result to those two.
# The git part is the only genuinely new thing here.
#
# Two details the git part has to get right:
#
#   * **The build stamp.** backend/app/_build_stamp.py carries $Format:%H$
#     placeholders that `git archive` substitutes via export-subst — and
#     package-offline.sh builds from `git archive`, so the stamp is correct
#     without help. A checkout's working tree keeps the literal placeholders,
#     which is why this builds through the archive rather than copying files.
#
#   * **Never `reset --hard`.** A fast-forward that is not a fast-forward means
#     the checkout has something the branch does not, and discarding it
#     silently is worse than stopping.
#
# The wheelhouse is skipped by default: this box can reach an index, so
# deploy.sh installs from the lockfile directly and a release stops carrying
# 70 MB of wheels it will not use. Pass --with-wheels when you want a tarball
# that could also be deployed somewhere offline.
#
# ---------------------------------------------------------------------------
# The staged certificate
#
# The Certificates card in Settings validates an upload and writes it to
# backend/tls_staging/, which the backend can do as the `cms` user, and then
# stops. Installing it means writing /etc/nginx/ssl and reloading nginx, which
# the backend deliberately cannot do: a web application able to replace the TLS
# certificate of the host it runs on is a web application whose worst day is
# much worse. This script already runs as root in order to restart the service,
# so it is the right place to finish that job — the boundary being protected
# was "the web application must not install certificates", not "no script may".
#
# Three things that step has to get right:
#
#   * **Survive the code deploy.** deploy.sh rsyncs backend/ with --delete, so
#     anything under it that is not in the release is removed — tls_staging/
#     included. The files are therefore snapshotted into a root-only temporary
#     directory first, and that snapshot, the private key with it, is removed
#     on the way out whatever happened.
#
#   * **Say what it is installing.** A certificate uploaded a week ago must not
#     silently replace the one nginx is serving during an unrelated code
#     update, so the subject and expiry are printed, and named in the prompt.
#
#   * **Clear staging afterwards.** Otherwise every later update reinstalls the
#     same certificate, and the private key sits indefinitely in a directory
#     the web application can read. Only on success: a failed install leaves
#     the upload in place to retry.
set -euo pipefail

# Default to whatever the checkout is already on, and on a fresh clone to the
# remote's own default branch — never a hardcoded "main". This repository's
# default branch is not main, and main is 56 commits behind it; a script that
# assumed otherwise would quietly roll a server backwards past everything
# released since, which reads as a successful deploy right up until somebody
# notices the features are gone.
BRANCH="${CMS_BRANCH:-}"
SRC="/opt/cms/src"
APP="/opt/cms/app"
REMOTE="${CMS_REMOTE:-}"
WHEELS_FLAG="--no-wheels"
ASSUME_YES=0
DO_CERTS=1
CERTS_ONLY=0

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --branch)       BRANCH="${2:?--branch needs a name}"; shift 2 ;;
    --src)          SRC="${2:?--src needs a path}"; shift 2 ;;
    --app-dir)      APP="${2:?--app-dir needs a path}"; shift 2 ;;
    --remote)       REMOTE="${2:?--remote needs a URL}"; shift 2 ;;
    --with-wheels)  WHEELS_FLAG=""; shift ;;
    --skip-certs)   DO_CERTS=0; shift ;;
    --certs-only)   CERTS_ONLY=1; shift ;;
    --yes)          ASSUME_YES=1; shift ;;
    -h|--help)      usage 0 ;;
    *)              echo "!! unknown option: $1"; usage 1 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "!! run with sudo/root (deploy.sh restarts the service)"; exit 1; }
if [ "$CERTS_ONLY" = 0 ]; then
  for t in git npm node python3 curl; do
    command -v "$t" >/dev/null || { echo "!! $t not found — needed to build on the box"; exit 1; }
  done
fi
[ -d "$APP/backend" ] || { echo "!! no app at $APP — is --app-dir right?"; exit 1; }

if [ "$CERTS_ONLY" = 1 ] && [ "$DO_CERTS" = 0 ]; then
  echo "!! --certs-only and --skip-certs together leave nothing to do"; exit 1
fi

NEW=""
OLD=""
SKIP_CODE="$CERTS_ONLY"
SNAP=""

# What nginx is serving now: the fullchain setup-https.sh writes, whose first
# certificate is the leaf. Kept in step with tls_certs.LIVE_FULLCHAIN, and
# overridable for a box whose server block was renamed away from the default.
LIVE_CRT="${CMS_LIVE_CRT:-/etc/nginx/ssl/vendorcontracts.fullchain.crt}"

# The snapshot holds a private key, so it goes whatever happens next — a failed
# build, a rolled-back deploy, Ctrl-C.
cleanup() { if [ -n "$SNAP" ]; then rm -rf "$SNAP"; fi; }
trap cleanup EXIT

# setup-https.sh reads the bundled intermediate from certs/ beside itself, so it
# is run from a directory that has both. The checkout is preferred over this
# script's own directory: after the fast-forward below it is the newer of the
# two when this script was launched from an older extracted release.
resolve_https_script() {
  local here
  here="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
  for c in "$SRC/setup-https.sh" "$here/setup-https.sh"; do
    [ -f "$c" ] && { printf '%s' "$c"; return 0; }
  done
  return 1
}

# ---- 0. A certificate uploaded from Settings ------------------------------
# Read TLS_STAGING_DIR from the deployed configuration, as backup.sh reads the
# directories it archives — the box, not this script's idea of defaults, decides
# where things live. Sourced in a subshell: .env is written by whoever deploys,
# and a stray APP= or SRC= in it must not redirect this run.
STAGING="$(
  set -a
  if [ -f "$APP/backend/.env" ]; then . "$APP/backend/.env"; fi
  set +a
  printf '%s' "${TLS_STAGING_DIR:-}"
)"
[ -n "$STAGING" ] || STAGING="$APP/backend/tls_staging"

CERT_LEAF="$STAGING/leaf.crt"
CERT_KEY="$STAGING/privkey.key"
CERT_INTER="$STAGING/intermediate.crt"

if [ "$DO_CERTS" = 1 ]; then
  if [ -f "$CERT_LEAF" ]; then
    command -v openssl >/dev/null || { echo "!! openssl not found — needed to read the staged certificate"; exit 1; }
    if [ ! -f "$CERT_KEY" ]; then
      # stage() writes the key first, so a leaf without one means a half-written
      # or hand-edited directory. Refuse rather than guess which key to use.
      echo "!! $STAGING holds a certificate but no private key — not installing it."
      echo "   Upload the pair again from Settings → Certificates, or clear $STAGING."
      exit 1
    fi
    CERT_SUBJ="$(openssl x509 -in "$CERT_LEAF" -noout -subject | sed 's/^subject=//')"
    CERT_END="$(openssl x509 -in "$CERT_LEAF" -noout -enddate | cut -d= -f2)"

    if ! openssl x509 -in "$CERT_LEAF" -noout -checkend 0 >/dev/null 2>&1; then
      # Don't fail the code update over a stale upload — setup-https.sh would
      # refuse this at the very end, after everything else had succeeded.
      echo ">> the certificate staged in $STAGING EXPIRED on $CERT_END — not installing it."
      echo "   Discard it in Settings → Certificates and upload the current one."
      DO_CERTS=0
    fi
  fi

  if [ "$DO_CERTS" = 1 ] && [ -f "$CERT_LEAF" ]; then
    STAGED_FP="$(openssl x509 -in "$CERT_LEAF" -noout -fingerprint -sha256 | cut -d= -f2)"
    LIVE_FP=""
    if [ -f "$LIVE_CRT" ]; then
      LIVE_FP="$(openssl x509 -in "$LIVE_CRT" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2 || true)"
    fi
    if [ -n "$LIVE_FP" ] && [ "$STAGED_FP" = "$LIVE_FP" ]; then
      # Already serving exactly this certificate. Rewriting the nginx config and
      # reloading would change nothing, so clear the upload instead and stop the
      # Settings card from asking for it again.
      echo ">> nginx already serves the certificate staged in $STAGING — clearing it."
      echo "   $CERT_SUBJ"
      rm -f "$CERT_KEY" "$CERT_LEAF" "$CERT_INTER"
      DO_CERTS=0
    fi
  fi

  if [ "$DO_CERTS" = 1 ] && [ -f "$CERT_LEAF" ]; then
    # With --certs-only nothing later will produce a checkout, so the installer
    # has to be findable now rather than after a deploy that will not happen.
    if [ "$CERTS_ONLY" = 1 ]; then
      resolve_https_script >/dev/null || {
        echo "!! setup-https.sh is not at $SRC/ or beside this script — cannot install the certificate."
        echo "   Run it from the checkout, or drop --certs-only so the checkout is made first."
        exit 1; }
    fi
    SNAP="$(mktemp -d)"
    chmod 700 "$SNAP"
    install -m 600 "$CERT_KEY"  "$SNAP/privkey.key"
    install -m 600 "$CERT_LEAF" "$SNAP/leaf.crt"
    if [ -f "$CERT_INTER" ]; then install -m 600 "$CERT_INTER" "$SNAP/intermediate.crt"; fi
  else
    DO_CERTS=0
  fi
fi

if [ "$CERTS_ONLY" = 1 ] && [ -z "$SNAP" ]; then
  echo "!! --certs-only, but nothing is staged for installation."
  exit 1
fi

if [ -n "$SNAP" ]; then
  echo ">> a certificate is waiting to be installed:"
  echo "   $CERT_SUBJ"
  echo "   expires $CERT_END"
  if [ -f "$SNAP/intermediate.crt" ]; then
    echo "   with the intermediate that was uploaded with it"
  else
    echo "   no intermediate was uploaded — the one shipped in certs/ will be used"
  fi
elif [ -f "$CERT_LEAF" ]; then
  echo ">> the certificate staged in $STAGING will be left alone"
fi

# ---- 1. The checkout ------------------------------------------------------
if [ "$SKIP_CODE" = 0 ]; then
  if [ -d "$SRC/.git" ] && [ -z "$BRANCH" ]; then
    BRANCH="$(git -C "$SRC" rev-parse --abbrev-ref HEAD)"
  fi

  if [ ! -d "$SRC/.git" ]; then
    # First run. The app directory came from a tarball and is not a checkout, so
    # the source lives separately rather than being grafted onto a running app.
    [ -n "$REMOTE" ] || {
      echo "!! $SRC is not a checkout yet. Give the repository once:"
      echo "     sudo bash $0 --remote https://github.com/<owner>/<repo>.git"
      exit 1; }
    echo ">> cloning $REMOTE into $SRC (first run)"
    if [ -n "$BRANCH" ]; then
      git clone --branch "$BRANCH" "$REMOTE" "$SRC"
    else
      # No --branch: take the remote's default rather than guessing a name.
      git clone "$REMOTE" "$SRC"
      BRANCH="$(git -C "$SRC" rev-parse --abbrev-ref HEAD)"
      echo "   on the remote's default branch: $BRANCH"
    fi
  else
    echo ">> fetching origin/$BRANCH"
    git -C "$SRC" fetch origin "$BRANCH"
    git -C "$SRC" checkout "$BRANCH"
    # --ff-only: refuses rather than discarding anything the checkout has.
    git -C "$SRC" merge --ff-only "origin/$BRANCH" || {
      echo "!! $SRC cannot fast-forward to origin/$BRANCH."
      echo "   Something here is not on the branch. Look before forcing it:"
      echo "     git -C $SRC status && git -C $SRC log --oneline origin/$BRANCH..HEAD"
      exit 1; }
  fi

  NEW="$(git -C "$SRC" rev-parse --short HEAD)"
  OLD="$(grep -oE 'BUILD_COMMIT = "[0-9a-f]{7,40}"' "$APP/backend/app/_build_stamp.py" 2>/dev/null \
          | grep -oE '[0-9a-f]{7,40}' | cut -c1-7 || true)"
  echo "   $NEW — $(git -C "$SRC" log -1 --format=%s)"
  if [ -n "$OLD" ] && [ "$OLD" = "$NEW" ]; then
    # Nothing to build. A staged certificate is still worth finishing, and is
    # the whole reason somebody would run this twice in a row.
    if [ -n "$SNAP" ]; then
      echo ">> the box already runs $NEW — only the certificate left to do."
      SKIP_CODE=1
    else
      echo ">> the box is already running $NEW. Nothing to deploy."
      exit 0
    fi
  fi
fi

# ---- 2. Build, through package-offline.sh ---------------------------------
if [ "$SKIP_CODE" = 0 ]; then
  echo ">> building the release from $NEW"
  if [ "$ASSUME_YES" = 0 ]; then
    if [ -n "$SNAP" ]; then
      printf 'Deploy %s over %s AND install the certificate above? [y/N] ' "$NEW" "${OLD:-unknown}"
    else
      printf 'Deploy %s over %s on this box? [y/N] ' "$NEW" "${OLD:-unknown}"
    fi
    read -r reply
    case "$reply" in y|Y|yes|YES) ;; *) echo "stopped — nothing built or changed"; exit 0 ;; esac
  fi
  # shellcheck disable=SC2086
  ( cd "$SRC" && bash package-offline.sh $WHEELS_FLAG )
  TARBALL="$(ls -t "$SRC"/cms-offline-*.tar.gz | head -1)"
  [ -f "$TARBALL" ] || { echo "!! no tarball was produced"; exit 1; }

  # ---- 3. Deploy, through deploy.sh ---------------------------------------
  # From the checkout's copy, so a release that changes deploy.sh deploys with
  # its own version rather than the one the last release left behind.
  echo ">> deploying $(basename "$TARBALL")"
  bash "$SRC/deploy.sh" "$TARBALL" "$APP"

  # The tarball has done its job; the next run builds a fresh one and these
  # accumulate at 70 MB each when --with-wheels is used.
  rm -f "$TARBALL" "$TARBALL.sha256"
elif [ -n "$SNAP" ] && [ "$ASSUME_YES" = 0 ]; then
  printf 'Install the certificate above on this box? [y/N] '
  read -r reply
  case "$reply" in y|Y|yes|YES) ;; *) echo "stopped — nothing changed, the upload is still staged"; exit 0 ;; esac
fi

# ---- 4. The certificate, after the code it will serve ---------------------
# After, not before: setup-https.sh rewrites the whole nginx server block and
# points it at $APP/frontend/dist, and if the deploy had failed and rolled back
# we would not have touched TLS at all.
if [ -n "$SNAP" ]; then
  HTTPS_SCRIPT="$(resolve_https_script)"
  echo ">> installing the certificate ($HTTPS_SCRIPT)"
  if [ -f "$SNAP/intermediate.crt" ]; then
    bash "$HTTPS_SCRIPT" "$SNAP/leaf.crt" "$SNAP/privkey.key" "$SNAP/intermediate.crt"
  else
    bash "$HTTPS_SCRIPT" "$SNAP/leaf.crt" "$SNAP/privkey.key"
  fi
  # Only reached when that succeeded — set -e stops above otherwise, leaving the
  # upload staged so it can be retried once the reason is fixed. The key goes
  # first: if the removals were interrupted, a leaf with no key is the state
  # this script refuses to act on, rather than a key left lying about.
  rm -f "$CERT_KEY" "$CERT_LEAF" "$CERT_INTER"
  rmdir "$STAGING" 2>/dev/null || true
  echo "   installed, and $STAGING cleared"
fi

echo
if [ -n "$NEW" ] && [ "$CERTS_ONLY" = 0 ]; then
  echo ">> $APP is now running $NEW"
fi
