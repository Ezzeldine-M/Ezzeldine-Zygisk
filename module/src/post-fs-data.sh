#!/system/bin/sh
# ==============================================================================
# EzzZygisk · post-fs-data stage
#
# Starts the runtime and mirrors the lifecycle scripts of classic Zygisk
# modules when Magisk's built-in Zygisk is not driving them.
#
# Every branch below logs before it acts. A module that exited at the guard, a
# missing monitor binary and a monitor that died on exec all used to look
# identical from the outside: no process, nothing in logcat, nothing in the
# WebUI. The log file is the only durable record of which of those happened,
# so it is opened before anything else can fail.
# ==============================================================================

MODDIR=${0%/*}
EZZ_DIR=@WORK_DIRECTORY@
EZZ_LOG="$EZZ_DIR/ezzzygisk.log"
EZZ_TAG=EzzZygisk
EZZ_STAGE=post-fs-data

mkdir -p "$EZZ_DIR" 2>/dev/null
# One rotation per boot keeps the file small enough to read in the WebUI.
if [ -f "$EZZ_LOG" ]; then
  _size=$(wc -c < "$EZZ_LOG" 2>/dev/null | tr -d " ")
  case "$_size" in ''|*[!0-9]*) _size=0 ;; esac
  [ "$_size" -gt 262144 ] && mv -f "$EZZ_LOG" "$EZZ_LOG.1" 2>/dev/null
fi

ezz_log() {
  _line="$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null) [$EZZ_STAGE] $*"
  log -p i -t "$EZZ_TAG" "$*" 2>/dev/null
  printf '%s\n' "$_line" >> "$EZZ_LOG" 2>/dev/null
}

ezz_log "---- boot: post-fs-data start (pid $$) ----"
ezz_log "module dir: $MODDIR"
ezz_log "env: ZYGISK_ENABLED=${ZYGISK_ENABLED:-<unset>} MAGISK_VER_CODE=${MAGISK_VER_CODE:-<unset>} KSU=${KSU:-<unset>} APATCH=${APATCH:-<unset>} API=${API:-<unset>} ARCH=${ARCH:-<unset>}"
ezz_log "cwd: $(pwd 2>/dev/null) · magisk: $(command -v magisk 2>/dev/null || echo '<not in PATH>')"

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
#
# Nothing in this stage may wait forever. post-fs-data runs before Android
# starts its boot animation, so a command that never returns is a phone that
# never boots: every external call below is capped, and the module carries on
# with its best guess when the cap is hit.
ezz_bounded() {
  if command -v timeout >/dev/null 2>&1; then
    timeout 5 "$@"
  else
    "$@"
  fi
}

ezz_builtin_zygisk() {
  if [ -n "$KSU" ] || [ -n "$APATCH" ]; then
    echo 0
    return 0
  fi
  _ezz_magisk=$(command -v magisk 2>/dev/null)
  [ -n "$_ezz_magisk" ] || _ezz_magisk=/data/adb/magisk/magisk
  [ -x "$_ezz_magisk" ] || return 1
  _ezz_value=$(ezz_bounded "$_ezz_magisk" --sqlite "SELECT value FROM settings WHERE key='zygisk'" 2>/dev/null |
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

# ── SELinux policy ────────────────────────────────────────────────────────────
# Magisk 31.x no longer applies a module's own sepolicy.rule. magiskinit reads
# only /data/adb/preinit/sepolicy.rule, at pre-init, and nothing in magiskd
# loads per-module rules any more, so without this the rules in sepolicy.rule
# never reach the policy. Zygote is then unable to traverse /data/adb (AOSP
# labels it adb_data_file and grants zygote no search there), the injected
# loader cannot open its own library, and the injection dies with EACCES on
# openat while every other part of the startup looks healthy.
#
# This has to run before the monitor starts: the monitor is what kills the
# stale zygote and catches the fresh one, so the policy must already be loaded
# when that fresh zygote is created. KernelSU and APatch managers apply a
# module's sepolicy.rule themselves, which is why this is Magisk only.
if [ -z "$KSU" ] && [ -z "$APATCH" ] && [ -f "$MODDIR/sepolicy.rule" ]; then
  _magiskpolicy=$(command -v magiskpolicy 2>/dev/null)
  [ -n "$_magiskpolicy" ] || _magiskpolicy=/data/adb/magisk/magiskpolicy
  if [ -x "$_magiskpolicy" ]; then
    if ezz_bounded "$_magiskpolicy" --live --apply "$MODDIR/sepolicy.rule" >>"$EZZ_LOG" 2>&1; then
      ezz_log "applied sepolicy.rule to the live policy"
    else
      ezz_log "WARN: magiskpolicy --live --apply sepolicy.rule failed; the injection will not be able to read its library"
    fi
  else
    ezz_log "WARN: magiskpolicy not found; cannot apply sepolicy.rule"
  fi
else
  ezz_log "sepolicy.rule left to the root manager (KSU=${KSU:-<unset>} APATCH=${APATCH:-<unset>})"
fi

cd "$MODDIR" 2>/dev/null || ezz_log "WARN: cannot cd to $MODDIR"

# Other Zygisk modules' post-fs-data.sh scripts are deliberately NOT run here.
# Magisk runs every module's own post-fs-data.sh already, whatever the built-in
# Zygisk is set to, so calling them from this script ran each of them a second
# time, inside this stage, with this environment: two copies of a script that
# expects to run once is how a module that starts a daemon, waits for a socket
# or locks a file stalls the boot. It also put third-party code with no time
# limit in the one stage that must always finish. The scripts run once, from
# Magisk, as they are meant to.

ezz_log "entering the shared bootstrap (zygisk-init.sh)"

# Enter the shared bootstrap used by both normal and late-load startup.
. "$MODDIR/zygisk-init.sh"
