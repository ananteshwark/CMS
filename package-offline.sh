#!/usr/bin/env bash
# Build the offline release tarball that deploy.sh installs.
#
# Usage:  bash package-offline.sh [commit-ish] [--with-node-modules] [--no-wheels] [--dirty]
#
# Produces  cms-offline-<short-commit>.tar.gz  (+ a .sha256 beside it) whose
# layout is exactly what deploy.sh expects:
#
#   cms-offline/
#     backend/                  the source, from `git archive`
#     backend/wheelhouse/       every Python dependency as a wheel
#     frontend/dist/            the built bundle nginx serves
#     frontend/node_modules/    only with --with-node-modules (203 MB)
#     MANIFEST.txt              what this is and what it was built from
#
# The tarball was referenced by deploy.sh, docs/DEPLOY_OFFLINE.md and the README
# long before this script existed; it was being assembled by hand, which is why
# it is worth writing down. Three things it gets right that a hand-rolled
# `tar czf` does not:
#
#   * **`git archive`, not the working tree.** The archive substitutes the
#     placeholders in backend/app/_build_stamp.py (see .gitattributes), so the
#     release carries the commit it was built from and deploy.sh can print
#     "deploying <new> over <old>". Tarring the working tree leaves the literal
#     $Format:%H$ in place and every deploy reads as "unknown-commit".
#
#   * **The frontend is built from the archived source**, not from whatever the
#     working tree happens to contain. Otherwise the bundle and the backend in
#     one tarball can come from different code.
#
#   * **The Python dependencies travel with it.** deploy.sh installs from the
#     lockfile, and an air-gapped box has no package index — so the install
#     works only as long as nothing changed, and fails the first time a release
#     adds a dependency. That is the exact failure its own comment says it
#     exists to prevent. Wheels in the tarball make it true offline.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMMIT_ISH="HEAD"
WITH_NODE_MODULES=0
WITH_WHEELS=1
ALLOW_DIRTY=0

for arg in "$@"; do
  case "$arg" in
    --with-node-modules) WITH_NODE_MODULES=1 ;;
    --no-wheels)         WITH_WHEELS=0 ;;
    --dirty)             ALLOW_DIRTY=1 ;;
    -h|--help)           sed -n '2,20p' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*)                  echo "!! unknown option: $arg" >&2; exit 64 ;;
    *)                   COMMIT_ISH="$arg" ;;
  esac
done

cd "$REPO"

# A release is identified by its commit, so it has to be a commit. Packaging
# uncommitted work produces a tarball that claims to be something it is not,
# and the claim is what deploy.sh prints and what the audit log records.
if [ "$ALLOW_DIRTY" != 1 ] && [ -n "$(git status --porcelain)" ]; then
  echo "!! the working tree has uncommitted changes."
  echo "   Commit them, or pass --dirty to build from ${COMMIT_ISH} anyway and"
  echo "   accept that the tarball will not describe what is in it."
  git status --short | sed 's/^/   /'
  exit 1
fi

COMMIT="$(git rev-parse "$COMMIT_ISH")"
SHORT="$(git rev-parse --short "$COMMIT")"
OUT="$REPO/cms-offline-${SHORT}.tar.gz"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
SRC="$STAGE/cms-offline"

echo ">> packaging ${SHORT} ($(git log -1 --format=%s "$COMMIT"))"

# ---- 1. the source, with the build stamp substituted ---------------------
echo ">> git archive"
git archive --format=tar --prefix=cms-offline/ "$COMMIT" | tar -x -C "$STAGE"

grep -q '\$Format' "$SRC/backend/app/_build_stamp.py" && {
  echo "!! _build_stamp.py still holds its placeholders — export-subst did not run."
  echo "   Check that .gitattributes marks it, and that git is recent enough."
  exit 2
}

# ---- 2. the frontend bundle, built from that source ----------------------
echo ">> building the frontend"
if [ -d "$REPO/frontend/node_modules" ]; then
  # Symlinked rather than copied: 203 MB, and the build only reads it. The link
  # is replaced or removed below so it never reaches the tarball.
  ln -s "$REPO/frontend/node_modules" "$SRC/frontend/node_modules"
