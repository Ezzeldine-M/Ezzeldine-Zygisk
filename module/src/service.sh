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

# ------------------------------------------------------------------------------
# Boot-state property normalizer.
#
# This runs here, in the late-start service stage, and nowhere earlier: nothing
# in this file may affect the boot itself. Every write is best effort, logged,
# and carries on after a failure. The values only describe a boot state that a
# locked, verified device already has, so a write either changes nothing or
# restores what the platform would report on its own.
#
# Turn the whole block off without reflashing:
#   su -c 'touch /data/adb/ezzzygisk/no_props'
# and turn it back on with:
#   su -c 'rm /data/adb/ezzzygisk/no_props'
# ------------------------------------------------------------------------------
EZZ_NO_PROPS="$EZZ_DIR/no_props"

ezz_prop() {
  _name=$1
  _value=$2
  _old=$(getprop "$_name" 2>/dev/null)
  if resetprop -n "$_name" "$_value" 2>/dev/null; then
    ezz_log "prop $_name: ${_old:-<unset>} -> $_value"
  else
    ezz_log "prop $_name: write failed (was ${_old:-<unset>}), carrying on"
  fi
}

ezz_del_prop() {
  _name=$1
  _old=$(getprop "$_name" 2>/dev/null)
  [ -n "$_old" ] || return 0
  if resetprop --delete "$_name" 2>/dev/null; then
    ezz_log "prop $_name: deleted (was $_old)"
  else
    ezz_log "prop $_name: delete failed (was $_old), carrying on"
  fi
}

ezz_normalize_props() {
  if [ -f "$EZZ_NO_PROPS" ]; then
    ezz_log "props: $EZZ_NO_PROPS exists, leaving the property area alone"
    return 0
  fi
  if ! command -v resetprop >/dev/null 2>&1; then
    ezz_log "props: no resetprop on this root solution, skipping the property layer"
    return 0
  fi

  # KnoxPatch Enhancer owns the warranty bits on a Samsung device. Two modules
  # writing the same properties is how the property area ends up with holes, so
  # when it is installed and enabled the four bits are left to it.
  if [ -d /data/adb/modules/kp_enhancer ] && [ ! -f /data/adb/modules/kp_enhancer/disable ]; then
    ezz_log "props: KnoxPatch Enhancer is active, leaving the warranty bits to it"
  else
    ezz_prop ro.boot.verifiedbootstate green
    ezz_prop ro.boot.flash.locked 1
    ezz_prop ro.boot.vbmeta.device_state locked
    ezz_prop ro.secureboot.lockstate locked
  fi

  ezz_prop ro.boot.veritymode enforcing
  ezz_prop ro.debuggable 0
  ezz_prop ro.secure 1
  ezz_prop ro.adb.secure 1
  ezz_prop ro.build.type user
  ezz_prop ro.build.tags release-keys
  ezz_del_prop ro.build.selinux

  # Magisk raises the log buffer size through persist.logd.size*, which a stock
  # device does not carry. Only touched when Magisk is the root solution, since
  # that is the only case where Magisk set them.
  if [ -x /data/adb/magisk/magisk ] || [ -n "$(command -v magisk 2>/dev/null)" ]; then
    _sizes=$(getprop 2>/dev/null | sed -n 's/^\[\(persist\.logd\.size[^]]*\)\].*/\1/p')
    for _p in $_sizes; do
      ezz_del_prop "$_p"
    done
  fi
}

ezz_normalize_props

# The monitor has exactly one start path: post-fs-data.sh. An earlier revision
# of this fork also re-entered the bootstrap here at late start; that is gone on
# purpose. A second entry point means a second monitor (or a second daemon) can
# appear after boot, and a zygote runtime that starts twice is exactly how a
# working device turns into a boot loop.
ezz_log "late-start done; the monitor is started only from post-fs-data.sh"
