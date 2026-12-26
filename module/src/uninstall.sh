#!/system/bin/sh
# ==============================================================================
# EzzZygisk · Uninstall cleanup
#
# Removes runtime state and persistent preferences after the module is deleted.
# ==============================================================================

export TMP_PATH=@WORK_DIRECTORY@

rm -rf "$TMP_PATH"
# The runtime's sockets live outside the work directory; see zygisk-init.sh.
rm -rf /data/adb/.bridge
