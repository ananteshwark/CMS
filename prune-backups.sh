#!/usr/bin/env bash
# Delete old CMS backups, keeping a floor of recent ones.
#
# Usage:  sudo bash prune-backups.sh [dest_dir] [options]
#
#   dest_dir               where backup.sh writes (default /var/backups/cms)
#   --keep N               always keep the N newest, whatever their age (default 3)
#   --older-than DAYS      additionally require a backup to be this old before
#                          it is a candidate (default 0 — no age requirement)
#   --delete               actually delete. Without it this only reports.
#   --even-if-unverified   proceed when a backup being KEPT fails its check
#   -h, --help
#
# Examples
#   sudo bash prune-backups.sh                              # report only
#   sudo bash prune-backups.sh --keep 3 --delete            # keep newest 3
#   sudo bash prune-backups.sh --keep 5 --older-than 30 --delete
#
# ---------------------------------------------------------------------------
# Why this exists when backup.sh already prunes
#
# backup.sh ends with `find -mtime +$KEEP_DAYS -exec rm -rf`. That is age-only,
# and age-only retention has no floor: if nobody takes a backup for 31 days,
# the next run deletes every backup it has — including the last good one —
# because they are all older than 30 days. The failure is silent and it lands
# at the exact moment backups had stopped being taken, which is the moment you
# most need the old ones.
#
# So the rule here is the other way round. The newest N are kept unconditionally
# and age only ever *narrows* what may go. Nothing this script does can empty
# the directory.
#
# Four more things it refuses to do, each because the alternative is a bad day:
#
#   * It will not delete without --delete. The register's documents live here
#     and nowhere else on this box; a report costs a second.
#   * It will not delete a directory it cannot identify as one of our backups.
#     A timestamped folder is not proof. A manifest and a database artefact
#     are, and anything else under dest_dir is listed and left alone rather
#     than swept up by a glob.
#   * It will not delete anything if a backup it is KEEPING fails to verify.
#     "Keep the newest 3" is worthless if the newest 3 are truncated, and that
#     is precisely when deleting the older ones destroys the last good copy.
#   * It will not run against / or a path that is not a directory.
set -euo pipefail

DEST="/var/backups/cms"
KEEP=3
OLDER_THAN=0
DO_DELETE=0
ALLOW_UNVERIFIED=0

usage() { sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

POSITIONAL_SEEN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --keep)               KEEP="${2:?--keep needs a number}"; shift 2 ;;
    --older-than)         OLDER_THAN="${2:?--older-than needs a number of days}"; shift 2 ;;
    --delete)             DO_DELETE=1; shift ;;
    --even-if-unverified) ALLOW_UNVERIFIED=1; shift ;;
    -h|--help)            usage 0 ;;
    -*)                   echo "!! unknown option: $1"; usage 1 ;;
    *)
      [ "$POSITIONAL_SEEN" = 0 ] || { echo "!! unexpected argument: $1"; usage 1; }
      DEST="$1"; POSITIONAL_SEEN=1; shift ;;
  esac
done

case "$KEEP" in ''|*[!0-9]*) echo "!! --keep must be a whole number"; exit 1 ;; esac
case "$OLDER_THAN" in ''|*[!0-9]*) echo "!! --older-than must be a whole number of days"; exit 1 ;; esac

# A floor on the floor. `--keep 0` asks to be left with nothing, which is not a
# retention policy, and on this directory it is not recoverable either.
if [ "$KEEP" -lt 1 ]; then
  echo "!! --keep must be at least 1. This directory holds the only copy of the"
  echo "   contract documents on this box; emptying it is not a thing to do by"
  echo "   accident. Remove the directory by hand if that is really the intent."
  exit 1
fi

[ -d "$DEST" ] || { echo "!! $DEST is not a directory"; exit 1; }
DEST="$(cd "$DEST" && pwd -P)"          # resolve, so the guard below is real
[ "$DEST" != "/" ] || { echo "!! refusing to operate on /"; exit 1; }

