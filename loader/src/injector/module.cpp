#include "module.hpp"

#include <android/dlext.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

#include <algorithm>
#include <climits>
#include <cstdio>
#include <cstring>
#include <string>
#include <string_view>
#include <vector>

#include <lsplt.hpp>

#include "daemon.hpp"
#include "dl.hpp"
#include "files.hpp"
#include "logging.hpp"
#include "misc.hpp"
#include "module_loader.hpp"
#include "zygisk.hpp"

using namespace std;

ZygiskModule::ZygiskModule(int id, void *handle, void *entry, bool custom)
    : id(id), handle(handle), custom(custom), entry{entry}, api{}, mod{nullptr} {
    // Make sure all pointers are null
    memset(&api, 0, sizeof(api));
    api.base.impl = this;
    api.base.registerModule = &ZygiskModule::RegisterModuleImpl;
}

bool ZygiskModule::RegisterModuleImpl(ApiTable *api, long *module) {
    if (api == nullptr || module == nullptr) return false;

    long api_version = *module;
    // Unsupported version
    if (api_version > ZYGISK_API_VERSION) return false;

    // Set the actual module_abi*
    api->base.impl->mod = {module};

    // Fill in API accordingly with module API version
    if (api_version >= 1) {
        api->v1.hookJniNativeMethods = hookJniNativeMethods;
        api->v1.pltHookRegister = [](auto a, auto b, auto c, auto d) {
            if (g_ctx) g_ctx->plt_hook_register(a, b, c, d);
        };
        api->v1.pltHookExclude = [](auto a, auto b) {
            if (g_ctx) g_ctx->plt_hook_exclude(a, b);
        };
        api->v1.pltHookCommit = []() { return g_ctx && g_ctx->plt_hook_commit(); };
        api->v1.connectCompanion = [](ZygiskModule *m) { return m->connectCompanion(); };
        api->v1.setOption = [](ZygiskModule *m, auto opt) { m->setOption(opt); };
    }
    if (api_version >= 2) {
        api->v2.getModuleDir = [](ZygiskModule *m) { return m->getModuleDir(); };
        api->v2.getFlags = [](auto) { return ZygiskModule::getFlags(); };
    }
    if (api_version >= 4) {
        api->v4.pltHookCommit = []() { return lsplt::CommitHook(g_hook->cached_map_infos); };
        api->v4.pltHookRegister = [](dev_t dev, ino_t inode, const char *symbol, void *fn,
                                     void **backup) {
            if (dev == 0 || inode == 0 || symbol == nullptr || fn == nullptr) return;
            lsplt::RegisterHook(dev, inode, symbol, fn, backup);
        };
        api->v4.exemptFd = [](int fd) { return g_ctx && g_ctx->exempt_fd(fd); };
    }

    return true;
}

bool ZygiskModule::valid() const {
    if (mod.api_version == nullptr) return false;
    switch (*mod.api_version) {
    case 5:
    case 4:
    case 3:
    case 2:
    case 1:
        return mod.v1->impl && mod.v1->preAppSpecialize && mod.v1->postAppSpecialize &&
               mod.v1->preServerSpecialize && mod.v1->postServerSpecialize;
    default:
        return false;
    }
}

/* Zygisksu changed: Use own zygiskd */
int ZygiskModule::connectCompanion() const { return zygiskd::ConnectCompanion(id); }

/* Zygisksu changed: Use own zygiskd */
int ZygiskModule::getModuleDir() const { return zygiskd::GetModuleDir(id); }

void ZygiskModule::setOption(zygisk::Option opt) {
    if (g_ctx == nullptr) return;
    switch (opt) {
    case zygisk::FORCE_DENYLIST_UNMOUNT:
        g_ctx->flags |= HIDE_MOUNTS;
        break;
    case zygisk::DLCLOSE_MODULE_LIBRARY:
        unload = true;
        break;
    }
}

