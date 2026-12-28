#pragma once

#include <jni.h>
#include <sys/types.h>

#include <string>

void hook_entry(void *start_addr, size_t block_size, bool custom_loaded);

void hookJniNativeMethods(JNIEnv *env, const char *clz, JNINativeMethod *methods, int numMethods);

void clean_libc_trace();

void clean_linker_trace(const char *path, size_t loaded_modules, size_t unloaded_modules,
                        bool unload_soinfo);

void spoof_virtual_maps(const char *path, bool clear_write_permission);

void spoof_zygote_fossil(char *search_from, char *search_to, const char *anchor);

/// Rewrite the `TracerPid:` line in a buffer read from /proc/<pid>/status
/// so detection software cannot observe a non-zero tracer PID after the
/// injector has detached.  Returns the number of bytes the caller should
/// report as read (the rewrite is in-place and never grows the buffer).
size_t sanitize_tracer_pid_in_buffer(char *buf, size_t nbytes);

/// Strip the pathname from any `/proc/<pid>/maps` line whose backing file
/// looks like a Zygisk artefact (`jit-cache-zygisk`, `memfd:...`,
/// `zygisk-module`, ...).  The line is kept (so the row count and address
/// layout stay identical) but its trailing pathname is blanked, so the
/// mapping looks anonymous to detection software.  Returns the (possibly
/// shortened) byte count the caller should report as read.
size_t sanitize_maps_in_buffer(char *buf, size_t nbytes);

/// Blank any `/proc/net/unix` line whose socket path names this module. procfs
/// is not namespaced, so a mount namespace cannot hide the path; the socket
/// itself keeps working because the kernel does not read its own listing.
size_t sanitize_unix_sockets_in_buffer(char *buf, size_t nbytes);

/// Blank root markers (`magisk`, `kernelsu`, `apatch`, ...) in a buffer that
/// reads like a kernel version string or a kernel command line. Those are the
/// artifacts a kernel-level root leaves behind that no namespace can remove.
size_t sanitize_kernel_info_in_buffer(char *buf, size_t nbytes);

/// Unmounts the module tree from the namespace this process is in. Called once
/// per zygote, in the shared namespace, so nothing that inherits zygote can see
/// the module mounts. Returns how many mounts were removed.
int unmount_module_tree_in_current_namespace();

void send_seccomp_event_if_needed();