# ---- find the backups ----------------------------------------------------
# A backup is a directory holding a manifest and a database artefact, which is
# what restore.sh needs to do anything. Everything else under dest_dir is
# somebody else's and gets named rather than deleted.
BACKUPS=()
STRANGERS=()
while IFS= read -r d; do
  [ -n "$d" ] || continue
  if [ -f "$d/manifest.txt" ] && { [ -f "$d/database.dump" ] || [ -f "$d/database.sqlite" ]; }; then
    BACKUPS+=("$d")
  else
    STRANGERS+=("$(basename "$d")")
  fi
done < <(find "$DEST" -mindepth 1 -maxdepth 1 -type d | sort -r)

# Symlinks are deliberately not followed — `find -type d` does not match them,
# so one pointing at a real backup elsewhere can never be a deletion target.
# They are still named, because an unexplained link in the backup directory is
# something the person pruning should know is there.
while IFS= read -r l; do
  [ -n "$l" ] || continue
  STRANGERS+=("$(basename "$l") -> $(readlink "$l") [symlink, not followed]")
done < <(find "$DEST" -mindepth 1 -maxdepth 1 -type l | sort)

if [ "${#BACKUPS[@]}" -eq 0 ]; then
  echo "No backups found in $DEST."
  [ "${#STRANGERS[@]}" -eq 0 ] || {
    echo "Directories here that are not backups (a manifest and a database file"
    echo "are what make one), left alone:"
    printf '   %s\n' "${STRANGERS[@]}"
  }
  exit 0
fi

# Newest first. The names are YYYY-MM-DD-HHMMSS, so a reverse sort is
# chronological; mtime is not, because restoring or copying a tree touches it.
echo "Backups in $DEST: ${#BACKUPS[@]}"
echo

# ---- decide ---------------------------------------------------------------
NOW="$(date +%s)"
KEEP_LIST=()
DELETE_LIST=()
i=0
for b in "${BACKUPS[@]}"; do
  i=$((i + 1))
  age_days=0
  if ts="$(stat -c %Y "$b" 2>/dev/null)"; then
    age_days=$(( (NOW - ts) / 86400 ))
  fi
  if [ "$i" -le "$KEEP" ]; then
    KEEP_LIST+=("$b")
  elif [ "$age_days" -ge "$OLDER_THAN" ]; then
    DELETE_LIST+=("$b")
  else
    KEEP_LIST+=("$b")
  fi
done

human() { du -sh "$1" 2>/dev/null | cut -f1; }

# ---- verify what we are keeping ------------------------------------------
# Before anything is deleted, not after. An unreadable dump that is trusted is
# worse than no dump, and this is the last moment the older copies still exist.
BROKEN=()
UNVERIFIABLE=0
VERDICT=""
# Sets VERDICT to what was actually established, and returns non-zero only when
# something was read and found broken. "Not checked" and "checked and good" are
# different claims, and reporting the first as the second is how a prune script
# talks somebody into deleting their last restorable copy.
verify() {
  local b="$1" ok=1 db="unchecked" arch=0
  if [ -f "$b/database.dump" ]; then
    if command -v pg_restore >/dev/null 2>&1; then
      if pg_restore --list "$b/database.dump" >/dev/null 2>&1; then db="ok"; else db="BROKEN"; ok=0; fi
    else
      UNVERIFIABLE=1
    fi
  elif [ -f "$b/database.sqlite" ]; then
    if command -v sqlite3 >/dev/null 2>&1; then
      if [ "$(sqlite3 "$b/database.sqlite" 'PRAGMA integrity_check;' 2>/dev/null)" = "ok" ]
        then db="ok"; else db="BROKEN"; ok=0; fi
    else
      UNVERIFIABLE=1
    fi
  fi
  local f
  for f in "$b"/*.tar.gz; do
    [ -e "$f" ] || continue
    arch=$((arch + 1))
    tar -tzf "$f" >/dev/null 2>&1 || { ok=0; db="${db}"; arch=-1; break; }
  done
  if [ "$ok" = 0 ]; then
    if [ "$arch" = -1 ]; then VERDICT="!! FAILS — an archive is unreadable"
    else VERDICT="!! FAILS — the database file is unreadable"; fi
  elif [ "$db" = "ok" ]; then
    VERDICT="verified (database + ${arch} archive(s))"
  else
    VERDICT="archives ok, database NOT checked"
  fi
  return $(( 1 - ok ))
}

# Sizes in whatever unit does not round to zero, because "would free 0 MB"
# above a list of things to delete reads as a bug and gets ignored.
human_kb() {
  local kb="$1"
  if   [ "$kb" -ge 1048576 ]; then awk -v k="$kb" 'BEGIN{printf "%.1f GB", k/1048576}'
  elif [ "$kb" -ge 1024 ];    then awk -v k="$kb" 'BEGIN{printf "%.1f MB", k/1024}'
  else echo "${kb} KB"; fi
}

echo "KEEP (${#KEEP_LIST[@]}):"
for b in "${KEEP_LIST[@]}"; do
  if verify "$b"; then
    printf '   %-22s %7s  %s\n' "${b##*/}" "$(human "$b")" "$VERDICT"
  else
    printf '   %-22s %7s  %s\n' "${b##*/}" "$(human "$b")" "$VERDICT"
    BROKEN+=("${b##*/}")
  fi