uint32_t ZygiskModule::getFlags() { return g_ctx ? (g_ctx->info_flags & ~PRIVATE_MASK) : 0; }

bool ZygiskModule::tryUnload() const { return unload && UnloadModule(handle, custom); }

// -----------------------------------------------------------------

#define call_app(method)                                                                           \
    switch (*mod.api_version) {                                                                    \
    case 1:                                                                                        \
    case 2: {                                                                                      \
        AppSpecializeArgs_v1 a(args);                                                              \
        mod.v1->method(mod.v1->impl, &a);                                                          \
        break;                                                                                     \
    }                                                                                              \
    case 3:                                                                                        \
    case 4:                                                                                        \
    case 5:                                                                                        \
        mod.v1->method(mod.v1->impl, args);                                                        \
        break;                                                                                     \
    }

void ZygiskModule::preAppSpecialize(AppSpecializeArgs_v5 *args) const { call_app(preAppSpecialize) }

void ZygiskModule::postAppSpecialize(const AppSpecializeArgs_v5 *args) const {
    call_app(postAppSpecialize)
}

void ZygiskModule::preServerSpecialize(ServerSpecializeArgs_v1 *args) const {
    mod.v1->preServerSpecialize(mod.v1->impl, args);
}

void ZygiskModule::postServerSpecialize(const ServerSpecializeArgs_v1 *args) const {
    mod.v1->postServerSpecialize(mod.v1->impl, args);
}

// -----------------------------------------------------------------

void ZygiskContext::plt_hook_register(const char *regex, const char *symbol, void *fn,
                                      void **backup) {
    if (regex == nullptr || symbol == nullptr || fn == nullptr) return;
    regex_t re;
    if (regcomp(&re, regex, REG_NOSUB) != 0) return;
    mutex_guard lock(hook_info_lock);
    register_info.emplace_back(RegisterInfo{re, symbol, fn, backup});
}

void ZygiskContext::plt_hook_exclude(const char *regex, const char *symbol) {
    if (!regex) return;
    regex_t re;
    if (regcomp(&re, regex, REG_NOSUB) != 0) return;
    mutex_guard lock(hook_info_lock);
    ignore_info.emplace_back(IgnoreInfo{re, symbol ?: ""});
}

void ZygiskContext::plt_hook_process_regex() {
    if (register_info.empty()) return;
    for (auto &map : g_hook->cached_map_infos) {
        if (map.offset != 0 || !map.is_private || !(map.perms & PROT_READ)) continue;
        for (auto &reg : register_info) {
            if (regexec(&reg.regex, map.path.data(), 0, nullptr, 0) != 0) continue;
            bool ignored = false;
            for (auto &ign : ignore_info) {
                if (regexec(&ign.regex, map.path.data(), 0, nullptr, 0) != 0) continue;
                if (ign.symbol.empty() || ign.symbol == reg.symbol) {
                    ignored = true;
                    break;
                }
            }
            if (!ignored) {
                lsplt::RegisterHook(map.dev, map.inode, reg.symbol, reg.callback, reg.backup);
            }
        }
    }
}

bool ZygiskContext::plt_hook_commit() {
    {
        mutex_guard lock(hook_info_lock);
        plt_hook_process_regex();
        register_info.clear();
        ignore_info.clear();
    }
    return lsplt::CommitHook(g_hook->cached_map_infos);
}

// -----------------------------------------------------------------

