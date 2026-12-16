#!/bin/bash
# Restore `openclaw backup sqlite create` snapshots into a copied state home, each to the path its
# manifest names, for restart-measure.sh. The CLI runs with a throwaway HOME so recording its
# outcome never creates a state database inside the copy, and with no network.
#
# Usage: sqlite-restore.sh <image> <state-home> <snapshot-dir> [snapshot-id...]
#   state-home    host directory holding the copied home (the one that contains .openclaw)
#   snapshot-dir  the --repository the snapshots were created in; every snapshot in it by default
# A target that already exists is skipped, never overwritten.
set -euo pipefail
IMAGE=$1 HOMEDIR=$2 SNAP=$3; shift 3
case "$HOMEDIR|$SNAP" in /*\|/*) ;; *) echo "refuse: give absolute paths"; exit 1 ;; esac
ids=("$@")
if [ ${#ids[@]} -eq 0 ]; then
  while IFS= read -r id; do ids+=("$id"); done < <(cd "$SNAP" && find . -mindepth 2 -maxdepth 2 -name manifest.json | cut -d/ -f2 | sort)
fi
[ ${#ids[@]} -gt 0 ] || { echo "refuse: no snapshots in $SNAP"; exit 1; }
for id in "${ids[@]}"; do
  rel=$(node -e '
    const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).database;
    if (m.role === "global") console.log(".openclaw/state/openclaw.sqlite");
    else if (m.role === "agent" && /^[a-z0-9-]+$/.test(m.agentId)) console.log(`.openclaw/agents/${m.agentId}/agent/openclaw-agent.sqlite`);
    else process.exit(1);' "$SNAP/$id/manifest.json") || { echo "refuse: $id has an unknown role"; exit 1; }
  if [ -e "$HOMEDIR/$rel" ]; then echo "skip: $rel exists"; continue; fi
  mkdir -p -m 700 "$(dirname "$HOMEDIR/$rel")"
  echo "== $id -> $rel"
  docker run --rm --network none --user "$(id -u):$(id -g)" -e HOME=/scratch \
    --tmpfs "/scratch:mode=0700,uid=$(id -u),gid=$(id -g)" \
    -v "$HOMEDIR":/copy -v "$SNAP":/snap --entrypoint openclaw "$IMAGE" \
    backup sqlite restore "/snap/$id" --target "/copy/$rel" --json
done
