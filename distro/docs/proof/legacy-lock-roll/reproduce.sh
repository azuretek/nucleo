#!/bin/bash
# Reproduce a roll whose first start meets a gateway lock left by the previous pin, and the
# documented step that clears it. Everything runs on a throwaway home with no route out.
#
# Usage: reproduce.sh <old-image> <new-image> <work-dir>
#   old-image  the image of the pin being rolled away from
#   new-image  the image of the new pin
#   work-dir   an empty absolute directory; it ends with a `state` file reading `done` or
#              `failed: <why>`, and a log of every step in `reproduce.log`
#
# 1. The old image starts on a fresh home and is killed with SIGKILL once it is ready, which
#    leaves its lock record under .openclaw/tmp/ the way a crashed or unreleased holder does.
# 2. restart-measure.sh refuses a copy of that home without its tmp/ directory.
# 3. The new image's first start on the home with the record is refused.
# 4. `openclaw gateway recover-lock --json` inspects the record, and `--confirm` clears it.
# 5. The new image's first start then reaches ready.
set -uo pipefail
OLD=$1 NEW=$2 W=$3
case "$W" in /*) ;; *) echo "refuse: give an absolute work dir"; exit 1 ;; esac
HERE=$(cd "$(dirname "$0")" && pwd) SCRIPTS=$(cd "$(dirname "$0")/../../../scripts" && pwd)
CH=/srv/gateway-home U=$(id -u):$(id -g) OLDGW=legacy-lock-old PH=placeholder-not-a-secret
export MEASURE_NETWORK=legacy-lock-net MEASURE_GATEWAY=legacy-lock-gw MEASURE_PROBE=legacy-lock-probe
export MEASURE_SETTLE_S=5 MEASURE_DEADLINE_S=900
mkdir -p "$W"; exec > >(tee -a "$W/reproduce.log") 2>&1
echo running > "$W/state"
fail() { echo "failed: $*" > "$W/state"; echo "FAILED: $*"; docker rm -f $OLDGW >/dev/null 2>&1; exit 1; }
step() { echo; echo "== $(date -u +%T) $*"; }
oc() { # run the new image's CLI against the home, as the gateway's user, with no network
  docker run --rm --network none --user "$U" -v "$W/home":"$CH" -e HOME="$CH" --entrypoint openclaw "$NEW" "$@"
}
docker rm -f $OLDGW >/dev/null 2>&1
[ ! -e "$W/home" ] || fail "$W/home already exists"
mkdir -p "$W/home/.openclaw"; chmod 700 "$W/home" # recover-lock refuses a $HOME others can write
echo '{"gateway":{"mode":"local","bind":"lan","auth":{"mode":"token"}}}' > "$W/home/.openclaw/openclaw.json"

step "1. old pin starts, then is killed"
docker run -d --name $OLDGW --network none --user "$U" -v "$W/home":"$CH" -e HOME="$CH" \
  -e OPENCLAW_GATEWAY_TOKEN=$PH "$OLD" >/dev/null || fail "old start"
deadline=$((SECONDS + 300))
until docker logs $OLDGW 2>&1 | grep -q '\[gateway\] ready\|listening on'; do
  [ "$(docker inspect -f '{{.State.Running}}' $OLDGW)" = true ] || fail "old gateway exited: $(docker logs $OLDGW 2>&1 | tail -3)"
  [ $SECONDS -lt $deadline ] || fail "old gateway not ready in 300 s"
  sleep 2
done
docker logs $OLDGW 2>&1 | grep -m1 '\[gateway\] ready\|listening on'
docker kill -s KILL $OLDGW >/dev/null; docker rm $OLDGW >/dev/null
echo "lock records left behind:"; (cd "$W/home/.openclaw" && find tmp -type f | sort)
[ -n "$(find "$W/home/.openclaw/tmp" -type f 2>/dev/null)" ] || fail "the old pin left no lock record"

step "2. a copy without tmp/ is refused"
cp -a "$W/home" "$W/home-no-tmp"; rm -rf "$W/home-no-tmp/.openclaw/tmp"
"$SCRIPTS/restart-measure.sh" "$NEW" "$W/home-no-tmp" "$CH" "$W/run-no-tmp" 0 && fail "a copy without tmp/ was accepted"
rm -rf "$W/home-no-tmp"

step "3. new pin's first start meets the record"
"$SCRIPTS/restart-measure.sh" "$NEW" "$W/home" "$CH" "$W/run-refused" 0 && fail "the first start was not refused"
echo "state: $(cat "$W/run-refused/state")"
grep -i -m3 'legacy\|lock' "$W/run-refused/gateway-failed.log" || fail "the refusal does not name the lock"

step "4. recover-lock: inspect, then confirm"
oc gateway recover-lock --json | tee "$W/recover-inspect.json" || fail "inspect"
confirmation=$(node -e '
  const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const c = j.confirmation ?? j.confirm ?? j.confirmationToken;
  if (typeof c !== "string" || !c) process.exit(1); console.log(c);' "$W/recover-inspect.json") ||
  fail "inspection returned no confirmation"
oc gateway recover-lock --confirm "$confirmation" --json | tee "$W/recover-confirm.json" || fail "confirm"
echo "lock records after recovery:"; (cd "$W/home/.openclaw" && find tmp -type f | sort)

step "5. new pin's first start after recovery"
"$SCRIPTS/restart-measure.sh" "$NEW" "$W/home" "$CH" "$W/run-recovered" 0 || fail "start after recovery: $(cat "$W/run-recovered/state")"
grep '"event":"ready"' "$W/run-recovered/events.jsonl"
echo done > "$W/state"