void ZygiskContext::sanitize_fds() {
    if (!is_child()) {
        return;
    }

    if (can_exempt_fd() && !exempted_fds.empty()) {
        auto update_fd_array = [&](int old_len) -> jintArray {
            jintArray array = env->NewIntArray(static_cast<int>(old_len + exempted_fds.size()));
            if (array == nullptr) return nullptr;

            env->SetIntArrayRegion(array, old_len, static_cast<int>(exempted_fds.size()),
                                   exempted_fds.data());
            for (int fd : exempted_fds) {
                if (fd >= 0 && static_cast<size_t>(fd) < allowed_fds.size()) {
                    allowed_fds[fd] = true;
                }
            }
            *args.app->fds_to_ignore = array;
            return array;
        };

        if (jintArray fdsToIgnore = *args.app->fds_to_ignore) {
            int *arr = env->GetIntArrayElements(fdsToIgnore, nullptr);
            int len = env->GetArrayLength(fdsToIgnore);
            for (int i = 0; i < len; ++i) {
                int fd = arr[i];
                if (fd >= 0 && static_cast<size_t>(fd) < allowed_fds.size()) {
                    allowed_fds[fd] = true;
                }
            }
            if (jintArray newFdList = update_fd_array(len)) {
                env->SetIntArrayRegion(newFdList, 0, len, arr);
            }
            env->ReleaseIntArrayElements(fdsToIgnore, arr, JNI_ABORT);
        } else {
            update_fd_array(0);
        }
    }

    // Close all forbidden fds to prevent crashing
    auto dir = open_dir("/proc/self/fd");
    int dfd = dirfd(dir.get());
    for (dirent *entry; (entry = readdir(dir.get()));) {
        int fd = parse_int(entry->d_name);
        if ((fd < 0 || static_cast<size_t>(fd) >= allowed_fds.size() || !allowed_fds[fd]) &&
            fd != dfd) {
            close(fd);
        }
    }
}

bool ZygiskContext::exempt_fd(int fd) {
    if ((flags & POST_SPECIALIZE) || (flags & SKIP_CLOSE_LOG_PIPE)) return true;
    if (!can_exempt_fd()) return false;
    exempted_fds.push_back(fd);
    LOGV("exempt fd %d", fd);
    return true;
}

bool ZygiskContext::can_exempt_fd() const {
    return (flags & APP_FORK_AND_SPECIALIZE) && args.app->fds_to_ignore;
}

static int sigmask(int how, int signum) {
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, signum);
    return sigprocmask(how, &set, nullptr);
}

void ZygiskContext::fork_pre() {
    // Do our own fork before loading any 3rd party code
    // First block SIGCHLD, unblock after original fork is done
    sigmask(SIG_BLOCK, SIGCHLD);
    pid = old_fork();

    if (!is_child()) return;

    // Record all open fds
    auto dir = xopen_dir("/proc/self/fd");
    for (dirent *entry; (entry = readdir(dir.get()));) {
        int fd = parse_int(entry->d_name);
        if (fd < 0 || static_cast<size_t>(fd) >= allowed_fds.size()) {
            close(fd);
            continue;
        }
        allowed_fds[fd] = true;
    }
    // The dirfd will be closed once out of scope
    allowed_fds[dirfd(dir.get())] = false;
}

void ZygiskContext::fork_post() {
    // Unblock SIGCHLD in case the original method didn't
    sigmask(SIG_UNBLOCK, SIGCHLD);
}

/* Zygisksu changed: Load module fds */

/// True when the comma-separated `list` contains `needle` (whitespace-tolerant).
static bool list_contains(std::string_view list, std::string_view needle) {
    size_t start = 0;
    for (;;) {
        auto comma = list.find(',', start);
        auto token = list.substr(start, comma == std::string_view::npos ? std::string_view::npos
                                                                        : comma - start);
        while (!token.empty() && (token.front() == ' ' || token.front() == '\t')) {
            token.remove_prefix(1);
        }
        while (!token.empty() && (token.back() == ' ' || token.back() == '\t')) {
            token.remove_suffix(1);
        }
        if (token == needle) return true;
        if (comma == std::string_view::npos) return false;
        start = comma + 1;
    }
}

