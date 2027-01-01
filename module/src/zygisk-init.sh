#!/system/bin/sh
# ==============================================================================
# OnyxZygisk · Shared runtime bootstrap
#
# Sourced by both normal post-fs-data startup and KernelSU LKM late-load.
# The caller must define MODDIR before entering this file.
# ==============================================================================

create_sys_perm() {
  mkdir -p "$1"
  chmod 555 "$1"
  chcon u:object_r:system_file:s0 "$1"
}

TMP_PATH=@WORK_DIRECTORY@

# ── Workspace ─────────────────────────────────────────────────────────────────
# Runtime sockets share this directory with persistent user preferences such
# as hot-plug flags and mount mode. Preserve the directory across reboots and
# remove only stale IPC endpoints from the previous session.
#
# hotplug_restart_guard is deliberately NOT deleted here: it is the hot-plug
# circuit breaker's crash evidence. If the previous session ended while a
# restart was armed/observed, the daemon unplugs the named module at startup
# (see resolve_stale_restart_guard). Deleting the file here would destroy
# that evidence and let a system_server-crashing module loop every boot.
create_sys_perm "$TMP_PATH"
rm -f "$TMP_PATH"/*.sock "$TMP_PATH/init_monitor" \
  "$TMP_PATH"/hotplug_activated/*.applying

# ── Log file ─────────────────────────────────────────────────────────────────
# The one record a person can read from the WebUI: everything this bootstrap,
# the service stage and the monitor print land here, next to logcat. The tab
# reads this file first and only falls back to logcat, because a WebView shell
# cannot rely on logcat being readable in every root-manager context.
LOG_FILE="$TMP_PATH/ezzzygisk.log"
if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)" -gt 262144 ]; then
  mv -f "$LOG_FILE" "$LOG_FILE.1"
fi
zzlog() {
  _l="$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null) [$$] $*"
  printf '%s\n' "$_l" >> "$LOG_FILE" 2>/dev/null
  log -p i -t "zygisk-sh" "$*" 2>/dev/null
}

# ── Runtime libraries ─────────────────────────────────────────────────────────
# Zygote cannot read a file under /data/adb, so the copy is given a type of its
# own (ezzzygisk_lib_file, see sepolicy.rule) and zygote is granted that type
# and nothing else there. The old copy is removed first so the file is created
# fresh every boot, and the resulting label is logged: a wrong label here is
# exactly what stops the injection, so it has to be visible in the log rather
# than guessed at.
install_lib() {
  [ -f "$1" ] || return 0
  create_sys_perm "$2"
  rm -f "$2/libzygisk.so"
  cp "$1" "$2/libzygisk.so"
  chcon u:object_r:ezzzygisk_lib_file:s0 "$2/libzygisk.so" 2>>"$LOG_FILE"
  zzlog "boot: $(ls -lZ "$2/libzygisk.so" 2>&1 | tail -1 | tr -s ' ')"
}

install_lib "$MODDIR/lib64/libzygisk.so" "$TMP_PATH/lib64"
install_lib "$MODDIR/lib/libzygisk.so" "$TMP_PATH/lib"

zzlog "boot: runtime bootstrap starting (api $(getprop ro.build.version.sdk 2>/dev/null), module $MODDIR)"

[ "$DEBUG" = true ] && export RUST_BACKTRACE=1

# ── Zygote monitor ────────────────────────────────────────────────────────────
# One monitor, 64-bit only. There is no 32-bit tracer any more: handing
# zygote_secondary to one is what leaves a device stuck on the boot logo.
if [ -f "$MODDIR/bin/zygisk-ptrace64" ]; then
  zzlog "boot: starting the 64-bit monitor"
  "$MODDIR/bin/zygisk-ptrace64" monitor >>"$LOG_FILE" 2>&1 &
else
  zzlog "boot: no monitor binary in $MODDIR/bin"
fi
