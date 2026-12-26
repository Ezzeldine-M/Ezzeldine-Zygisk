#!/system/bin/sh
# ==============================================================================
# EzzZygisk · late-start service stage
#
# Mirrors service.sh for classic Zygisk modules when their lifecycle is not
# already managed by Magisk's built-in Zygisk implementation, and recovers a
# monitor that never started at post-fs-data.
# ==============================================================================

DEBUG=@DEBUG@

MODDIR=${0%/*}
EZZ_DIR=${EZZ_DIR:-@WORK_DIRECTORY@}
EZZ_LOG=${EZZ_LOG:-$EZZ_DIR/ezzzygisk.log}
EZZ_TAG=${EZZ_TAG:-EzzZygisk}
EZZ_STAGE=service

mkdir -p "$EZZ_DIR" 2>/dev/null
ezz_log() {
  _line="$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null) [$EZZ_STAGE] $*"
  log -p i -t "$EZZ_TAG" "$*" 2>/dev/null
  printf '%s\n' "$_line" >> "$EZZ_LOG" 2>/dev/null
}

ezz_log "---- boot: service (late_start) start (pid $$) ----"
ezz_log "env: ZYGISK_ENABLED=${ZYGISK_ENABLED:-<unset>} MAGISK_VER_CODE=${MAGISK_VER_CODE:-<unset>} KSU=${KSU:-<unset>} API=${API:-<unset>} ARCH=${ARCH:-<unset>}"

# The built-in Zygisk state, read from the root manager's own settings.
#
# Magisk drives zygote itself when its built-in Zygisk is on, and running this
# ptrace runtime on top of that would inject twice, so the module stands down.
# The authority for that is the setting in magisk.db, which is the same thing
# the manager app reads, and not ZYGISK_ENABLED in the environment: that
# variable is what Magisk exports to module scripts when the built-in is on, but
# it can also be inherited from a process that set it, which is exactly how the
# module once stood down with the built-in off. KernelSU and APatch have no
# built-in Zygisk at all.
#
# Prints 1 or 0, and fails when the setting cannot be read: the caller then runs
# the module rather than guessing.
ezz_builtin_zygisk() {
  if [ -n "$KSU" ] || [ -n "$APATCH" ]; then
    echo 0
    return 0
  fi
  _ezz_magisk=$(command -v magisk 2>/dev/null)
  [ -n "$_ezz_magisk" ] || _ezz_magisk=/data/adb/magisk/magisk
  [ -x "$_ezz_magisk" ] || return 1
  _ezz_value=$("$_ezz_magisk" --sqlite "SELECT value FROM settings WHERE key='zygisk'" 2>/dev/null |
    sed -n 's/^value=//p' | head -n 1)
  case "$_ezz_value" in
    1) echo 1 ;;
    *) echo 0 ;;
  esac
}

if _ezz_builtin=$(ezz_builtin_zygisk); then
  if [ "$_ezz_builtin" = "1" ]; then
    ezz_log "built-in Zygisk is enabled in the root manager's settings: standing down, the manager drives zygote"
    exit 0
  fi
  ezz_log "built-in Zygisk is off in the root manager's settings: this module runs"
else
  ezz_log "WARN: could not read the built-in Zygisk setting; running this module anyway"
fi

# ── Boot-loop fail-safe: health witness ───────────────────────────────────────
# zygisk-init.sh increments a counter once per kernel boot.  Reset it as soon
# as Android reports boot completion.  The old unconditional 120-second delay
# falsely counted perfectly healthy boots when the user applied another
# hot-plug change shortly after reaching the launcher.  The window is five
# minutes: long enough for a slow boot on a custom kernel, short enough that a
# real loop latches injection off within three boots instead of thirty minutes.
(
  waited=0
  while [ "$(getprop sys.boot_completed 2>/dev/null)" != "1" ] && [ "$waited" -lt 300 ]; do
    sleep 2
    waited=$((waited + 2))
  done
  if [ "$(getprop sys.boot_completed 2>/dev/null)" = "1" ]; then
    rm -f "@WORK_DIRECTORY@/boot_fail_count" \
      "@WORK_DIRECTORY@/boot_fail_boot_id"
    ezz_log "boot health confirmed after ${waited}s; consecutive-failure counter cleared"
  else
    ezz_log "boot health NOT confirmed within ${waited}s; the fail-safe counter keeps its value"
  fi
) &

cd "$MODDIR"

if [ "$(command -v magisk 2>/dev/null)" ]; then
  for file in ../*; do
    if [ -d "$file" ] && [ -d "$file/zygisk" ] && ! [ -f "$file/disable" ]; then
      if [ -f "$file/service.sh" ]; then
        cd "$file"
        ezz_log "mirroring service.sh of $(basename "$file")"
        sh "$(realpath ./service.sh)" >>"$EZZ_LOG" 2>&1 &
        cd "$MODDIR"
      fi
    fi
  done
else
  ezz_log "no 'magisk' in PATH: skipping the classic-module service mirror"
fi

# The monitor has exactly one start path: post-fs-data.sh. An earlier revision
# of this fork also re-entered the bootstrap here at late start; that is gone on
# purpose. A second entry point means a second monitor (or a second daemon) can
# appear after boot, and a zygote runtime that starts twice is exactly how a
# working device turns into a boot loop.
ezz_log "late-start done; the monitor is started only from post-fs-data.sh"