/// Whether the process being specialized falls inside the FN node's declared
/// scope. `scope` is 0 = all, 1 = allowlist, 2 = denylist; `process` is the
/// specialize `nice_name`, usually the package name. Processes like
/// `pkg:sub` are matched against the `pkg` prefix as well.
static bool fn_scope_matches(const zygiskd::FnModule &fn, const char *process) {
    if (fn.scope == 0 || process == nullptr || process[0] == '\0') return true;
    std::string_view proc(process);
    auto base = proc.substr(0, proc.find(':'));
    bool listed = list_contains(fn.apps, proc) || list_contains(fn.apps, base);
    return fn.scope == 1 ? listed : !listed;
}

/// Whether an FN node's `trigger` list applies to the process type being
/// specialized: `app`/`zygote` for app processes, `system_server`/`zygote`
/// for system_server. `zygote` means "at zygote level", i.e. everywhere.
static bool fn_applies(const zygiskd::FnModule &fn, bool is_server) {
    if (is_server) {
        return list_contains(fn.triggers, "system_server") || list_contains(fn.triggers, "zygote");
    }
    return list_contains(fn.triggers, "app") || list_contains(fn.triggers, "zygote");
}

void ZygiskContext::run_modules_pre() {
    auto ms = zygiskd::ReadModules();
    auto size = ms.size();
    for (size_t i = 0; i < size; i++) {
        auto &m = ms[i];
        if (LoadedModule lm = LoadModuleFromMemfd(m.memfd)) {
            modules.emplace_back(i, lm.handle, lm.entry, lm.custom);
        }
    }

    // FN (Functional Node) modules — phase 2. After the classic Zygisk modules
    // are loaded, load the entry libraries of the active FN nodes whose
    // triggers match this process type and whose scope covers the package
    // being specialized. FN indices are offset past the classic modules so
    // companion and module-dir requests resolve to the right node on the
    // daemon side (see `handle_read_fn_modules` in zygiskd).
    const bool is_server = (flags & SERVER_FORK_AND_SPECIALIZE) != 0;
    auto fns = zygiskd::ReadFnModules();
    for (size_t i = 0; i < fns.size(); i++) {
        auto &fn = fns[i];
        if (!fn_applies(fn, is_server)) continue;
        if (!is_server && !fn_scope_matches(fn, process)) continue;
        if (LoadedModule lm = LoadModuleFromMemfd(fn.memfd)) {
            LOGI("loading FN module `%s` into %s (priority %u)", fn.id.c_str(),
                 is_server ? "system_server" : process ? process : "unknown", fn.priority);
            modules.emplace_back(size + i, lm.handle, lm.entry, lm.custom);
        }
    }

    for (auto &m : modules) {
        m.onLoad(env);
        if (flags & APP_SPECIALIZE) {
            m.preAppSpecialize(args.app);
        } else if (flags & SERVER_FORK_AND_SPECIALIZE) {
            m.preServerSpecialize(args.server);
        }
    }
}

void ZygiskContext::run_modules_post() {
    flags |= POST_SPECIALIZE;

    size_t modules_unloaded = 0;
    for (const auto &m : modules) {
        if (flags & APP_SPECIALIZE) {
            m.postAppSpecialize(args.app);
        } else if (flags & SERVER_FORK_AND_SPECIALIZE) {
            m.postServerSpecialize(args.server);
        }
        if (m.tryUnload()) modules_unloaded++;
    }

    if (modules.size() > 0) {
        LOGV("modules unloaded: %zu/%zu", modules_unloaded, modules.size());
        if (modules.size() == modules_unloaded) {
            clean_libc_trace();
            // Only safe once every module this process loaded — custom or
            // system-linker — is actually gone: a still-resident
            // custom-loaded module (one that didn't ask to unload) depends on
            // the custom loader's global TLS bookkeeping for as long as it
            // keeps running.
            DeinitCustomLoaderIfUsed();
        }
        clean_linker_trace("jit-cache-zygisk", modules.size(), modules_unloaded, true);
        g_hook->should_spoof_maps =
            (flags & APP_SPECIALIZE) && (modules.size() - modules_unloaded) > 0;
    }
}

