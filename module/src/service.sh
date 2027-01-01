#!/system/bin/sh
# ==============================================================================
# OnyxZygisk · late-start service stage
#
# Mirrors service.sh for classic Zygisk modules when their lifecycle is not
# already managed by Magisk's built-in Zygisk implementation.
# ==============================================================================

DEBUG=@DEBUG@

MODDIR=${0%/*}
if [ "$ZYGISK_ENABLED" ]; then
  exit 0
fi

# ── Log file ─────────────────────────────────────────────────────────────────
# Same file the bootstrap and the monitor write, so the WebUI's Logs tab shows
# the whole boot in one place.
LOG_FILE="@WORK_DIRECTORY@/ezzzygisk.log"
zzlog() {
  printf '%s [service] %s\n' "$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null)" "$*" >> "$LOG_FILE" 2>/dev/null
  log -p i -t "zygisk-sh" "$*" 2>/dev/null
}

cd "$MODDIR"

# The two paths zygote has to reach are the library copy and the daemon's
# control socket. Their labels are the first thing to check when injection
# fails, so record them here where both exist.
zzlog "service: $(ls -lZ "@WORK_DIRECTORY@/lib64/libzygisk.so" 2>&1 | tail -1 | tr -s ' ')"
zzlog "service: $(ls -lZ "@WORK_DIRECTORY@/cp64.sock" 2>&1 | tail -1 | tr -s ' ')"

if [ "$(which magisk)" ]; then
  for file in ../*; do
    if [ -d "$file" ] && [ -d "$file/zygisk" ] && ! [ -f "$file/disable" ]; then
      if [ -f "$file/service.sh" ]; then
        cd "$file"
        zzlog "Manually trigger service.sh for $file"
        sh "$(realpath ./service.sh)" &
        cd "$MODDIR"
      fi
    fi
  done
fi
