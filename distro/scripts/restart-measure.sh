#!/bin/bash
# Measure gateway start and restart times on a copy of a state home, with no route out of the host.
#
# Usage: restart-measure.sh <image> <state-home> <container-home> <results-dir> [restarts]
#   state-home      host directory holding the copied home (the one that contains .openclaw)
#   container-home  where that home is mounted in the container; config paths are absolute, so use
#                   the path the production container sees
#   restarts        steady-state restarts after the first ready (default 2)
#
# The gateway runs on an internal Docker network with placeholder secrets, so channels and providers
# cannot connect. A probe container tries TLS plus GET /healthz every 0.5 s and logs each outcome.
# Each run waits for the gateway's own "[gateway] ready" log line, not only a 200, because /healthz
# can answer before startup has finished. Results: events.jsonl, probe.jsonl, gateway-run<N>.log,
# summary.json, and a state file that ends "done" or "failed: <why>".
#
# Never point this at a live state directory: the gateway migrates and writes what it is given.
# Make the copy with `openclaw backup sqlite create` and `openclaw backup sqlite restore`
# (see sqlite-restore.sh), never by copying live database files. Copy production's .openclaw/tmp/
# into it too: the gateway's lock records live there, and a record an older pin left behind can
# refuse the new pin's first start. The script refuses a copy without that directory.
set -uo pipefail
IMAGE=$1 HOMEDIR=$2 CHOME=$3 OUT=$4 RESTARTS=${5:-2}
HERE=$(cd "$(dirname "$0")" && pwd)
NET=${MEASURE_NETWORK:-restart-measure} GW=${MEASURE_GATEWAY:-restart-measure-gw} PROBE=${MEASURE_PROBE:-restart-measure-probe}
SETTLE=${MEASURE_SETTLE_S:-300} DEADLINE=$((SECONDS + ${MEASURE_DEADLINE_S:-5400})) UIDGID=${MEASURE_USER:-$(id -u):$(id -g)}
PH=placeholder-not-a-secret
case "$HOMEDIR|$CHOME|$OUT" in /*\|/*\|/*) ;; *) echo "refuse: give absolute paths"; exit 1 ;; esac
[ -d "$HOMEDIR/.openclaw" ] || { echo "refuse: $HOMEDIR has no .openclaw"; exit 1; }
[ -d "$HOMEDIR/.openclaw/tmp" ] || { echo "refuse: $HOMEDIR/.openclaw has no tmp/; copy production's, which holds its lock records (create it empty if production has none)"; exit 1; }
mkdir -p "$OUT"; echo running > "$OUT/state"
ev() { echo "{\"t\":\"$(date -u +%FT%T.%3NZ)\",\"event\":\"$1\",\"label\":\"$2\"}" >> "$OUT/events.jsonl"; echo "$(date -u +%T) $1 $2"; }
cleanup() { docker stop -t 120 $GW >/dev/null 2>&1; docker rm -f $PROBE $GW >/dev/null 2>&1; docker network rm $NET >/dev/null 2>&1; }
fail() { echo "failed: $*" > "$OUT/state"; ev failed "$*"; docker logs -t $GW > "$OUT/gateway-failed.log" 2>&1; cleanup; exit 1; }
cleanup
docker network create --internal $NET >/dev/null || fail "network"
docker create --name $GW --hostname gateway --network $NET --cpus "${MEASURE_CPUS:-4}" --user "$UIDGID" \
  -v "$HOMEDIR":"$CHOME" -e HOME="$CHOME" -e NODE_ENV=production -e OPENCLAW_GATEWAY_PORT=18789 \
  -e OPENCLAW_CONFIG_PATH="${MEASURE_CONFIG_PATH:-$CHOME/.openclaw/openclaw.json}" -e OPENCLAW_CONFIG_DIR="$CHOME/.openclaw" \
  -e OPENCLAW_WORKSPACE_DIR="$CHOME/.openclaw/workspace" \
  -e OPENCLAW_GATEWAY_TOKEN=$PH -e DISCORD_BOT_TOKEN=$PH -e ELEVENLABS_API_KEY=$PH -e DEEPSEEK_API_KEY=$PH \
  -e XIAOMI_TOKEN_PLAN_API_KEY=$PH -e OPENAI_API_KEY=$PH \
  "$IMAGE" >/dev/null || fail "create"
docker run -d --name $PROBE --network $NET --user "$UIDGID" -v "$OUT":/out -v "$HERE":/h:ro \
  --entrypoint node "$IMAGE" /h/restart-probe.mjs $GW 18789 /out/probe.jsonl 500 2000 >/dev/null || fail "probe"
until [ -s "$OUT/probe.jsonl" ]; do
  [ "$(docker inspect -f '{{.State.Running}}' $PROBE)" = true ] || fail "probe exited: $(docker logs $PROBE 2>&1 | tail -2)"
  [ $SECONDS -lt $DEADLINE ] || fail "probe wrote nothing"
  sleep 1
done
ready_count() { docker logs $GW 2>&1 | grep -c '\[gateway\] ready$'; }
wait_ready() { # wait for one more ready line than before this run, then probe through the settle period
  local want=$(($1 + 1))
  until [ "$(ready_count)" -ge $want ]; do
    [ $SECONDS -lt $DEADLINE ] || fail "deadline waiting for ready ($2)"
    [ "$(docker inspect -f '{{.State.Running}}' $GW)" = true ] || fail "gateway exited during $2: $(docker inspect -f '{{.State.ExitCode}}' $GW)"
    sleep 2
  done
  ev ready "$2"; sleep "$SETTLE"; ev settled "$2"
}
ev start cold; docker start $GW >/dev/null || fail "start"
wait_ready 0 cold
for i in $(seq 1 "$RESTARTS"); do
  before=$(ready_count)
  ev restart "restart$i"; docker restart -t 120 $GW >/dev/null || fail "restart$i"
  wait_ready "$before" "restart$i"
done
docker logs -t $GW > "$OUT/gateway.log" 2>&1
cleanup
node "$HERE/restart-summary.mjs" "$OUT" > "$OUT/summary.json" && echo done > "$OUT/state"