/// Close every descriptor this process holds into the module tree or the work
/// directory.
///
/// The mount table is only half of what an app can see about its own process: a
/// descriptor pointing at /data/adb tells a detection engine the same story as a
/// visible mount, and it survives every namespace switch. Everything under
/// /data/adb is ours by construction — a stock app process never holds one — so
/// these are closed once the modules have been loaded and their post-specialize
/// callbacks have run. The zygiskd connection is a socket and is not touched.
static void close_runtime_fds() {
    auto dir = xopen_dir("/proc/self/fd");
    if (!dir) return;
    const int dfd = dirfd(dir.get());
    const std::string workdir = zygiskd::GetTmpPath();
    int closed = 0;
    for (dirent *entry; (entry = readdir(dir.get()));) {
        const int fd = parse_int(entry->d_name);
        if (fd < 0 || fd == dfd) continue;
        char path[64];
        snprintf(path, sizeof(path), "/proc/self/fd/%d", fd);
        char target[PATH_MAX];
        const ssize_t n = readlink(path, target, sizeof(target) - 1);
        if (n <= 0) continue;
        target[n] = '\0';
        const std::string_view view(target, static_cast<size_t>(n));
        // Only a descriptor that is certainly ours: one whose target is inside
        // this runtime's own work directory. A module's directory descriptor is
        // deliberately left alone, because LSPosed and its peers ask the daemon
        // for it and a module that cached one must keep working. The log file is
        // left alone too: it is ours, but closing a descriptor the logger still
        // writes to is how a reused descriptor number ends up corrupting
        // something else, and that is a worse outcome than a leak.
        if (workdir.empty() || view.rfind(workdir, 0) != 0) continue;
        if (view.size() > 5 && view.substr(view.size() - 5) == ".log") continue;
        if (close(fd) == 0) {
            closed++;
            LOGV("closed runtime fd %d -> %s", fd, target);
        }
    }
    if (closed > 0) LOGI("closed %d descriptor(s) into /data/adb", closed);
}

void ZygiskContext::app_specialize_pre() {
    uid_t uid = args.app->uid;
    bool is_isolated_aid = uid >= AID_ISOLATED_START && uid <= AID_ISOLATED_END;
    if (is_isolated_aid && args.app->app_data_dir) {
        const char *data_dir = nullptr;
        data_dir = env->GetStringUTFChars(args.app->app_data_dir, nullptr);
        if (data_dir != nullptr) {
            struct stat st;
            if (stat(data_dir, &st) != -1) {
                // Correct uid for isolated services
                uid = st.st_uid;
            }
            LOGV("Found isolated process [uid:%d, data_dir:%s]", uid, data_dir);
            env->ReleaseStringUTFChars(args.app->app_data_dir, data_dir);
        }
    }

    bool skip_zygiskd = false;
    if (is_isolated_aid) {
        UniqueFd fd = zygiskd::Connect(1);
        if (fd == -1) {
            skip_zygiskd = true;
        }
    }

    // Whether the strict clean namespace may be applied to this process. It is
    // only allowed on a real answer from the daemon: see the failure branch.
    bool strict_clean = true;
    if (!skip_zygiskd && info_flags == 0) {
        info_flags = zygiskd::GetProcessFlags(uid);
        if (info_flags == zygiskd::PROCESS_FLAGS_UNAVAILABLE) {
            // Fail closed, but only halfway. When the daemon cannot say whether
            // this process is listed, the module mounts must still be hidden,
            // so this is treated as denylisted for the mounts. The strict clean
            // namespace is NOT applied on a guess: it also strips the root
            // solution's own mounts, and taking those away from a process the
            // daemon never actually listed (the root manager itself, an app the
            // user granted root) is the kind of guess that breaks a device.
            LOGE("[%s] process flags unavailable, hiding the module mounts only", process);
            info_flags = PROCESS_ON_DENYLIST;
            strict_clean = false;
        }
    }

    // The root manager's own per-app hiding list is the only per-app list this
    // module has: Magisk's denylist, KernelSU's per-app umount-modules, APatch's
    // exclude column. A listed app gets both promises at once, because that is
    // what a payment app needs: the module mounts and the root solution's own
    // mounts are stripped from its mount namespace, and the modules are still
    // injected into it, so LSPosed and every other enabled module keep working
    // in that process.
    if ((info_flags & UNMOUNT_MASK) == UNMOUNT_MASK) {
        LOGI("[%s] is on the root manager's hiding list: clean namespace, modules still injected",
             process);
        flags |= HIDE_MOUNTS;
        if (strict_clean) flags |= STRICT_CLEAN;
    }

    flags |= APP_SPECIALIZE;
    if (!skip_zygiskd) run_modules_pre();

    // The primary trigger for the namespace switch, and the only placement that
    // is known to be safe. It runs in the child before zygote unshares and
    // before zygote mounts this app's own data and storage paths, so those
    // mounts are made inside the switched namespace instead of being thrown away
    // by the switch. Modules are loaded by now, so it cannot take their loading
    // path away either. The unshare hook covers a path that unshares early; the
    // one placement that must never be used is after the mounts, because setns
    // replaces the whole table and the app would start without its own data
    // directory.
    hide_mounts_for_this_process();
}

