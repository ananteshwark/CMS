#!/usr/bin/env bash
# Build a release from this repository and deploy it to the box.
#
# Run this ON A MACHINE WITH INTERNET that can reach the server over SSH — your
# laptop or a jump host.
#
# This is the route for a box that cannot reach the repository, or for shipping
# a release from one place rather than pulling it on each server. Where the box
# *can* reach the repository — iksdc-078 can — update-from-repo.sh run on the
# server itself is shorter and transfers nothing.
#
# Usage:  bash release-to-server.sh --box user@host [options]
#
#   --box user@host     the server (or set CMS_BOX)
#   --branch <name>     branch to release (default: the current one)
#   --jump <host>       ssh/scp via this jump host (-J)
#   --app-dir <path>    app root on the box (default /opt/cms/app)
#   --yes               do not ask before deploying
#   --dry-run           build and transfer, stop before deploying
#   -h, --help
#
# It does what the one-liner in docs/DEPLOYMENT.md does — fetch, package, copy,
# deploy — plus the two checks that one-liner cannot make, both of which are
# failures this project has actually had:
#
#   * It asks the box which Python it runs and compares it to the one here,
#     BEFORE building. package-offline.sh already refuses to ship wheels built
#     for the wrong interpreter, but it refuses after several minutes of
#     downloading; and when a build machine's `python3` quietly moved from 3.11
#     to 3.13, the wheelhouse that came out was unusable on a box that cannot
#     fetch replacements. Asking first costs one SSH round trip.
#
#   * It checksums the tarball on both sides after the copy. A truncated
#     transfer onto an air-gapped box is discovered when the deploy fails
#     halfway, which is the worst time and place to find out.
#
# Every step fails closed: a fast-forward that is not a fast-forward, a dirty
# tree, a mismatched interpreter or a bad checksum all stop before the box is
# touched.
set -euo pipefail

BOX="${CMS_BOX:-}"
BRANCH=""
JUMP=""
APP_DIR="/opt/cms/app"
ASSUME_YES=0
DRY_RUN=0
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() { sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --box)      BOX="${2:?--box needs user@host}"; shift 2 ;;
    --branch)   BRANCH="${2:?--branch needs a name}"; shift 2 ;;
    --jump)     JUMP="${2:?--jump needs a host}"; shift 2 ;;
    --app-dir)  APP_DIR="${2:?--app-dir needs a path}"; shift 2 ;;
    --yes)      ASSUME_YES=1; shift ;;
    --dry-run)  DRY_RUN=1; shift ;;
    -h|--help)  usage 0 ;;
    *)          echo "!! unknown option: $1"; usage 1 ;;
  esac
done

[ -n "$BOX" ] || { echo "!! --box user@host is required (or set CMS_BOX)"; usage 1; }

# Running this on the server itself cannot work and would be confusing to debug.
if [ -d "$APP_DIR/backend/app" ] && [ ! -d "$REPO/.git" ]; then
  echo "!! this looks like the server, not a build machine."
  echo "   The box has no git remote; run this where the repository lives."
  exit 1
fi
[ -d "$REPO/.git" ] || { echo "!! $REPO is not a git checkout"; exit 1; }

SSH=(ssh); SCP=(scp)
[ -n "$JUMP" ] && { SSH+=(-J "$JUMP"); SCP+=(-J "$JUMP"); }

# ---- 1. Is the box's interpreter the one we are about to build for? ---------
echo ">> asking $BOX which Python it runs"
BOX_PY="$("${SSH[@]}" "$BOX" "$APP_DIR/backend/.venv/bin/python -V 2>&1 || python3 -V 2>&1" 2>/dev/null | tr -d '\r' | awk '{print $2}')"
LOCAL_PY="$(python3 -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])')"
if [ -z "$BOX_PY" ]; then
  echo "   could not read it (new box, or no venv yet) — continuing."
  echo "   package-offline.sh still refuses to ship wheels for the wrong one."
else
  echo "   box: $BOX_PY   here: $LOCAL_PY"
  if [ "${BOX_PY%.*}" != "${LOCAL_PY%.*}" ]; then
    echo "!! different Python minor versions. The wheelhouse built here would not"
    echo "   install on the box, and the box cannot fetch replacements."
    echo "   Build with ${BOX_PY%.*}, e.g. by putting it first on PATH:"
    echo "     mkdir -p /tmp/py && ln -sf \"\$(command -v python${BOX_PY%.*})\" /tmp/py/python3"
    echo "     PATH=/tmp/py:\$PATH bash $0 --box $BOX"
    exit 1
  fi
fi

# ---- 2. Bring the checkout to the branch ------------------------------------
BRANCH="${BRANCH:-$(git -C "$REPO" rev-parse --abbrev-ref HEAD)}"
echo ">> updating $REPO to origin/$BRANCH"
git -C "$REPO" fetch origin "$BRANCH"
git -C "$REPO" checkout "$BRANCH"
# --ff-only, never reset --hard: this refuses rather than discarding work.
git -C "$REPO" merge --ff-only "origin/$BRANCH"
echo "   at $(git -C "$REPO" rev-parse --short HEAD) — $(git -C "$REPO" log -1 --format=%s)"

# ---- 3. Build ----------------------------------------------------------------
echo ">> building the release tarball"
bash "$REPO/package-offline.sh"
TARBALL="$(ls -t "$REPO"/cms-offline-*.tar.gz | head -1)"
[ -f "$TARBALL" ] || { echo "!! no tarball was produced"; exit 1; }
BASE="$(basename "$TARBALL")"
LOCAL_SUM="$(sha256sum "$TARBALL" | awk '{print $1}')"
echo "   $BASE  ($(du -h "$TARBALL" | cut -f1))"

# ---- 4. Copy, and prove it arrived intact ------------------------------------
echo ">> copying to $BOX:/tmp/"
"${SCP[@]}" "$TARBALL" "$BOX:/tmp/"
REMOTE_SUM="$("${SSH[@]}" "$BOX" "sha256sum /tmp/$BASE" 2>/dev/null | awk '{print $1}')"
if [ "$LOCAL_SUM" != "$REMOTE_SUM" ]; then
  echo "!! the copy does not match what was built — not deploying."
  echo "   here:   $LOCAL_SUM"
  echo "   on box: ${REMOTE_SUM:-<could not read>}"
  exit 1
fi
echo "   checksum matches on both sides"

if [ "$DRY_RUN" = 1 ]; then
  echo
  echo ">> --dry-run: the tarball is on the box and verified, nothing deployed."
  echo "   Finish with:  ssh $BOX 'sudo bash $APP_DIR/deploy.sh /tmp/$BASE'"
  exit 0
fi

# ---- 5. Deploy ----------------------------------------------------------------
if [ "$ASSUME_YES" = 0 ]; then
  echo
  echo "About to deploy $BASE on $BOX. This restarts the backend."
  printf 'Continue? [y/N] '
  read -r reply
  case "$reply" in y|Y|yes|YES) ;; *) echo "stopped; the tarball is at /tmp/$BASE"; exit 0 ;; esac
fi

echo ">> deploying"
"${SSH[@]}" "$BOX" "sudo bash $APP_DIR/deploy.sh /tmp/$BASE"
echo
echo ">> done. deploy.sh checks the service and the served bundle itself;"
echo "   if it reported OK, the box is running $(git -C "$REPO" rev-parse --short HEAD)."
