#!/usr/bin/env bash
# Weekly refresh: download the latest MusicBrainz dump, extract the tables we
# need, and (re)populate the candidate backlog in Neon, all in one Node process
# (the same code the container runs). CANDIDATE_LIMIT caps the backlog so
# dev/staging stay tiny; prod leaves it unset for the full catalog.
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

# Remove the (large) dump scratch on exit; run_job calls this alongside the lock
# release, so a killed run never leaves the ~20GB dump behind.
job_cleanup() { rm -rf "$SCRATCH"; }

job() {
  rm -rf "$SCRATCH"

  pnpm --dir "$RANDOMIFY_REPO" --filter @randomify/pipeline... build

  migrate_schema
  # Extracting the full MusicBrainz candidate set builds a large in-memory array
  # (prioritize needs the whole set at once), which overran Node's ~4GB default
  # heap and aborted (SIGABRT / OOM) as the dump grew. This box has 36GB, so give
  # the step a generous heap. If it ever overruns this too, stream the extract.
  MB_CANDIDATE_LIMIT="${CANDIDATE_LIMIT:-}" \
    DATABASE_URL="$DATABASE_URL" \
    NODE_OPTIONS="--max-old-space-size=12288" \
    pnpm --dir "$RANDOMIFY_REPO" --filter @randomify/pipeline refresh "$SCRATCH"
}

run_job "$ENV" refresh job