done
echo

if [ "${#STRANGERS[@]}" -gt 0 ]; then
  echo "Not backups, left alone (a manifest and a database file are what make one):"
  printf '   %s\n' "${STRANGERS[@]}"
  echo
fi

if [ "${#DELETE_LIST[@]}" -eq 0 ]; then
  echo "Nothing to delete: all ${#BACKUPS[@]} backup(s) are within --keep $KEEP"
  [ "$OLDER_THAN" = 0 ] || echo "and the --older-than $OLDER_THAN day threshold."
  exit 0
fi

FREED=0
echo "DELETE (${#DELETE_LIST[@]}):"
for b in "${DELETE_LIST[@]}"; do
  kb="$(du -sk "$b" 2>/dev/null | cut -f1 || echo 0)"
  FREED=$((FREED + kb))
  printf '   %-22s %7s\n' "${b##*/}" "$(human "$b")"
done
echo
echo "Would free: $(human_kb "$FREED")"

# ---- the stop ------------------------------------------------------------
if [ "${#BROKEN[@]}" -gt 0 ] && [ "$ALLOW_UNVERIFIED" = 0 ]; then
  echo
  echo "!! Refusing to delete anything."
  echo "   These backups are being KEPT but do not verify: ${BROKEN[*]}"
  echo "   Deleting the older ones now could be throwing away the last restorable"
  echo "   copy. Take a fresh backup first, or pass --even-if-unverified if you"
  echo "   have checked and meant it."
  exit 2
fi

if [ "$UNVERIFIABLE" = 1 ]; then
  echo
  echo "   note: some checks were skipped — pg_restore/sqlite3 is not installed"
  echo "   here, so the database files were not read back. Run this on the box"
  echo "   that has them for a real check."
fi

if [ "$DO_DELETE" = 0 ]; then
  echo
  echo "Dry run. Nothing was deleted. Add --delete to go ahead."
  exit 0
fi

# ---- delete --------------------------------------------------------------
echo
for b in "${DELETE_LIST[@]}"; do
  # Belt and braces: every target must still be a direct child of the resolved
  # dest, so no symlink or odd name can take rm -rf somewhere else.
  parent="$(cd "$b/.." && pwd -P)"
  if [ "$parent" != "$DEST" ] || [ "$b" = "/" ]; then
    echo "!! $b is not directly under $DEST — skipping"
    continue
  fi
  rm -rf -- "$b"
  echo "   deleted ${b##*/}"
done
echo
echo ">> kept ${#KEEP_LIST[@]}, deleted ${#DELETE_LIST[@]}, freed $(human_kb "$FREED")"
