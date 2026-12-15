#!/usr/bin/env bash
# Approve staged npm versions in dependency order, waiting out npm's
# automated review (E409) between attempts instead of babysitting it.
#
# Usage: scripts/approve-staged.sh <stage-id> [<stage-id> ...]
# Pass the ids in dependency order: shared first, then its dependents.
# The approval itself is interactive (npm's browser auth + 2FA) — that is
# the human gate, and it stays human.
#
# npm stage approve prompts for the one-time password only when stdout is a
# TTY (otherwise it falls back to a browser URL flow and exits with EOTP), so
# npm's stdio is never piped or redirected here.
set -euo pipefail

[ $# -gt 0 ] || { echo "usage: $0 <stage-id> [<stage-id> ...]" >&2; exit 1; }

# Is the stage id still listed as staged (i.e. not yet published/revoked)?
still_staged() {
  (npm stage list --json 2>/dev/null || true) | grep -q "$1"
}

for id in "$@"; do
  attempt=0
  while :; do
    # No pipe/redirect on npm: keeping stdout a TTY is what makes npm ask
    # for an OTP in the terminal instead of sending a browser link.
    if npm stage approve "$id"; then
      break
    fi
    if still_staged "$id"; then
      attempt=$((attempt + 1))
      if [ "$attempt" -ge 10 ]; then
        echo "giving up on $id after $attempt attempts" >&2
        exit 1
      fi
      echo "stage $id is still pending (npm's automated review may be running) — retrying in 60s" >&2
      sleep 60
    else
      # The stage is gone: either it published (check the npm view output) or
      # it was revoked. Any other failure stops the run — later packages
      # depend on this one landing.
      echo "approve failed and stage $id is no longer listed — stopping" >&2
      exit 1
    fi
  done
done
