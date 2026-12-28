#include <linux/mman.h>
#include <sys/mman.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <string>
#include <string_view>
#include <vector>

#include <sys/mount.h>

#include <lsplt.hpp>

#include "atexit.hpp"
#include "fossil.hpp"
#include "logging.hpp"
#include "solist.hpp"
#include "zygisk.hpp"

void clean_libc_trace() {
    auto g_array = Atexit::findAtexitArray();
    if (g_array != nullptr) {
        g_array->recompact();
        LOGV("g_array after recompact: %s", g_array->format_state_string().c_str());
    }
}

void clean_linker_trace(const char *path, size_t loaded_modules, size_t unloaded_modules,
                        bool unload_soinfo) {
    LOGV("cleaning linker trace for path %s", path);
    Linker::dropSoPath(path, unload_soinfo);

    if (unload_soinfo) {
        Linker::resetCounters(loaded_modules, loaded_modules);
    } else {
        Linker::resetCounters(loaded_modules, unloaded_modules);
    }
}

void spoof_virtual_maps(const char *path, bool clear_write_permission) {
    // spoofing map path names is futile in Android, we do it simply
    // to avoid trivial Zygisk detections based on string comparison.
    for (auto &map : lsplt::MapInfo::Scan()) {
        void *addr = (void *) map.start;
        size_t size = map.end - map.start;

        if (strstr(map.path.c_str(), path)) {
            LOGV("spoofing entry path contaning string %s", map.path.c_str());
            // Create an anonymous mapping to hold a copy of the original data
            void *copy = mmap(nullptr, size, PROT_WRITE, MAP_ANONYMOUS | MAP_PRIVATE, -1, 0);
            if (copy == MAP_FAILED) {
                LOGE("failed to backup block %s [%p, %p]", map.path.c_str(), addr,
                     (void *) map.end);
                continue;
            }
            // Ensure the original mapping is readable before copying
            if ((map.perms & PROT_READ) == 0) {
                mprotect(addr, size, PROT_READ);
            }
            memcpy(copy, addr, size);
            // Overwrite the original mapping with our anonymous copy
            if (mremap(copy, size, size, MREMAP_MAYMOVE | MREMAP_FIXED, addr) == MAP_FAILED) {
                LOGE("mremap failed for %s [%p, %p]", map.path.c_str(), addr, (void *) map.end);
            }
            // The backup copy is now at the original address, we can unmap our temporary one.
            // Note: The man page for mremap is ambiguous on whether the old mapping at 'copy'
            // is unmapped. To be safe and avoid potential leaks, we explicitly unmap it.
            munmap(copy, size);
            // Restore the original permissions
            mprotect(addr, size, map.perms);
        }

        if (clear_write_permission && map.path.size() > 0 &&
            (map.perms & (PROT_READ | PROT_WRITE | PROT_EXEC)) ==
                (PROT_READ | PROT_WRITE | PROT_EXEC)) {
            LOGV("clearing write permission for entry %s", map.path.c_str());
            int new_perms = map.perms & ~PROT_WRITE;  // Remove the write permission
            if (mprotect(addr, size, new_perms) == -1) {
                PLOGE("remove write permission from %s [%p, %p]", map.path.c_str(), addr,
                      (void *) map.end);
            } else {
                LOGV("write permission removed from %s [%p, %p]", map.path.c_str(), addr,
                     (void *) map.end);
            }
        }
    }
}

void spoof_zygote_fossil(char *search_from, char *search_to, const char *anchor) {
    Fossil::MountArgv suspicious_fossil = Fossil::MountArgv::find(search_from, search_to);
    if (!suspicious_fossil.isValid()) {
        LOGV("no valid fossil found on the stack");
        return;
    }
    suspicious_fossil.dump("current fossil");

    if (suspicious_fossil.getTarget().find(anchor) != std::string::npos) {
        LOGV("stack fossil appears to be the legitimate 'ref_profiles' entry");
        return;
    }

    auto mount_entries = Fossil::parseMountInfo();
    std::optional<Fossil::MountInfoEntry> clean_template_opt;
    for (size_t i = 1; i < mount_entries.size(); ++i) {
        if (mount_entries[i - 1].target.find(anchor) != std::string::npos &&
            mount_entries[i].is_suspicious) {
            clean_template_opt = mount_entries[i - 1];
            break;
        }
    }
    if (!clean_template_opt) {
        LOGV("no suspicious mount was found in mountinfo to identify a template");
        return;
    }
    const Fossil::MountInfoEntry &clean_entry = *clean_template_opt;
    LOGV("using preceding entry as the clean spoof template: '%s'", clean_entry.target.c_str());

    Fossil::MountArgv clean_fossil_to_write(clean_entry, suspicious_fossil.getStartAddress(),
                                            suspicious_fossil.getBaseFlags());
    clean_fossil_to_write.dump("spoofed fossil");

    suspicious_fossil.cleanMemory();
    clean_fossil_to_write.writeToMemory();
}