void ZygiskContext::app_specialize_post() {
    run_modules_post();

    if ((info_flags & PROCESS_IS_MANAGER) == PROCESS_IS_MANAGER) {
        // The manager is recognized, but nothing is exported into it. This used
        // to setenv ZYGISK_ENABLED=1 here, which is Magisk's own "the built-in
        // Zygisk is running" variable: the manager app and every child it
        // spawned then believed the built-in was on while it was off, and the
        // module's own scripts stood down on that same variable.
        LOGI("current uid %d is the root manager", args.app->uid);
    }

    // The descriptor surface is part of what this process can see about itself,
    // so it is cleared once nothing here needs it any more. Last, because the
    // runtime's own log descriptor may live in the work directory.
    close_runtime_fds();

    // Cleanups
    env->ReleaseStringUTFChars(args.app->nice_name, process);
}

// Live injection into an already-running system_server was tried (a worker
// thread pulling modules and calling preServerSpecialize) and is a dead end:
// device logs proved it deterministically SIGSEGVs system_server the instant
// the load runs. A framework module (LSPosed) only activates when it is loaded
// at system_server's *fork/specialize* — never mid-life. Re-forking
// system_server in place (kill + respawn) was tried next and proved unsafe:
// a module that misbehaves on the soft-restarted framework makes zygote/netd
// restart repeatedly, which Android init escalates into a hard reboot —
// looping the device. So a module hot-plugged after boot is activated by
// rebooting the device once; the daemon does that after swapping the module
// into the active directory. See zygiskd::reboot_device_to_activate.

void ZygiskContext::server_specialize_pre() {
    // Notify the daemon BEFORE loading any module. The daemon's hot-plug
    // circuit breaker keys off this heartbeat: if a freshly hot-plugged
    // module crashes or hangs system_server while being loaded below, the
    // restart guard would otherwise stay armed forever and the breaker
    // could never unplug the offending module.
    zygiskd::SystemServerStarted();
    run_modules_pre();
}

void ZygiskContext::server_specialize_post() { run_modules_post(); }

// -----------------------------------------------------------------

void ZygiskContext::nativeSpecializeAppProcess_pre() {
    process = env->GetStringUTFChars(args.app->nice_name, nullptr);
    LOGV("pre specialize [%s]", process);
    // App specialize does not check FD
    flags |= SKIP_CLOSE_LOG_PIPE;
    app_specialize_pre();
}

void ZygiskContext::nativeSpecializeAppProcess_post() {
    LOGV("post specialize [%s]", process);
    app_specialize_post();
}

