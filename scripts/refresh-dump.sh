#!/usr/bin/env bash
# Weekly refresh: download the latest MusicBrainz dump, extract the tables we
# need, and (re)populate the candidate backlog in Neon. CANDIDATE_LIMIT caps the
# backlog so dev/staging stay tiny; prod leaves it unset for the full catalog.
#
# Self-cleaning: nukes the scratch dir BEFORE starting (leftovers from a killed
# run) and again on exit (trap), so the ~20GB dump never accumulates on disk.
set -euo pipefail
ENV="${1:?usage: refresh-dump.sh <dev|staging|production>}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$DIR/lib.sh"
load_env "$ENV"

SCRATCH="$RANDOMIFY_REPO/data/musicbrainz/scratch-$ENV"
# Entity tables from the core dump. genre is a core entity (NOT in the derived
# dump), so it must be extracted here alongside the other entities.
TABLES=(recording isrc artist artist_credit_name track medium release release_group area language genre l_recording_url l_release_url url)
# Year (release_group_meta) and tag votes (tag/release_group_tag) live in the
# derived dump, extracted into the same mbdump/ dir; both treated as optional.
DERIVED_TABLES=(release_group_meta tag release_group_tag)

# Remove the (large) dump scratch on exit; run_job calls this alongside the lock
# release, so a killed run never leaves the ~20GB dump behind.
job_cleanup() { rm -rf "$SCRATCH"; }

job() {
  rm -rf "$SCRATCH"
  mkdir -p "$SCRATCH"

  extract_tables() {
    local archive="$1" members=() t f
    shift
    for t in "$@"; do
      [[ "$t" =~ ^[a-z_]+$ ]] || { echo "bad table name: $t" >&2; return 1; }
      members+=("mbdump/$t")
    done
    tar xjf "$archive" -C "$SCRATCH" --no-same-owner "${members[@]}"
    [[ -d "$SCRATCH/mbdump" && ! -L "$SCRATCH/mbdump" ]] || { echo "mbdump is not a plain directory" >&2; return 1; }
    for t in "$@"; do
      f="$SCRATCH/mbdump/$t"
      [[ -f "$f" && ! -L "$f" ]] || { echo "extracted $t is not a regular file" >&2; return 1; }
    done
  }

  # Verified download: SHA256SUMS is checked against the pinned MetaBrainz key,
  # then each archive against SHA256SUMS. Any mismatch aborts before extraction.
  pnpm --dir "$RANDOMIFY_REPO" --filter @randomify/pipeline... build
  pnpm --dir "$RANDOMIFY_REPO" --filter @randomify/pipeline fetch-dump "$SCRATCH"

  extract_tables "$SCRATCH/mbdump.tar.bz2" "${TABLES[@]}"
  rm -f "$SCRATCH/mbdump.tar.bz2" # free the compressed dump immediately

  # Derived dump (year + genres).
  extract_tables "$SCRATCH/mbdump-derived.tar.bz2" "${DERIVED_TABLES[@]}"
  rm -f "$SCRATCH/mbdump-derived.tar.bz2"

  migrate_schema
  # Extracting the full MusicBrainz candidate set builds a large in-memory array
  # (prioritize needs the whole set at once), which overran Node's ~4GB default
  # heap and aborted (SIGABRT / OOM) as the dump grew. This box has 36GB, so give
  # the step a generous heap. If it ever overruns this too, stream the extract.
  MB_DUMP_DIR="$SCRATCH/mbdump" \
    MB_CANDIDATE_LIMIT="${CANDIDATE_LIMIT:-}" \
    DATABASE_URL="$DATABASE_URL" \
    NODE_OPTIONS="--max-old-space-size=12288" \
    pnpm --dir "$RANDOMIFY_REPO" --filter @randomify/pipeline refresh-backlog
}

run_job "$ENV" refresh job
