#!/usr/bin/env bash

# Syncs this repo's code to the jumpbox. Safe to run repeatedly: only changed files are copied, and files
# configured on the jumpbox (db.config.json, node_modules, k6 run output) are never sent or deleted.
#
# Usage: scripts/sync-to-jumpbox.sh [--dry-run]
# Environment: JUMPBOX_HOST (default: jumpbox, an ~/.ssh/config alias), JUMPBOX_DIR (default: medplum-postgres-upgrade)

set -euo pipefail

host="${JUMPBOX_HOST:-jumpbox}"
dir="${JUMPBOX_DIR:-medplum-postgres-upgrade}"

dry_run=false
case "${1:-}" in
  '') ;;
  --dry-run) dry_run=true ;;
  *)
    echo "Usage: $0 [--dry-run]" >&2
    exit 2
    ;;
esac

cd "$(dirname "$0")/.."

# Allow-list. --delete removes stale files only inside the listed directories, never at the repo root.
paths=(
  src
  scripts
  k6
  Makefile
  package.json
  package-lock.json
  tsconfig.json
  db.config.template.json
)

# Excluded files are neither sent nor deleted on the jumpbox; k6 writes its run output next to its scripts.
rsync_opts=(
  --archive --compress --relative --delete --itemize-changes
  --exclude=.DS_Store --exclude='k6/*.csv' --exclude='k6/*.html'
)
if $dry_run; then
  rsync_opts+=(--dry-run)
fi

changes="$(rsync "${rsync_opts[@]}" "${paths[@]}" "$host:$dir/")"
if [[ -n "$changes" ]]; then
  echo "$changes"
else
  echo "Jumpbox is up to date."
fi

# Itemized lines for files sent to the remote start with '<f'
if grep -qE '^<f[^ ]* package(-lock)?\.json$' <<<"$changes"; then
  if $dry_run; then
    echo "Would run npm ci on $host"
  else
    echo "Dependencies changed; running npm ci on $host..."
    # Non-interactive SSH shells skip ~/.bashrc, so load nvm explicitly
    ssh "$host" ". \"\$HOME/.nvm/nvm.sh\" && cd $(printf '%q' "$dir") && npm ci"
  fi
fi