void ZygiskContext::nativeForkSystemServer_pre() {
    LOGV("pre forkSystemServer");
    flags |= SERVER_FORK_AND_SPECIALIZE;

    for (auto &map : g_hook->cached_map_infos) {
        if (map.dev == 0 && map.inode == 0 && map.offset == 0 && map.is_private &&
            map.path == "[anon:stack_and_tls:main]") {
            if ((map.perms & PROT_READ) == 0) {
                LOGV("Skipping non-readable stack map at %p", reinterpret_cast<void *>(map.start));
                continue;
            }
            auto search_from = reinterpret_cast<char *>(map.start);
            auto search_to = reinterpret_cast<char *>(map.end);
            spoof_zygote_fossil(search_from, search_to, "ref_profiles");
            break;
        }
    }

    fork_pre();
    if (is_child()) {
        server_specialize_pre();
        zygiskd::CacheMountNamespace(getpid());
    }
    sanitize_fds();
}

void ZygiskContext::nativeForkSystemServer_post() {
    if (is_child()) {
        LOGV("post forkSystemServer");
        server_specialize_post();
    }
    fork_post();
}

/// Revert-only, upstream's default: once per zygote, take the module tree out
/// of the namespace zygote shares with init, so nothing that inherits zygote can
/// see the module mounts at all, including a helper or an isolated process that
/// never goes through specialization. Trusted apps get their modules back by
/// switching into the copy of the namespace that was cached before this.
///
/// Only performed when that copy exists: without it a trusted app could not
/// regain its modules, and a runtime that silently drops modules for every app
/// is worse than one that hides per process. The unmount itself is the module
/// tree rule only, never the root solution's own mounts, and it skips /product,
/// which carries the zygote resource overlay on some devices.
/// Revert-only is off in this build unless the user opts in with a flag file.
///
/// It is the one change in this runtime whose unmount is global on purpose (see
/// clean.cpp: it runs in the namespace init shares, so it cannot be contained),
/// and the Root namespace it caches is a handle on the live namespace rather
/// than a snapshot, so it cannot put the module mounts back for a trusted app.
/// Both are open questions, so it stays behind an opt-in while they are settled:
/// `touch /data/adb/ezzzygisk/revert_only`, then reboot.
static bool revert_only_enabled() {
    static int cached = -1;
    if (cached < 0) {
        std::string flag = zygiskd::GetTmpPath() + "/revert_only";
        cached = access(flag.c_str(), F_OK) == 0 ? 1 : 0;
        if (cached == 0) {
            LOGI("revert-only is off in this build; the per-app switch hides the module tree "
                 "(create %s to enable)",
                 flag.c_str());
        }
    }
    return cached == 1;
}

static void maybe_unmount_module_tree_from_zygote() {
    if (g_hook == nullptr || g_hook->zygote_unmounted || g_hook->zygote_unmount_checked) return;
    if (!revert_only_enabled()) {
        g_hook->zygote_unmount_checked = true;
        return;
    }
    g_hook->zygote_unmount_checked = true;

    int fd = zygiskd::UpdateMountNamespace(zygiskd::MountNamespace::Root);
    if (fd < 0) {
        LOGW("revert-only skipped: no cached root namespace, keeping the per-app switch");
        return;
    }
    close(fd);

    const int removed = unmount_module_tree_in_current_namespace();
    g_hook->zygote_unmounted = true;
    LOGI("revert-only active: %d module mount(s) removed from the namespace zygote shares", removed);
}

void ZygiskContext::nativeForkAndSpecialize_pre() {
    process = env->GetStringUTFChars(args.app->nice_name, nullptr);
    LOGV("pre forkAndSpecialize [%s]", process);
    flags |= APP_FORK_AND_SPECIALIZE;

    maybe_unmount_module_tree_from_zygote();

    // Zygote keeps its module mounts for its whole life. Hiding them is the
    // per-process job of the unshare hook in hook.cpp, so there is nothing to
    // unmount here.
    fork_pre();
    if (is_child()) {
        app_specialize_pre();
    }

    sanitize_fds();
}

