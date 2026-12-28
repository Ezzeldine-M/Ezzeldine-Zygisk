#!/system/bin/sh
# ==============================================================================
# EzzZygisk · KernelSU LKM late-load entry
#
# A late-loaded KernelSU appears after post-fs-data has already passed, so this
# entry invokes the shared bootstrap directly. Later lifecycle stages continue
# through KernelSU's normal service sequence.
# ==============================================================================

MODDIR=${0%/*}
cd "$MODDIR"

# A late-loaded root appears after post-fs-data, so a zygote is already running
# and would never be injected unless it is respawned. This flag is the only
# thing that lets the monitor kill one.
EZZ_LATE_LOAD=1
export EZZ_LATE_LOAD

. "$MODDIR/zygisk-init.sh"
