#!/usr/bin/env bash
# deploy-newest-green.sh — move a deploy checkout to the newest commit of the
# deploy branch whose OWN CI run passed, build it, restart the service.
#
# A push used to be deployed the moment it landed, in parallel with CI, so a
# commit CI rejected was already serving traffic by the time CI said so. This
# script asks scripts/ci-revision-gate.mjs first and only ever checks out a
# commit with a completed, successful run of the required workflow on that
# exact sha. A red or still-running tip does not hold back a green commit below
# it, and never borrows that commit's verdict.
#
# It is meant to be started often and by anything: a timer, a push hook, a
# person. Every start converges on the same answer —
#   nothing newer than the deployed commit → exit 0, nothing touched
#   CI for the tip is still running        → exit 0, the next start looks again
#   CI for the tip did not pass            → production untouched (exit 0 with --auto, else 3)
#   a newer commit with a passing run      → deploy it, then look again
# — so a failed run that is re-run and passes, a push from another machine, and
# a push that lands during a build are all picked up by a later start.
#
# Everything about the host comes from the environment; no host layout lives in
# this repository.
#   DEPLOY_TREE         deploy checkout (a clone or worktree that has `origin`)
#   DEPLOY_DATA_DIR     where the log, lock and status files go
#   DEPLOY_RESTART_CMD  restarts the service             e.g. systemctl --user restart example-server
#   DEPLOY_ACTIVE_CMD   exits 0 when the service is up   e.g. systemctl --user is-active --quiet example-server
#   DEPLOY_HEALTH_CMD   exits 0 when the service answers e.g. curl -sf -m 5 http://127.0.0.1:3000/api/health
# Optional:
#   DEPLOY_BRANCH        default origin/main
#   DEPLOY_GATE          path to ci-revision-gate.mjs; default: the copy next to this script
#   DEPLOY_INSTALL_CMD   default: npm ci --no-audit --no-fund || npm install --no-audit --no-fund
#   DEPLOY_BUILD_CMD     default: npm run build
#   DEPLOY_BUILT_FILES   space-separated paths that must exist after a build
#   DEPLOY_HEALTH_TRIES  default 60    DEPLOY_HEALTH_SLEEP  default 10 (seconds between tries)
#   GITHUB_TOKEN         raises the GitHub API rate limit. `gh auth token` is used when it is
#                        unset. The token is handed to the gate only — never to install or build.
#
# Flags:
#   --auto                 started by a timer: silent when nothing changed, never repeats a
#                          commit that already failed to build or start here, never repairs
#                          a service that is down on the commit it is already on
#   --force                rebuild and restart even when already on the target commit
#   --override-ci "<why>"  deploy the branch tip WITHOUT a CI verdict. For an outage only.
#                          The reason goes to the log and the status file, and the deploy
#                          is recorded as not CI-verified.
#
# Files in DEPLOY_DATA_DIR:
#   deploy.log          `deployed <sha>` is written only after the service answered on that commit
#   deploy-status.json  { deployed: {sha, at, ci, detail}, tip: {sha, state, detail}, updated_at }
#   deploy-paused       create it to stop every deploy (maintenance); its text is the reason
set -uo pipefail

AUTO=0
FORCE=0
OVERRIDE_SET=0
OVERRIDE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --auto) AUTO=1 ;;
    --force) FORCE=1 ;;
    --override-ci)
      OVERRIDE_SET=1
      OVERRIDE="${2:-}"
      [ $# -ge 2 ] && shift
      ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
if [ "$OVERRIDE_SET" -eq 1 ]; then
  case "$OVERRIDE" in
    ""|--*) echo "--override-ci needs a reason, e.g. --override-ci \"CI is down, fixing the login outage\"" >&2; exit 2 ;;
  esac
  [ "$AUTO" -eq 1 ] && { echo "--override-ci cannot be combined with --auto" >&2; exit 2; }
fi