// ---------------------------------------------------------------------------
// TracerPid hiding
//
// Detection apps read /proc/<pid>/status and look for a non-zero
// `TracerPid:` line to flag the process as being ptraced.  OnyxZygisk
// attaches with PTRACE_SEIZE to inject libzygisk.so and detaches as soon
// as injection is done, but the kernel may briefly expose a non-zero
// TracerPid during the attach/detach window, and on some GKI 2.0 kernels
// the field can linger even after detach (see detach_with_gki_workaround
// in ptracer.cpp).
//
// To close the detection gap completely we PLT-hook `read` in the injected
// zygote and rewrite any `TracerPid:\t<non-zero>` line we see in the read
// buffer to `TracerPid:\t0`.  This covers every libc-based read of
// /proc/self/status regardless of which library issued it.
//
// The rewrite is in-place: `TracerPid:\t12345` and `TracerPid:\t0` differ
// in length, so we pad the remainder of the line with spaces and keep the
// trailing newline.  The total buffer size never changes.
size_t sanitize_tracer_pid_in_buffer(char *buf, size_t nbytes) {
    static constexpr std::string_view kNeedle = "TracerPid:";
    if (buf == nullptr || nbytes == 0) return nbytes;

    for (size_t i = 0; i + kNeedle.size() < nbytes; ++i) {
        if (std::memcmp(buf + i, kNeedle.data(), kNeedle.size()) != 0) continue;

        // Skip the colon and any whitespace after it.
        size_t j = i + kNeedle.size();
        while (j < nbytes && (buf[j] == ' ' || buf[j] == '\t')) ++j;

        // Parse the numeric value.
        size_t value_start = j;
        while (j < nbytes && buf[j] >= '0' && buf[j] <= '9') ++j;
        size_t value_end = j;

        // Only rewrite if the value is non-zero; a zero TracerPid is the
        // clean state we want to present.
        bool non_zero = false;
        for (size_t k = value_start; k < value_end; ++k) {
            if (buf[k] != '0') { non_zero = true; break; }
        }
        if (!non_zero) {
            i = value_end;  // skip past, keep scanning for another match
            continue;
        }

        // Replace the value with '0' and pad the rest of the line with
        // spaces so the buffer length stays identical.  The line ends at
        // the next '\n' or the end of the buffer.
        size_t line_end = j;
        while (line_end < nbytes && buf[line_end] != '\n') ++line_end;

        // Write "0" then spaces up to line_end.
        buf[value_start] = '0';
        for (size_t k = value_start + 1; k < line_end; ++k) buf[k] = ' ';

        LOGV("hid non-zero TracerPid in read buffer at offset %zu", i);
        i = line_end;
    }
    return nbytes;
}