void ZygiskContext::nativeForkAndSpecialize_post() {
    if (is_child()) {
        LOGV("post forkAndSpecialize [%s]", process);
        app_specialize_post();
    }
    fork_post();
}

// -----------------------------------------------------------------

bool ZygiskContext::update_mount_namespace(zygiskd::MountNamespace namespace_type) {
    const char *type_str = "Root";
    switch (namespace_type) {
    case zygiskd::MountNamespace::Clean:
        type_str = "Clean";
        break;
    case zygiskd::MountNamespace::CleanStrict:
        type_str = "CleanStrict";
        break;
    case zygiskd::MountNamespace::Root:
        break;
    }
    LOGV("updating mount namespace to type %s", type_str);

    int ns_fd = zygiskd::UpdateMountNamespace(namespace_type);

    // Check for failure (Not cached or error)
    if (ns_fd < 0) {
        LOGW("mount namespace [%s] not available/cached", type_str);
        return false;
    }

    // Apply the namespace
    // setns works directly with the FD received from the socket.
    int ret = setns(ns_fd, CLONE_NEWNS);
    if (ret != 0) {
        PLOGE("setns failed for type %s", type_str);
        close(ns_fd);
        return false;
    }

    close(ns_fd);
    return true;
}

/// Give this process its own copy of the namespace it was just switched into.
///
/// The cached clean namespace is shared: a mount made after switching into it
/// without unsharing again would land in the copy every later app receives. The
/// raw syscall is used on purpose — the libc symbol is hooked, and going through
/// it here would re-enter the switch that called this function.
static void privatize_namespace() {
    if (syscall(SYS_unshare, CLONE_NEWNS) != 0) {
        LOGW("could not unshare the clean namespace: %s", strerror(errno));
    }
}

void ZygiskContext::hide_mounts_for_this_process() {
    if (g_ctx == nullptr) return;
    // Only app processes. system_server is never switched: it is the framework
    // itself, and a namespace it cannot see is a framework that cannot boot.
    if ((g_ctx->flags & APP_SPECIALIZE) == 0) return;
    if ((g_ctx->flags & MOUNTS_HIDDEN) != 0) return;

    // The root manager and any app the user granted root keep the system's own
    // table. Taking the root solution's mounts away from the manager is exactly
    // what makes it report the device as unrooted.
    if ((g_ctx->info_flags & (PROCESS_IS_MANAGER | PROCESS_GRANTED_ROOT)) != 0) return;

    const char *name = g_ctx->process != nullptr ? g_ctx->process : "unknown";

    // Scoped to the apps on the root manager's hiding list, and to nothing else.
    // Every other process keeps the table it inherits, so a switch that
    // misbehaves for one app cannot reach the rest of the phone: the app comes
    // off the list and the device is exactly as it was.
    if ((g_ctx->info_flags & UNMOUNT_MASK) != UNMOUNT_MASK) return;

    if (update_mount_namespace(zygiskd::MountNamespace::CleanStrict)) {
        privatize_namespace();
        g_ctx->flags |= MOUNTS_HIDDEN;
        LOGI("[%s] on the hiding list: strict clean namespace applied", name);
        return;
    }
    LOGW("[%s] strict clean namespace unavailable; trying the module-tree one", name);
    if (update_mount_namespace(zygiskd::MountNamespace::Clean)) {
        privatize_namespace();
        g_ctx->flags |= MOUNTS_HIDDEN;
        LOGI("[%s] module mounts hidden by the clean namespace", name);
        return;
    }
    // Fail safe: the process keeps the namespace it has and runs normally. The
    // flag stays clear, so the later trigger still gets its own attempt.
    LOGW("[%s] no clean namespace available; the process keeps its mounts", name);
}
