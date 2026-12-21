#!/usr/bin/env bash
# Offline deploy for the air-gapped CMS box (tarball-only, no git remote).
#
# Usage:  sudo bash deploy.sh <cms-offline-*.tar.gz> [app_dir] [backend_port]
#   app_dir      defaults to /opt/cms/app
#   backend_port defaults to 8000
#
# Extracts the release, updates BOTH halves (backend + prebuilt frontend/dist),
# backs up the current ones, restarts the service, reloads nginx, then verifies
# the new routes and the served bundle. Fails loudly if the update didn't take,
# so a stale deploy can never silently serve old code.
set -euo pipefail

TARBALL="${1:?usage: sudo bash deploy.sh <cms-offline-*.tar.gz> [app_dir] [backend_port]}"
APP="${2:-/opt/cms/app}"
PORT="${3:-8000}"
# How long to give the backend to answer /api/health after a restart. Migrations
# run on boot, and on a large register a new index can take minutes — a slow
# migration should not look identical to a crash and trigger a rollback of a
# release that was going to come up fine. Raise it for a big upgrade:
#   HEALTH_TIMEOUT=600 sudo -E bash deploy.sh <tarball>
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-40}"
STAMP="$(date +%Y-%m-%d-%H%M)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

# Runtime state that lives under backend/ but is no part of a release: the
# virtualenv, secrets, uploaded documents, letterhead artwork, the database,
# logs, and a TLS certificate staged from Settings → Certificates. `rsync
# --delete` removes whatever the release does not carry, so each of these needs
# an exclude. Leaving out `letterheads/` once put every business unit back on
# plain paper; leaving out `tls_staging/` would delete an uploaded certificate
# between the upload and the install step that is meant to pick it up.
#
# One list, used by both the deploy and the rollback below — they were two
# copies of it, which is how one of them ends up a line behind the other.
KEEP_RUNTIME=(
  --exclude 'venv/' --exclude '.venv/' --exclude '.env' --exclude '*.env'
  --exclude '__pycache__/' --exclude '*.pyc'
  --exclude 'manual_uploads/' --exclude 'attachments/' --exclude 'uploads/'
  --exclude 'letterheads/' --exclude 'tls_staging/'
  --exclude 'data/' --exclude 'logs/' --exclude '*.log' --exclude '*.sqlite*'
)

echo ">> extracting $TARBALL"
tar -xzf "$TARBALL" -C "$STAGE"
SRC="$STAGE/cms-offline"
[ -d "$SRC/backend" ] && [ -d "$SRC/frontend/dist" ] || {
  echo "!! tarball is missing backend/ or frontend/dist/ — wrong file?"; exit 1; }

# Which commit is on the box now, and which one is in the tarball. `git archive`
# substitutes these at release time via export-subst (see .gitattributes), so
# they identify the running server exactly. Printing both turns "did that
# actually deploy?" into something you can read off the screen.
commit_of() { grep -oE 'BUILD_COMMIT = "[0-9a-f]{7,40}"' "$1" 2>/dev/null | grep -oE '[0-9a-f]{7,40}' || true; }
OLD_COMMIT="$(commit_of "$APP/backend/app/_build_stamp.py")"
NEW_COMMIT="$(commit_of "$SRC/backend/app/_build_stamp.py")"
echo ">> deploying ${NEW_COMMIT:-unknown-commit} over ${OLD_COMMIT:-unknown-commit}"
if [ -n "$NEW_COMMIT" ] && [ "$NEW_COMMIT" = "$OLD_COMMIT" ]; then
  echo "   note: same commit as the running release — this is a redeploy, not an upgrade"
fi

# ---- Preconditions -------------------------------------------------------
# Everything below this point modifies the running install. Everything above it
# is reversible by walking away. So the checks that can be made without touching
# anything are made here, first.
VENV="$APP/backend/venv"
[ -d "$VENV" ] || VENV="$APP/venv"
ENV_FILE="$APP/backend/.env"

# The app refuses to start without JWT_SECRET (see backend/app/config.py). A
# first deploy onto a fresh box would otherwise fail the health check with no
# obvious cause, so generate one here — and never touch an existing value,
# because rewriting it would sign every user out. Done before the configuration
# check below, so that check does not report a secret this script is about to
# create.
if [ -f "$ENV_FILE" ] && grep -qE '^JWT_SECRET=.+' "$ENV_FILE"; then
  echo ">> JWT_SECRET already configured — leaving it alone"
else
  echo ">> generating a JWT_SECRET into $ENV_FILE"
  SECRET="$(openssl rand -hex 32)"
  touch "$ENV_FILE"
  if grep -qE '^JWT_SECRET=' "$ENV_FILE"; then
    sed -i "s|^JWT_SECRET=.*|JWT_SECRET=${SECRET}|" "$ENV_FILE"
  else
    printf '\nJWT_SECRET=%s\n' "$SECRET" >> "$ENV_FILE"
  fi
  chown cms:cms "$ENV_FILE" 2>/dev/null || true
  chmod 600 "$ENV_FILE"
