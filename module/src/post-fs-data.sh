#!/system/bin/sh
# ==============================================================================
# OnyxZygisk · post-fs-data stage
#
# Starts the runtime and mirrors the lifecycle scripts of classic Zygisk
# modules when Magisk's built-in Zygisk is not driving them.
# ==============================================================================

MODDIR=${0%/*}
if [ "$ZYGISK_ENABLED" ]; then
  exit 0
fi

cd "$MODDIR"

# The WebUI's Logs tab reads this file; the bootstrap appends to it too.
LOG_FILE="@WORK_DIRECTORY@/ezzzygisk.log"
zzlog() {
  printf '%s [post-fs-data] %s\n' "$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null)" "$*" >> "$LOG_FILE" 2>/dev/null
  log -p i -t "zygisk-sh" "$*" 2>/dev/null
}
zzlog "post-fs-data: starting"

if [ "$(which magisk)" ]; then
  for file in ../*; do
    if [ -d "$file" ] && [ -d "$file/zygisk" ] && ! [ -f "$file/disable" ]; then
      if [ -f "$file/post-fs-data.sh" ]; then
        cd "$file"
        zzlog "Manually trigger post-fs-data.sh for $file"
        sh "$(realpath ./post-fs-data.sh)"
        cd "$MODDIR"
      fi
    fi
  done
fi

# Enter the shared bootstrap used by both normal and late-load startup.
. "$MODDIR/zygisk-init.sh"