// ---------------------------------------------------------------------------
// /proc/<pid>/maps path hiding
//
// Detection apps read /proc/self/maps and look for backing-file names that
// betray a Zygisk installation:
//   - `jit-cache-zygisk`  — the display name DlopenMem passes to
//     android_dlopen_ext when loading a module from a memfd.
//   - `memfd:...`         — a raw memfd_create file backing an exec mapping
//     (remote_csoloader or system-linker fd load).
//   - `zygisk-module`     — the on-disk path of a Zygisk module .so.
//   - `libzygisk.so`      the loader itself, injected into zygote from the work
//     directory and inherited by every fork until it unmaps itself.
//   - `ezzzygisk`         the work directory, which names this module the same
//     way.
//
// We cannot mremap-anonymize these mappings in general: third-party module
// code may still be executing, and replacing its .text would crash the
// process.  Instead we PLT-hook `read` and strip the pathname field from
// any maps line whose path matches one of those markers.  The line itself
// is kept (address/perms/offset/dev/inode stay), so the row count and the
// address layout reported to the caller are unchanged — only the trailing
// pathname is blanked, making the mapping look anonymous.
//
// Because /proc/<pid>/maps is a seq_file and a single read() may return a
// partial line or span multiple lines, we scan the whole buffer and only
// rewrite a line when we can see its terminating '\n' (or EOF).  A partial
// line at the end of the buffer is left untouched — the next read will
// bring the rest and we'll sanitize it then.
size_t sanitize_maps_in_buffer(char *buf, size_t nbytes) {
    if (buf == nullptr || nbytes == 0) return nbytes;

    // Markers that identify a Zygisk-related backing file in a maps line.
    static constexpr std::string_view kMarkers[] = {
        "jit-cache-zygisk",
        "memfd:",
        "zygisk-module",
        // The loader's own mapping and the work directory it is loaded from.
        // Both are inherited from zygote, so they exist in every forked process
        // until the loader unmaps itself.
        "libzygisk.so",
        "ezzzygisk",
    };

    size_t i = 0;
    while (i < nbytes) {
        // Find the start of the pathname field: the 6th whitespace-separated
        // column in a maps line.  We scan forward from the line start and
        // count fields.  A maps line looks like:
        //   12c00000-12c10000 r-xp 00000000 fe:00 1234 /path/to/lib (deleted)
        size_t line_start = i;
        size_t field = 0;
        size_t path_start = i;
        size_t j = i;
        for (; j < nbytes; ++j) {
            if (buf[j] == '\n') break;
            if (buf[j] == ' ' || buf[j] == '\t') {
                // Skip runs of whitespace between fields.
                while (j < nbytes && (buf[j] == ' ' || buf[j] == '\t')) ++j;
                ++field;
                if (field == 5) {  // path is the 6th field (0-indexed 5)
                    path_start = j;
                }
                --j;  // the for-loop will ++j back to the next non-ws char
            }
        }

        // Only rewrite when we have a complete line (terminated by '\n' or
        // end of buffer).  j is either at '\n' or at nbytes.
        bool complete = (j < nbytes && buf[j] == '\n');
        if (complete && field >= 5) {
            // Check whether the pathname contains any marker.
            std::string_view path(buf + path_start, j - path_start);
            bool matched = false;
            for (auto m : kMarkers) {
                if (path.find(m) != std::string_view::npos) {
                    matched = true;
                    break;
                }
            }
            if (matched) {
                // Blank the pathname field (replace with spaces, keep the
                // trailing newline).  This keeps the line length identical
                // so downstream parsers that key on offsets are unaffected.
                for (size_t k = path_start; k < j; ++k) buf[k] = ' ';
                LOGV("hid maps path in line at offset %zu", line_start);
            }
        }

        i = (j < nbytes) ? j + 1 : j;  // advance past '\n'
    }
    return nbytes;
}

// ---------------------------------------------------------------------------
// /proc/net/unix socket path hiding
//
// procfs is not namespaced: a mount namespace cannot hide a socket path, and
// `/proc/net/unix` lists the path of every filesystem socket to any process
// that can read it. The runtime keeps its sockets outside the work directory
// for that reason, but the directory itself still names this module. So we
// blank any line whose path names it: the socket stays usable (the kernel does
// not care what a reader sees), the process simply cannot find it.
//
// Blanking a whole line keeps the buffer length identical, and a parser that
// walks /proc/net/unix line by line skips a blank one the same way it skips a
// header.
size_t sanitize_unix_sockets_in_buffer(char *buf, size_t nbytes) {
    if (buf == nullptr || nbytes == 0) return nbytes;

    static constexpr std::string_view kMarkers[] = {
        "/data/adb",
        "ezzzygisk",
    };

    size_t i = 0;
    while (i < nbytes) {
        size_t line_end = i;
        while (line_end < nbytes && buf[line_end] != '\n') ++line_end;

        std::string_view line(buf + i, line_end - i);
        bool matched = false;
        for (auto m : kMarkers) {
            if (line.find(m) != std::string_view::npos) {
                matched = true;
                break;
            }
        }
        if (matched) {
            for (size_t k = i; k < line_end; ++k) buf[k] = ' ';
            LOGV("hid a socket path in /proc/net/unix at offset %zu", i);
        }
        i = (line_end < nbytes) ? line_end + 1 : line_end;
    }
    return nbytes;
}

// ---------------------------------------------------------------------------
// Kernel strings a root solution leaves behind
//
// A kernel-level root does not mount anything, so no namespace can hide it.
// What it does leave behind is text: the kernel version string, the command
// line, and module names. Those are readable from userspace, and a detector
// reads them exactly the way we do, through read(). So the same hook that hides
// TracerPid and the maps pathnames also blanks the markers in a buffer that
// looks like a kernel version or a command line.
//
// The check only fires when the buffer actually looks like one of those files,
// so an app reading its own data never has a word replaced.
static bool looks_like_kernel_info(std::string_view text) {
    return text.find("Linux version ") != std::string_view::npos ||
           text.find("androidboot.") != std::string_view::npos;
}