: "${DEPLOY_TREE:?DEPLOY_TREE is required}"
: "${DEPLOY_DATA_DIR:?DEPLOY_DATA_DIR is required}"
: "${DEPLOY_RESTART_CMD:?DEPLOY_RESTART_CMD is required}"
: "${DEPLOY_ACTIVE_CMD:?DEPLOY_ACTIVE_CMD is required}"
: "${DEPLOY_HEALTH_CMD:?DEPLOY_HEALTH_CMD is required}"
BRANCH=${DEPLOY_BRANCH:-origin/main}
REMOTE_REF=refs/heads/${BRANCH#origin/}
GATE=${DEPLOY_GATE:-$(dirname "$(readlink -f "$0")")/ci-revision-gate.mjs}
INSTALL_CMD=${DEPLOY_INSTALL_CMD:-npm ci --no-audit --no-fund || npm install --no-audit --no-fund}
BUILD_CMD=${DEPLOY_BUILD_CMD:-npm run build}
BUILT_FILES=${DEPLOY_BUILT_FILES:-apps/server/dist/main.js apps/client/dist/index.html}
HEALTH_TRIES=${DEPLOY_HEALTH_TRIES:-60}
HEALTH_SLEEP=${DEPLOY_HEALTH_SLEEP:-10}
LOCK_WAIT=${DEPLOY_LOCK_WAIT:-3600}

LOG=$DEPLOY_DATA_DIR/deploy.log
STATUS=$DEPLOY_DATA_DIR/deploy-status.json
GATE_STATE=$DEPLOY_DATA_DIR/deploy-gate-state.json
LAST_NOTE=$DEPLOY_DATA_DIR/deploy-last-note
FAILED_SHA=$DEPLOY_DATA_DIR/deploy-failed-sha
PAUSED=$DEPLOY_DATA_DIR/deploy-paused
LOCK=$DEPLOY_DATA_DIR/deploy.lock

mkdir -p "$DEPLOY_DATA_DIR" || { echo "cannot create $DEPLOY_DATA_DIR" >&2; exit 1; }

log() { printf '[%s] %s\n' "$(date -Is)" "$*" | tee -a "$LOG"; }

# A state that lasts for hours (a red tip, a run in progress) is logged when it
# begins, not on every timer tick. A person starting the script always gets the line.
note() {
  if [ "$AUTO" -eq 1 ] && [ -f "$LAST_NOTE" ] && [ "$(cat "$LAST_NOTE")" = "$*" ]; then return 0; fi
  printf '%s' "$*" > "$LAST_NOTE"
  log "$*"
}

# Exit for "nothing was deployed, and that is not this run's fault": quiet success
# for a timer, a distinct non-zero status for a person or a hook.
hold() { [ "$AUTO" -eq 1 ] && exit 0; exit "$1"; }

built() {
  local f
  for f in $BUILT_FILES; do [ -f "$DEPLOY_TREE/$f" ] || return 1; done
  return 0
}

json_field() { # json_field <json> <dotted.path>
  node -e '
    let value;
    try { value = JSON.parse(process.argv[1]); } catch { value = undefined; }
    for (const key of process.argv[2].split(".")) value = value == null ? undefined : value[key];
    process.stdout.write(Array.isArray(value) ? value.join(", ") : value == null ? "" : String(value));
  ' "$1" "$2" 2>/dev/null
}

write_status() { # write_status <deployed|tip> key=value ...
  node -e '
    const fs = require("fs");
    const [file, key, ...pairs] = process.argv.slice(1);
    let status = {};
    try { status = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    status[key] = Object.fromEntries(pairs.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
    status.updated_at = new Date().toISOString();
    fs.writeFileSync(file + ".tmp", JSON.stringify(status, null, 2) + "\n");
    fs.renameSync(file + ".tmp", file);
  ' "$STATUS" "$@" 2>/dev/null || true
}

# One deploy at a time, whoever started it. A timer tick that finds a deploy in
# progress leaves; a person waits for it to finish and then looks for themselves.
exec 9>"$LOCK" || { echo "cannot open $LOCK" >&2; exit 1; }
if [ "$AUTO" -eq 1 ]; then
  flock -n 9 || exit 0
else
  flock -w "$LOCK_WAIT" 9 || { log "another deploy held the lock for ${LOCK_WAIT}s — giving up"; exit 1; }
fi

if [ -f "$PAUSED" ]; then
  note "deploys are paused ($PAUSED: $(head -c 200 "$PAUSED" | tr '\n' ' ')) — nothing deployed"
  hold 3
fi

cd "$DEPLOY_TREE" || { log "DEPLOY FAILED: deploy checkout missing ($DEPLOY_TREE)"; exit 1; }

# The token goes to the gate and nowhere else: install and build run dependency
# code, which has no business seeing a GitHub credential.
GATE_TOKEN=${GITHUB_TOKEN:-${GH_TOKEN:-}}
unset GITHUB_TOKEN GH_TOKEN
if [ -z "$GATE_TOKEN" ]; then
  for gh in "$(command -v gh 2>/dev/null)" "$HOME/.local/bin/gh"; do
    if [ -n "$gh" ] && [ -x "$gh" ]; then
      GATE_TOKEN=$("$gh" auth token 2>/dev/null || true)
      [ -n "$GATE_TOKEN" ] && break
    fi
  done
fi
gate() { GITHUB_TOKEN="$GATE_TOKEN" node "$GATE" "$@" 2>>"$LOG"; }

restore_previous() { # put a consistent build of the previous commit back on disk
  local prev=$1
  log "restoring the previous build on disk ($prev)"
  if git checkout --detach "$prev" >>"$LOG" 2>&1 && bash -c "$INSTALL_CMD" >>"$LOG" 2>&1 && bash -c "$BUILD_CMD" >>"$LOG" 2>&1 && built; then
    log "previous build restored; the running service was not restarted"
  else
    log "COULD NOT RESTORE the previous build — the files on disk may not match the running service; rebuild $prev by hand before any restart"
  fi
}

deploy() { # deploy <prev> <target> <passed|override> <detail>
  local prev=$1 target=$2 ci=$3 detail=$4 i
  log "=== deploy start ==="
  log "current: $prev"
  log "target:  $target ($detail)"

  if [ "$prev" != "$target" ] && ! git checkout --detach "$target" >>"$LOG" 2>&1; then
    log "DEPLOY FAILED: checkout failed — service left running on the previous build"
    printf '%s' "$target" > "$FAILED_SHA"
    return 1
  fi

  log "installing dependencies"
  if ! bash -c "$INSTALL_CMD" >>"$LOG" 2>&1; then
    log "DEPLOY FAILED: dependency install failed for $target"
    printf '%s' "$target" > "$FAILED_SHA"
    [ "$prev" != "$target" ] && restore_previous "$prev"
    log "service left running on the previous build"
    return 1
  fi

  log "building"
  if ! bash -c "$BUILD_CMD" >>"$LOG" 2>&1 || ! built; then
    log "DEPLOY FAILED: build failed or produced no output for $target"
    printf '%s' "$target" > "$FAILED_SHA"
    [ "$prev" != "$target" ] && restore_previous "$prev"
    log "service left running on the previous build"
    return 1
  fi

  log "restarting the service"
  if ! bash -c "$DEPLOY_RESTART_CMD" >>"$LOG" 2>&1; then
    log "DEPLOY FAILED: the restart command failed for $target — check the service by hand"
    printf '%s' "$target" > "$FAILED_SHA"
    return 1
  fi

  for i in $(seq 1 "$HEALTH_TRIES"); do
    if bash -c "$DEPLOY_HEALTH_CMD" >/dev/null 2>&1; then
      log "health OK after $(((i - 1) * HEALTH_SLEEP))s"
      log "deployed $target"
      [ "$ci" = "passed" ] || log "NOTE: $target was deployed WITHOUT a CI verdict ($detail) — it is not CI-verified"
      rm -f "$FAILED_SHA" "$LAST_NOTE"
      write_status deployed "sha=$target" "at=$(date -Is)" "ci=$ci" "detail=$detail"
      log "=== deploy done ==="
      return 0
    fi
    sleep "$HEALTH_SLEEP"
  done

  printf '%s' "$target" > "$FAILED_SHA"
  log "HEALTH CHECK FAILED after $((HEALTH_TRIES * HEALTH_SLEEP))s — the service was restarted on $target and is not answering"
  log "$target is NOT recorded as deployed. To go back: cd $DEPLOY_TREE && git checkout --detach $prev, rebuild, restart the service"
  write_status tip "sha=$target" "state=unhealthy" "detail=restarted on this commit but the health check never passed"
  return 1
}

DEPLOYED_THIS_RUN=""
already_failed() { [ "$AUTO" -eq 1 ] && [ -f "$FAILED_SHA" ] && [ "$(cat "$FAILED_SHA")" = "$1" ]; }

# Look again after each deploy: a push that landed during the build would
# otherwise wait for the next start.
for round in 1 2 3 4 5; do
  PREV=$(git rev-parse HEAD) || { log "DEPLOY FAILED: cannot read the deploy checkout"; exit 1; }

  # Ask the remote for the tip first; fetch only when it moved. A timer that
  # fetched every time would rewrite remote-tracking refs for nothing.
  REMOTE_TIP=$(git ls-remote origin "$REMOTE_REF" 2>>"$LOG" | cut -f1)
  if [ -z "$REMOTE_TIP" ]; then
    note "cannot reach origin — nothing deployed, will look again"
    hold 1
  fi
  if [ "$REMOTE_TIP" != "$(git rev-parse -q --verify "$BRANCH" 2>/dev/null)" ]; then
    if ! git fetch origin --prune >>"$LOG" 2>&1; then
      note "fetch failed — nothing deployed, will look again"
      hold 1
    fi
  fi
  TIP=$(git rev-parse -q --verify "$BRANCH") || { log "DEPLOY FAILED: cannot resolve $BRANCH"; exit 1; }

  if [ "$OVERRIDE_SET" -eq 1 ]; then
    log "CI GATE OVERRIDDEN by hand: $OVERRIDE"
    deploy "$PREV" "$TIP" "override" "override: $OVERRIDE" || exit 1
    write_status tip "sha=$TIP" "state=deployed" "detail=override: $OVERRIDE"
    exit 0
  fi

  if [ "$PREV" = "$TIP" ]; then
    # This run already built and restarted this commit: whatever state the
    # service is in now, doing it again in a loop is not the answer.
    [ "$DEPLOYED_THIS_RUN" = "$TIP" ] && exit 0
    if [ "$FORCE" -eq 0 ] && built && bash -c "$DEPLOY_ACTIVE_CMD" >/dev/null 2>&1; then
      [ "$AUTO" -eq 0 ] && log "=== deploy skipped (already at $TIP, built, service up) ==="
      exit 0
    fi
    if [ "$AUTO" -eq 1 ]; then
      # Down on the commit it is already on: stopped on purpose, or crashing.
      # Neither is something a timer should paper over by restarting it.
      note "at $TIP and the build is missing or the service is not running right now — a timer leaves that alone (it may be stopped on purpose, or restarting); if it stays down, start the deploy by hand"
      exit 0
    fi
    # Same commit, but no build on disk or the service is down (or --force).
    # It still needs its own passing run: being checked out is not a verdict.
    VERDICT=$(gate status --sha "$TIP" --git-dir "$DEPLOY_TREE" --json)
    if [ "$(json_field "$VERDICT" state)" != "success" ]; then
      log "NOT rebuilt: at $TIP, and its CI verdict is '$(json_field "$VERDICT" state)$(json_field "$VERDICT" error)'"
      exit 3
    fi
    deploy "$PREV" "$TIP" "passed" "CI passed: $(json_field "$VERDICT" run.url)" || exit 1
    write_status tip "sha=$TIP" "state=deployed" "detail="
    DEPLOYED_THIS_RUN=$TIP
    continue
  fi

  SELECTION=$(gate select --deployed "$PREV" --tip "$TIP" --git-dir "$DEPLOY_TREE" --state "$GATE_STATE")
  ACTION=$(json_field "$SELECTION" action)
  TIP_STATE=$(json_field "$SELECTION" tip.state)
  TIP_JOBS=$(json_field "$SELECTION" tip.failed_jobs)
  TIP_URL=$(json_field "$SELECTION" tip.run_url)

  case "$ACTION" in
    deploy)
      TARGET=$(json_field "$SELECTION" sha)
      case "$TARGET" in
        [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ;;
        *) log "NOT deployed: the gate named no commit"; exit 1 ;;
      esac
      if [ "$TARGET" != "$TIP" ]; then
        note "tip $TIP is not deployable (CI: $TIP_STATE${TIP_JOBS:+ — $TIP_JOBS}); the newest commit with a passing run is $TARGET"
        write_status tip "sha=$TIP" "state=$TIP_STATE" "detail=$TIP_JOBS $TIP_URL"
      fi
      if already_failed "$TARGET"; then
        note "$TARGET passed CI but failed to build or start here — a timer does not retry it; fix the cause, then start the deploy by hand"
        exit 0
      fi
      deploy "$PREV" "$TARGET" "passed" "CI passed: $(json_field "$SELECTION" run.url)" || exit 1
      [ "$TARGET" = "$TIP" ] && write_status tip "sha=$TIP" "state=deployed" "detail="
      DEPLOYED_THIS_RUN=$TARGET
      continue
      ;;
    wait)
      note "waiting: CI has not finished for $TIP — nothing deployed, production stays on $PREV"
      write_status tip "sha=$TIP" "state=pending" "detail=$TIP_URL"
      exit 0
      ;;
    blocked)
      note "NOT deployed: CI did not pass for $TIP ($TIP_STATE${TIP_JOBS:+ — $TIP_JOBS}) $TIP_URL — production stays on $PREV"
      write_status tip "sha=$TIP" "state=$TIP_STATE" "detail=$TIP_JOBS $TIP_URL"
      hold 3
      ;;
    none)
      exit 0
      ;;
    diverged)
      note "NOT deployed: $BRANCH ($TIP) does not contain the deployed commit $PREV — history was rewritten; check it, then deploy by hand with --override-ci"
      write_status tip "sha=$TIP" "state=diverged" "detail=the branch no longer contains the deployed commit"
      hold 1
      ;;
    *)
      note "NOT deployed: the CI verdict could not be read ($(json_field "$SELECTION" tip.error)$(json_field "$SELECTION" error)) — will look again"
      hold 1
      ;;
  esac
done
exit 0
