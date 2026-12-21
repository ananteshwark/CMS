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

usage() { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --branch)       BRANCH="${2:?--branch needs a name}"; shift 2 ;;
    --src)          SRC="${2:?--src needs a path}"; shift 2 ;;
    --app-dir)      APP="${2:?--app-dir needs a path}"; shift 2 ;;
    --remote)       REMOTE="${2:?--remote needs a URL}"; shift 2 ;;
    --with-wheels)  WHEELS_FLAG=""; shift ;;
    --yes)          ASSUME_YES=1; shift ;;
    -h|--help)      usage 0 ;;
    *)              echo "!! unknown option: $1"; usage 1 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "!! run with sudo/root (deploy.sh restarts the service)"; exit 1; }
for t in git npm node python3 curl; do
  command -v "$t" >/dev/null || { echo "!! $t not found — needed to build on the box"; exit 1; }
done
[ -d "$APP/backend" ] || { echo "!! no app at $APP — is --app-dir right?"; exit 1; }

# ---- 1. The checkout ------------------------------------------------------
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
  echo ">> the box is already running $NEW. Nothing to deploy."
  exit 0
fi

# ---- 2. Build, through package-offline.sh ---------------------------------
echo ">> building the release from $NEW"
if [ "$ASSUME_YES" = 0 ]; then
  printf 'Deploy %s over %s on this box? [y/N] ' "$NEW" "${OLD:-unknown}"
  read -r reply
  case "$reply" in y|Y|yes|YES) ;; *) echo "stopped — nothing built or changed"; exit 0 ;; esac
fi
# shellcheck disable=SC2086
( cd "$SRC" && bash package-offline.sh $WHEELS_FLAG )
TARBALL="$(ls -t "$SRC"/cms-offline-*.tar.gz | head -1)"
[ -f "$TARBALL" ] || { echo "!! no tarball was produced"; exit 1; }

# ---- 3. Deploy, through deploy.sh -----------------------------------------
# From the checkout's copy, so a release that changes deploy.sh deploys with
# its own version rather than the one the last release left behind.
echo ">> deploying $(basename "$TARBALL")"
bash "$SRC/deploy.sh" "$TARBALL" "$APP"

# The tarball has done its job; the next run builds a fresh one and these
# accumulate at 70 MB each when --with-wheels is used.
rm -f "$TARBALL" "$TARBALL.sha256"
echo
echo ">> $APP is now running $NEW"