else
  echo "   no node_modules in the repository — installing (needs the network)"
  (cd "$SRC/frontend" && npm ci --no-audit --no-fund)
fi
# `npm run build` is vite plus scripts/check-dist.mjs, which fails the build if
# any .mjs reaches dist — the extension nginx has no MIME type for, which broke
# the PDF viewer in production once. Packaging is the right place to catch it.
(cd "$SRC/frontend" && npm run build)

[ -d "$SRC/frontend/dist" ] || { echo "!! the build produced no dist/"; exit 2; }

# `rm -rf` handles both shapes this can be: the symlink made above, or a real
# directory left by `npm ci`. Plain `rm -f` refuses a directory and, under
# `set -e`, would take the whole packaging run down with it. Removing a symlink
# removes the link, never the 203 MB it points at.
rm -rf "$SRC/frontend/node_modules"
if [ "$WITH_NODE_MODULES" = 1 ]; then
  echo ">> copying node_modules (only needed to rebuild on the box)"
  cp -a "$REPO/frontend/node_modules" "$SRC/frontend/node_modules"
fi

# ---- 3. the Python dependencies ------------------------------------------
ABI_TAG="$(python3 -c 'import sys; print(f"cp{sys.version_info.major}{sys.version_info.minor}")')"
if [ "$WITH_WHEELS" = 1 ]; then
  echo ">> vendoring Python wheels from requirements.lock.txt"
  # The lockfile, not requirements.txt: the floors in the latter resolve
  # differently every time, so a wheelhouse built from them would not be the
  # set the release was tested against.
  #
  # --only-binary :all: on purpose. An sdist on the far side would need a
  # compiler and headers the air-gapped box does not have, and would fail at
  # install time rather than here.
  #
  # `python3 -m pip`, never a bare `pip`. On a box with more than one Python
  # the `pip` on PATH need not belong to the `python3` on PATH, and when they
  # differ this vendors wheels for the wrong interpreter: a build here once
  # produced 16 of 18 compiled wheels tagged cp313 — psycopg2, SQLAlchemy,
  # pydantic_core, Pillow, lxml — while the manifest reported Python 3.11.
  # `pip install --no-index` on the target would then find no usable wheel for
  # any of them, which is the exact failure the wheelhouse exists to prevent,
  # discovered at deploy time on a box with no way to fetch a replacement.
  mkdir -p "$SRC/backend/wheelhouse"
  python3 -m pip download --quiet --no-input --disable-pip-version-check \
      -r "$SRC/backend/requirements.lock.txt" \
      -d "$SRC/backend/wheelhouse" --only-binary :all: || {
    echo "!! could not download the wheels."
    echo "   Run this on a connected machine, or pass --no-wheels and make sure"
    echo "   the target box can already satisfy requirements.lock.txt."
    exit 3
  }
  WHEELS="$(find "$SRC/backend/wheelhouse" -name '*.whl' | wc -l | tr -d ' ')"

  # Then check it, rather than trusting that the right pip ran. Three kinds of
  # wheel tag, and only one of them is a problem:
  #
  #   py3-none-any    pure Python, installs on any interpreter.
  #   cpXY-abi3       built against the stable ABI, works on CPython >= X.Y.
  #                   protobuf ships one of these tagged cp38; it is correct on
  #                   3.11, and a check that flagged it would be a check people
  #                   learn to pass with --no-wheels.
  #   cpXYZ-cpXYZ     built for exactly that interpreter. A mismatch here is a
  #                   failed deploy.
  python3 - "$SRC/backend/wheelhouse" <<'PY' || exit 3
import re, sys
from pathlib import Path

