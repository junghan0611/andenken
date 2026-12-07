#!/usr/bin/env bash
# Enter only beneath the production sync flock. Keep FD 8 open across exec.
set -euo pipefail
. scripts/lib/corpus-custody.sh
if [ -n "${ANDENKEN_SESSION_CORPUS:-}" ]; then
  corpus_custody_acquire "$ANDENKEN_SESSION_CORPUS" candidate-build
  corpus_archive_ready "$ANDENKEN_SESSION_CORPUS" candidate-build
fi
exec node --import tsx scripts/candidate-build.ts "$@"
