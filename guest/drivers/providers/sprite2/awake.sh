#!/bin/sh
# open-agent's Sprites 2 awake adapter, run by the agent account alone: the
# idle governor runs `apply-deadline <epoch-ms>` for every new awake
# deadline, and the Sprite's guest CLI, sprite-env, holds the Sprite awake
# through the guest-local Sprite API socket, which needs no token. A
# deadline still ahead holds the Sprite awake until then, at most the hour
# a Sprite keeps a hold; one already passed releases the hold, so the Sprite
# may sleep. It exits 0 once the deadline is applied, and otherwise prints
# why not and exits 1

set -u
umask 077
PATH=$OA_SYSTEM_PATH
LC_ALL=C
export PATH LC_ALL

# the guest CLI, by its absolute path as the system path does not hold it
OA_SPRITE_ENV=/.sprite/bin/sprite-env
# seconds the CLI may take, within the governor's limit of one apply
OA_SPRITE_SECONDS=1.2
# longest a Sprite keeps a hold, in seconds
OA_SPRITE_HOLD_LIMIT=3600
# most bytes kept of the CLI's output for a failure
OA_SPRITE_EXCERPT_BYTES=256

# runs the CLI's keep-awake command within its time and prints nothing when it
# succeeds, otherwise why not
# arguments: the keep-awake arguments
oa_sprite_keep_awake() {
  oa_sprite_keep_awake_status=0
  timeout -k 0.1 "$OA_SPRITE_SECONDS" "$OA_SPRITE_ENV" keep-awake "$@" \
    >"$oa_sprite_work/output" 2>&1 </dev/null || oa_sprite_keep_awake_status=$?
  case $oa_sprite_keep_awake_status in
  0) return 0 ;;
  124 | 137)
    echo "sprite-env keep-awake did not finish within $OA_SPRITE_SECONDS seconds"
    ;;
  *)
    printf 'sprite-env keep-awake exited %s: %s\n' "$oa_sprite_keep_awake_status" \
      "$(head -c "$OA_SPRITE_EXCERPT_BYTES" "$oa_sprite_work/output" 2>/dev/null | tr '[:cntrl:]' ' ')"
    ;;
  esac
  return 1
}

# applies one deadline: releases the hold once it passed, else holds the
# Sprite awake until then
# arguments: the deadline in epoch milliseconds, 0 to release
oa_sprite_apply_deadline() {
  case $1 in
  '' | *[!0-9]* | ????????????????*)
    echo "the deadline $1 is not epoch milliseconds"
    return 1
    ;;
  esac
  oa_sprite_apply_deadline_remaining=$(($1 - $(date +%s%3N)))
  if test "$oa_sprite_apply_deadline_remaining" -le 0; then
    oa_sprite_keep_awake --release
    return
  fi
  oa_sprite_apply_deadline_seconds=$(((oa_sprite_apply_deadline_remaining + 999) / 1000))
  oa_sprite_apply_deadline_hold=$oa_sprite_apply_deadline_seconds
  if test "$oa_sprite_apply_deadline_hold" -gt "$OA_SPRITE_HOLD_LIMIT"; then
    oa_sprite_apply_deadline_hold=$OA_SPRITE_HOLD_LIMIT
  fi
  oa_sprite_keep_awake --for "${oa_sprite_apply_deadline_hold}s" || return 1
  if test "$oa_sprite_apply_deadline_seconds" -gt "$OA_SPRITE_HOLD_LIMIT"; then
    echo "the Sprite keeps a hold at most $OA_SPRITE_HOLD_LIMIT seconds; the deadline is $oa_sprite_apply_deadline_seconds seconds away"
    return 1
  fi
}

case ${1-} in
apply-deadline)
  oa_sprite_work=$(mktemp -d) || {
    echo 'the adapter could not make a work directory'
    exit 1
  }
  trap 'rm -rf "$oa_sprite_work"' EXIT
  trap 'exit 143' HUP INT TERM
  oa_sprite_apply_deadline "${2-}" || exit 1
  ;;
*)
  echo "usage: $OA_GUEST_ROOT/drivers/providers/sprite2/awake.sh apply-deadline <epoch-ms>; a Sprite enters no idle form itself" >&2
  exit 64
  ;;
esac