fi

# Will the new release accept this box's configuration? Asked by importing the
# new app.config under the existing virtualenv, with the real .env: that runs
# the release's own validate(), so this check cannot drift from the rules it is
# checking, and it gains any new requirement the release introduces for free.
#
# The .env is copied into the staged tree because config.py calls load_dotenv(),
# which reads from the working directory. $SRC is a mktemp directory the trap
# removes, so the copy does not outlive the run.
if [ -x "$VENV/bin/python" ] && [ -f "$ENV_FILE" ]; then
  echo ">> checking the configuration this release will run under"
  cp "$ENV_FILE" "$SRC/backend/.env"
  if ( cd "$SRC/backend" && "$VENV/bin/python" -c "import app.config" ) 2>"$STAGE/config.err"; then
    echo "   OK   $ENV_FILE satisfies this release"
  elif grep -q "Refusing to start" "$STAGE/config.err"; then
    # A configuration fault, stated by the app in its own words. Reported now,
    # with nothing copied and the running service untouched — rather than after
    # a backup, a full rsync, a dependency install, a restart that fails and a
    # rollback, which is how this used to surface.
    echo "!! this release will not start with the configuration on this box:"
    echo
    sed -n '/Refusing to start/,$p' "$STAGE/config.err" | sed 's/^/   /'
    echo
    echo "   Nothing has been changed. Fix $ENV_FILE and run this again."
    exit 5
  else
    # Anything else — an import error under an older virtualenv, say — is not a
    # verdict on the configuration. The dependency install below may well fix
    # it, so this is a note rather than a refusal.
    echo "   note: could not check the configuration (the dependency install below may resolve this)"
    sed -n '$p' "$STAGE/config.err" | sed 's/^/   /'
  fi
fi

echo ">> backing up current backend + dist to $APP.bak.$STAMP"
mkdir -p "$APP.bak.$STAMP/frontend"
[ -d "$APP/backend" ]        && cp -a "$APP/backend"        "$APP.bak.$STAMP/"          || true
[ -d "$APP/frontend/dist" ]  && cp -a "$APP/frontend/dist"  "$APP.bak.$STAMP/frontend/" || true

# What the service said as it died. The old script printed the journalctl
# command instead of its output, which means the one thing needed to diagnose a
# failed deploy was one more round trip away — and on a box being watched over
# somebody\'s shoulder, it is the round trip that does not happen.
show_journal() {
  echo
  echo "---- last ${1:-40} lines from cms-backend ----------------------------------"
  journalctl -u cms-backend -n "${1:-40}" --no-pager 2>/dev/null \
    || echo "   (journalctl unavailable — try: journalctl -u cms-backend -n 60)"
  echo "---------------------------------------------------------------------------"
  echo
}

# Put the previous release back and restart. Called on any failure after the
# new code is in place — the old script left the box broken and printed where
# the backup was, which is the least useful moment to be reading a path.
#
# Deliberately does NOT undo migrations. They are additive by design (new
# nullable columns, new tables), so the previous release runs fine against the
# newer schema; trying to reverse them is how a rollback turns into data loss.
#
# The virtualenv is left on the newer dependencies too. They are a superset of
# what the previous release needs, and reinstalling under an outage adds
# minutes and another way to fail.
rollback() {
  echo "!! rolling back to ${OLD_COMMIT:-the previous release} ($APP.bak.$STAMP)"
  if [ -d "$APP.bak.$STAMP/backend" ]; then
    rsync -a --delete "${KEEP_RUNTIME[@]}" \
      "$APP.bak.$STAMP/backend/" "$APP/backend/"
  fi
  [ -d "$APP.bak.$STAMP/frontend/dist" ] && \
    rsync -a --delete "$APP.bak.$STAMP/frontend/dist/" "$APP/frontend/dist/"
  chown -R cms:cms "$APP" 2>/dev/null || true
  systemctl restart cms-backend
  for _i in $(seq 1 "$HEALTH_TIMEOUT"); do
    if curl -fsS "http://localhost:${PORT}/api/health" >/dev/null 2>&1; then
      nginx -s reload 2>/dev/null || systemctl reload nginx || true
      echo "!! rolled back and healthy. The failed release is NOT deployed."
      return 0
    fi
    sleep 1
  done
  echo "!!!! ROLLBACK FAILED — the service is down."
  # Both releases refusing to start is itself the diagnosis, and it is worth
  # saying out loud: the previous release ran on this box until minutes ago, so
  # if it will not start now, what changed is not the code. A schema the new
  # release migrated, a configuration edit, a dependency the install replaced —
  # those are where to look, and a rollback cannot undo any of them.
  echo "     The previous release will not start either. It was running until"
  echo "     this deploy, so the fault is very likely NOT in the code: look at"
  echo "     the database schema, $ENV_FILE, or the installed dependencies."
  echo "     A rollback restores files; it does not undo a migration."
  echo "     The previous release is still at $APP.bak.$STAMP"
  show_journal 60
  return 1
}