size_t sanitize_kernel_info_in_buffer(char *buf, size_t nbytes) {
    if (buf == nullptr || nbytes == 0) return nbytes;

    std::string_view text(buf, nbytes);
    if (!looks_like_kernel_info(text)) return nbytes;

    static constexpr std::string_view kMarkers[] = {
        "magisk", "kernelsu", "ksunext", "sukisu", "apatch", "kpatch", "folkpatch",
    };

    for (size_t i = 0; i < nbytes; ++i) {
        for (auto marker : kMarkers) {
            if (i + marker.size() > nbytes) continue;
            bool hit = true;
            for (size_t k = 0; k < marker.size(); ++k) {
                char c = buf[i + k];
                if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
                if (c != marker[k]) {
                    hit = false;
                    break;
                }
            }
            if (hit) {
                for (size_t k = 0; k < marker.size(); ++k) buf[i + k] = ' ';
                LOGV("hid a root marker in a kernel string at offset %zu", i);
                i += marker.size() - 1;
                break;
            }
        }
    }
    return nbytes;
}

// ---------------------------------------------------------------------------
// Revert-only: take the module tree out of the namespace zygote shares
//
// The per-app switch hides the mounts from one process at a time, which leaves
// everything that does not go through that switch untouched: a helper process,
// an isolated service, a child started before specialization. NeoZygisk's
// answer, and OnyxZygisk's default, was the other way round: unmount the module
// tree from zygote itself, once, so no process anywhere inherits it, and let a
// trusted app setns back into a cached copy of the namespace to get its modules
// again.
//
// That unmount happens in the namespace init shares, so it cannot be contained
// by a private namespace: this is the one place in the runtime where an unmount
// is global on purpose. It is therefore kept as narrow as it can be. Only the
// module tree is removed, by the structural rule (a mount whose root is inside
// the module tree, or a mount point inside it), never the root solution's own
// mounts, and never anything under /product, which carries the zygote resource
// overlay on some devices.
//
// Returns the number of mounts removed; 0 means there was nothing to do, which
// is what every later call in the same boot sees.
int unmount_module_tree_in_current_namespace() {
    FILE *f = fopen("/proc/self/mountinfo", "r");
    if (f == nullptr) {
        PLOGE("open /proc/self/mountinfo");
        return 0;
    }

    struct Target {
        int id;
        std::string path;
    };
    std::vector<Target> targets;

    char line[4096];
    while (fgets(line, sizeof(line), f) != nullptr) {
        // mountinfo: id parent major:minor root mountpoint options [optional] - fstype source super
        // The first six fields are fixed, and only the root and the mount point
        // matter here. Optional fields may contain spaces (escaped as \040),
        // which shifts the later fields but never the first six.
        std::vector<std::string> fields;
        std::string current;
        for (const char *p = line; *p != '\0'; ++p) {
            if (*p == ' ' || *p == '\n') {
                if (!current.empty()) {
                    fields.push_back(current);
                    current.clear();
                }
                if (*p == '\n') break;
            } else {
                current.push_back(*p);
            }
        }
        if (fields.size() < 6) continue;

        const std::string &root = fields[3];
        const std::string &mount_point = fields[4];

        const bool in_module_tree =
            root.rfind("/adb/modules", 0) == 0 || root.rfind("/data/adb/modules", 0) == 0 ||
            mount_point == "/data/adb/modules" ||
            mount_point.rfind("/data/adb/modules/", 0) == 0;
        if (!in_module_tree) continue;

        // The zygote resource overlay lives under /product on some devices and
        // must survive, or zygote loses its own resources.
        if (mount_point.rfind("/product", 0) == 0) {
            LOGW("not unmounting %s: under /product", mount_point.c_str());
            continue;
        }

        int id = atoi(fields[0].c_str());
        targets.push_back({id, mount_point});
    }
    fclose(f);

    // Deepest first: a mount whose parent is also going must go before it.
    std::sort(targets.begin(), targets.end(),
              [](const Target &a, const Target &b) { return a.id > b.id; });

    int removed = 0;
    for (const auto &target : targets) {
        if (umount2(target.path.c_str(), MNT_DETACH) == 0) {
            ++removed;
        } else {
            LOGE("failed to unmount %s: %s", target.path.c_str(), strerror(errno));
        }
    }
    if (removed > 0) {
        LOGI("removed %d module mount(s) from the shared namespace; trusted apps regain them by setns",
             removed);
    }
    return removed;
}