major, minor = sys.version_info[:2]
exact = f"cp{major}{minor}"
bad = []
for whl in sorted(Path(sys.argv[1]).glob("*.whl")):
    tags = whl.stem.split("-")[2:]          # name-version-<python>-<abi>-<platform>
    if not tags or tags[0].startswith("py"):
        continue                            # pure Python
    m = re.fullmatch(r"cp(\d)(\d+)", tags[0])
    if not m:
        continue
    built = (int(m.group(1)), int(m.group(2)))
    if len(tags) > 1 and tags[1] == "abi3":
        # Stable ABI: forward compatible from the version it was built against.
        if built <= (major, minor):
            continue
        bad.append((whl.name, f"stable ABI from {tags[0]}, newer than {exact}"))
    elif tags[0] != exact:
        bad.append((whl.name, f"built for {tags[0]}, not {exact}"))

if bad:
    print(f"!! these wheels do not fit Python {major}.{minor} ({exact}):")
    for name, why in bad:
        print(f"     {name}\n       {why}")
    print("   The target installs with --no-index and cannot fetch a replacement,")
    print("   so shipping these is a deploy that fails on the box. Build with the")
    print("   interpreter the target runs, or pass --no-wheels deliberately.")
    sys.exit(1)
PY
  echo "   $WHEELS wheels ($ABI_TAG)"
else
  WHEELS=0
fi

# ---- 4. say what this is -------------------------------------------------
# Read by a person deciding whether the file in front of them is the release
# they meant to deploy — which, on a box with no git, is the only way to tell.
{
  echo "CMS offline release"
  echo
  echo "commit:        $COMMIT"
  echo "subject:       $(git log -1 --format=%s "$COMMIT")"
  echo "committed:     $(git log -1 --format=%cI "$COMMIT")"
  echo "packaged:      $(date -u +%Y-%m-%dT%H:%M:%SZ) (UTC)"
  echo "packaged on:   $(uname -s) $(uname -m)"
  echo "python:        $(python3 -V 2>&1)"
  echo "node:          $(node -v 2>/dev/null || echo 'not present')"
  echo
  echo "contains:"
  echo "  backend/                  source"
  if [ "$WHEELS" != 0 ]; then
    echo "  backend/wheelhouse/       $WHEELS wheels (linux $(uname -m), $ABI_TAG — must match the target)"
  else
    echo "  backend/wheelhouse/       NOT INCLUDED (--no-wheels)"
  fi
  echo "  frontend/dist/            the built bundle nginx serves"
  [ "$WITH_NODE_MODULES" = 1 ] \
    && echo "  frontend/node_modules/    present (rebuild on the box)" \
    || echo "  frontend/node_modules/    NOT INCLUDED — dist is what is served"
  echo
  echo "install with:  sudo bash deploy.sh $(basename "$OUT")"
} > "$SRC/MANIFEST.txt"

# ---- 5. the tarball ------------------------------------------------------
echo ">> writing $(basename "$OUT")"
tar -czf "$OUT" -C "$STAGE" cms-offline
( cd "$(dirname "$OUT")" && sha256sum "$(basename "$OUT")" > "$(basename "$OUT").sha256" )

# ---- 6. check it is what deploy.sh will look for -------------------------
# A tarball that unpacks to the wrong shape fails on the box, at the one moment
# nobody wants to be debugging a packaging script.
echo ">> verifying the archive"
LIST="$(tar -tzf "$OUT")"
for required in \
  "cms-offline/backend/app/main.py" \
  "cms-offline/backend/app/_build_stamp.py" \
  "cms-offline/backend/requirements.lock.txt" \
  "cms-offline/frontend/dist/index.html" \
  "cms-offline/MANIFEST.txt"
do
  grep -qx "$required" <<<"$LIST" || { echo "   FAIL missing $required"; exit 2; }
  echo "   OK   $required"
done
grep -q "^cms-offline/frontend/dist/assets/" <<<"$LIST" \
  || { echo "   FAIL dist has no assets"; exit 2; }
echo "   OK   frontend/dist/assets"

echo
echo "$(du -h "$OUT" | cut -f1)  $(basename "$OUT")"
cat "$OUT.sha256"
echo
echo "Copy both files to the box, then:  sudo bash deploy.sh $(basename "$OUT")"