echo ">> copying backend + frontend/dist into place"
# KEEP_RUNTIME (top of this file) is what stops --delete from taking runtime
# state with it. Letting it do that is what took the service down once.
rsync -a --delete "${KEEP_RUNTIME[@]}" "$SRC/backend/" "$APP/backend/"
mkdir -p "$APP/frontend/dist"
rsync -a --delete "$SRC/frontend/dist/" "$APP/frontend/dist/"
# node_modules is only needed if you ever rebuild on the box; copy when shipped.
[ -d "$SRC/frontend/node_modules" ] && \
  rsync -a --delete "$SRC/frontend/node_modules/" "$APP/frontend/node_modules/" || true
chown -R cms:cms "$APP" 2>/dev/null || true

# ---- Python dependencies -------------------------------------------------
# This script used to rsync code and restart, never installing anything. Every
# deploy therefore ran new code against whatever happened to already be in the
# venv: a release that added a dependency started throwing ImportError at
# runtime, and an optional provider that was never installed looked like a
# broken API key. Install from the lockfile so the box runs the versions the
# release was tested against.
if [ -x "$VENV/bin/pip" ]; then
  REQ="$APP/backend/requirements.lock.txt"
  [ -f "$REQ" ] || REQ="$APP/backend/requirements.txt"
  # An air-gapped box has no package index. Installing straight from the
  # lockfile therefore only works while every pin is already satisfied — and
  # fails the first time a release adds or bumps a dependency, which is the
  # exact case this install step was added for. package-offline.sh ships the
  # wheels alongside the code; when they are there, install from them and from
  # nothing else, so the deploy can neither reach out nor silently resolve a
  # version that was never tested.
  WHEELHOUSE="$APP/backend/wheelhouse"
  if [ -d "$WHEELHOUSE" ] && [ -n "$(ls -A "$WHEELHOUSE" 2>/dev/null)" ]; then
    echo ">> installing Python dependencies from the bundled wheelhouse"
    PIP_SOURCE=(--no-index --find-links "$WHEELHOUSE")
  else
    echo ">> installing Python dependencies from $(basename "$REQ") (no wheelhouse in this release)"
    PIP_SOURCE=()
  fi
  "$VENV/bin/pip" install --quiet --no-input --disable-pip-version-check \
      "${PIP_SOURCE[@]}" -r "$REQ" || {
    echo "!! dependency install failed — not restarting; the running service is untouched"
    [ -d "$WHEELHOUSE" ] || echo "   this release carries no wheelhouse; on an air-gapped box, build it with package-offline.sh"
    exit 3
  }
else
  echo "!! no virtualenv found at $VENV — skipping dependency install"
  echo "   the service may fail to start if this release added a dependency"
fi

echo ">> restarting cms-backend (runs additive migrations on boot)"
systemctl restart cms-backend

echo ">> waiting up to ${HEALTH_TIMEOUT}s for the backend to become healthy (migrations run on boot)…"
up=0
for i in $(seq 1 "$HEALTH_TIMEOUT"); do
  if curl -fsS "http://localhost:${PORT}/api/health" >/dev/null 2>&1; then up=1; break; fi
  sleep 1
done
if [ "$up" != 1 ]; then
  echo "!! backend did not become healthy within ${HEALTH_TIMEOUT}s."
  echo "   'Refusing to start' names a configuration or schema problem in $ENV_FILE"
  echo "   or the database. A long 'Migration:' run instead means it needs longer:"
  echo "   re-run with  HEALTH_TIMEOUT=600 sudo -E bash deploy.sh $(basename "$TARBALL")"
  show_journal 40
  rollback || exit 4
  exit 2
fi

echo ">> reloading nginx"
nginx -s reload 2>/dev/null || systemctl reload nginx || true

echo ">> verifying new backend routes"
fail=0
for p in /api/clauses/curated /api/clauses/curate /api/settings/prompt-catalog /api/settings/page-access /api/authoring/field-policy; do
  if curl -fsS "http://localhost:${PORT}/openapi.json" | grep -q "$p"; then
    echo "   OK   $p"
  else
    echo "   FAIL $p missing — backend did not update"; fail=1
  fi
done
if [ "$fail" != 0 ]; then
  echo "!! backend verification failed — the new code is not serving the routes it should"
  rollback || exit 4
  exit 2
fi

echo ">> checking the served frontend bundle"
# stderr silenced: nginx not answering here is reported by the WARN below, and
# a raw curl error above it reads as a failure in a deploy that succeeded.
ASSET="$(curl -fsS http://localhost/ 2>/dev/null | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' | head -1 || true)"
if [ -n "$ASSET" ] && curl -fsS "http://localhost/$ASSET" | grep -q "Compact to 5"; then
  echo "   OK   served frontend is current"
else
  echo "   WARN served frontend looks stale or cached — hard-refresh the browser (Ctrl+Shift+R)"
fi

echo ">> done. Running ${NEW_COMMIT:-unknown-commit}. Backup at $APP.bak.$STAMP"
