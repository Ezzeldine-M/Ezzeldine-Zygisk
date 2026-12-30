## 1.0.0 - Ezzeldine Zygisk

The version is renumbered to 1.0.0 because this build is flashed by hand: it does
not need to outrank the 1.0.x test builds that came before it. The entries below
stay as they were written.

*   **The 32-bit runtime is gone.** No 32-bit daemon, no 32-bit tracer, no
    armeabi-v7a or x86 library in the zip: the module is arm64 and x86_64 only,
    and the installer stops with a clear message on anything else. The status
    page no longer has a Zygote 32-bit row, and the module rows no longer carry
    a 32-bit column. A phone with 32-bit apps still runs its 32-bit zygote, and
    this module now leaves that zygote completely alone.

*   **The boot-state properties are normalized, late and gently.** In the
    late-start service stage only - never before the boot has finished - the
    module reads each property, then sets it with resetprop: verified boot
    green, flash locked, vbmeta locked, verity enforcing, not debuggable, secure
    adb, user build, release keys. Old and new value are logged for every write,
    a failed write is logged and skipped, and `ro.build.selinux` plus any
    `persist.logd.size*` Magisk left behind are removed. When KnoxPatch Enhancer
    is installed and enabled the four warranty bits are left to it, so the two
    modules never write the same property. `su -c 'touch
    /data/adb/ezzzygisk/no_props'` turns the whole layer off without reflashing.

*   **The mount hiding only hides what a process can actually see.** The paths
    that are root-only on a stock ROM (`/data/adb`, `/.magisk`, `/cache/.magisk`,
    `/magisk`, `/debug_ramdisk`, `/sbin`, `/data/unencrypted/adb`) are no longer
    over-mounted by default: an app cannot read them anyway. The check is made
    per path at runtime, so a ROM that leaves one of them world-accessible still
    gets the over-mount. `/data/local/tmp` keeps its over-mount and keeps its
    shell:shell 0771 owner and mode. A hidden file is now an empty regular file
    carrying the original mode instead of `/dev/null`, which was a character
    device where a binary used to be. After the switch the namespace is read back
    and any mount the root solution still owns is logged as "unexpected mount
    survived".

*   **A pipe in a module's own description no longer hides its switch.**
    Integrity Box writes "•• Pixel 11 | v54" into its description, and a status
    row is pipe-delimited, so one pipe shifted every field after it: the
    "is it served" flag landed in the "pending removal" slot, and a module that
    was working was drawn with a badge instead of its switch. Names, versions,
    authors and descriptions are escaped when a row is built and unescaped when
    it is read, so the WebUI shows the module's own text byte for byte and the
    pipe stays a pipe. The escape set is the separator, the escape character
    itself, CR, and the Unicode line and paragraph separators; a module id is
    escaped the same way. The parser also refuses a row whose field count is not
    exact.

*   **The switch reports what happened, and it moves on the tap.** The host
    bridge reports a non-zero exit for commands that worked, so flipping a
    module announced "update module switch failed" while the module really
    changed. The toggle now writes the flag and reads it back, and only reports
    a failure when the file did not change. The switch also follows the tap
    immediately and reconciles in the background, instead of blocking for
    seconds on a status round trip.

*   **"Pending removal" comes from the active copy only.** A leftover `remove`
    marker in `modules_update` belongs to a staged payload, not to the module
    that is installed, and it was hiding a working module's switch.

*   **The per-module switch is the root manager's own switch.** The row used to
    write a flag of its own (`WORKDIR/disabled/<id>`), which meant the WebUI and
    Magisk could disagree and the row disappeared entirely once Magisk had the
    module disabled, with no way back from the WebUI. The switch now writes and
    removes `/data/adb/modules/<id>/disable`, the same file the Magisk app
    flips, so both always show the same state and a module the manager disabled
    can be enabled again from the WebUI. The daemon re-scans on every fork, so
    serving follows on the next app launch: no reboot, no daemon restart. The
    module's own boot scripts and mounts still change at the next boot, which is
    Magisk's rule, not ours. The old `disabled/` flags are ignored from now on.

*   **The Zygisk host switch now means what it says: on, the switches decide;
    off, every module gets Zygisk.** On (the default) a module is served only if
    the root manager has it enabled. Off serves every module that ships a
    library for the running ABI, whatever the root manager says, and the rows
    say so. The per-module choices are kept in the root manager's own files, so
    they survive turning the host off and on again.

*   **A module installed a minute ago is served without a reboot.** The scan now
    covers `modules_update` as well as `modules`, so a fresh install that the
    root manager has not swapped in yet still gets its library handed to new
    processes. Its own companion daemon is not started from the staged
    directory, because LSPosed's lspd crashes there (uninitialised stack, the
    file context differs); it gets one after the swap.

*   **The boot-loop fail-safe is gone.** The module used to count consecutive
    boots that never reported `sys.boot_completed` and, at three, latch
    `injection_disabled`: from then on the monitor exited before doing any work,
    nothing was injected into any process, and every Zygisk module reported that
    there was no Zygisk. The only way out was reinstalling the module, because
    the installer was the only thing that deleted the flag. That is a worse
    failure than the one it was guarding against: a device that boots fine and
    silently runs nothing. The counter, the latch, the monitor's refusal to
    start and the health witness that cleared the counter are all removed. What
    guards a bad boot now is the root manager's own boot-loop protection and the
    monitor's per-boot start cap; nothing of ours silently stops injecting.

*   **The Zygisk host switch now actually switches the host.** It was a flag
    file only the WebUI read: turning it off hid the per-module switches and
    changed nothing else, so modules kept loading with the host "off". Off now
    means the daemon serves no module at all and the hot-plug actions refuse to
    run, which is what the switch has always claimed to do.

*   **Module rows say when this runtime cannot serve them.** The Modules tab
    used to show a switch for every module with a Zygisk library, including
    modules the running daemon cannot load: one whose only library is for an ABI
    this install has no daemon for, or one waiting in `modules_update` for the
    root manager's swap. Those rows now read "not served by this runtime" or
    "Update staged" and carry no switch, instead of a switch that does nothing.

*   **Revert-only is opt-in, and off in this build.** `touch
    /data/adb/ezzzygisk/revert_only` and reboot to turn it on. Two things are
    still open about it. Its unmount is global on purpose, in the namespace init
    shares, so it cannot be contained by a private namespace and it strips the
    module mounts from the running device, not just from zygote's view; and the
    namespace it caches first is a handle on the live namespace, not a snapshot
    of it, so a trusted app that switches back into it after the unmount gets
    the same table zygote has, without the module mounts. Until both are
    settled, the default is the per-app switch, which this device has booted
    with since 31a8083.

*   **Revert-only: the module tree leaves zygote itself, once per boot.** The
    per-app switch only ever cleaned the processes that go through
    specialization, which left every helper, isolated service and early child
    inheriting zygote's mounted table. OnyxZygisk's default did the opposite and
    that is the shape that worked on this device: at the first app fork the
    module tree is unmounted from the namespace zygote shares with init, once,
    so nothing that inherits zygote can see the module mounts at all. The
    namespace as it was before that unmount is cached first, and every trusted
    app, the root manager and any root-granted app switches back into it at its
    own unshare, so they keep their modules. The step only runs when that cached
    copy exists; without it the runtime keeps the per-app switch instead of
    silently dropping modules for every app. Only the module tree is removed
    globally, never the root solution's own mounts, and anything under
    `/product` is skipped so the zygote resource overlay survives. The strict
    whitelist still runs per app on top of it, so a whitelist mistake can still
    only cost the app it was applied to.

*   **APEX mounts stay in the strict namespace.** The first whitelist build
    treated any loop device as a root manager's module image and dropped it.
    Every Android device mounts each APEX from a loop device, so that rule took
    `/apex/com.android.runtime` and `/apex/com.android.art` out of a denylisted
    app's namespace: the libraries stayed mapped, but the next page fault that
    had to be read from the file could not be satisfied, and the app died on an
    address with no mapping (a tombstone inside libc's `__cxa_atexit`, called
    from the heap-profiler thread). A loop device is no longer a root marker. A
    module image a root manager mounted is still dropped: the module tree rule
    catches the one on `/data/adb/modules`, and the whitelist catches any other,
    because a loop device at a point no stock device has is not stock.

*   **The strict namespace is a whitelist now, and it hides any root, not just
    the ones it knows.** A denylisted app used to lose the module mounts and the
    mounts a known root solution adds, which meant a manager nobody had written
    a rule for could still leave something visible. The strict namespace is now
    built the other way round: a mount stays only if a stock device would have
    it at that point (the stock point set, a real partition device, or a bind
    mount from inside a stock partition), and everything else is unmounted
    whatever created it. A manager that keeps its modules in a loop image, in a
    tmpfs at `/sbin`, in an overlay whose upper layer lives in `/data`, or in a
    bind mount from a directory nobody has heard of is hidden by the same rule,
    because no stock device has a mount at that point. On top of that, the
    file-based leftovers a root can leave without mounting anything are
    over-mounted inside the private namespace only: an empty tmpfs over `/sbin`,
    `/debug_ramdisk`, `/data/adb`, `/.magisk`, `/magisk`, `/data/local/tmp` and
    the vendor `xbin` directories, and `/dev/null` over any `su` binary and
    Magisk's init scripts. The real filesystem is never touched.
*   **What a kernel-level root leaves behind is hidden in what the app reads.**
    A kernel root mounts nothing, so no namespace can remove it, but it does
    leave text behind: the version string, the command line, the socket path in
    `/proc/net/unix`. The read hook that already hid `TracerPid` and the maps
    pathnames now also blanks the lines of `/proc/net/unix` that name this
    module, and blanks the root markers in a buffer that reads like a kernel
    version or a command line. A buffer that does not look like one of those is
    left exactly as it was, so an app reading its own data never has a word
    replaced. What remains out of reach is what the kernel answers to a syscall
    rather than a read: a supercall or a patched syscall table cannot be hidden
    from userspace, and this build does not pretend otherwise.

*   **64-bit only again, and the installer removes the 32-bit runtime.** The
    build before this one shipped both ABIs and bootlooped the device. Every
    boot shows the same cycle: the monitor hands `zygote_secondary` over, the
    32-bit tracer fails to attach ("failed to trace zygote (pid N, 32-bit)"), and
    the process dies anyway, `SIGSEGV` at pc 0 inside `__libc_init`, init
    respawns it and the boot never finishes. Same signature as the earlier
    32-bit hang, and the failed attach means the crash is in the stop/resume
    path rather than in anything the injected library did. So the arm64 install
    ships the 64-bit runtime only again: with `./bin/zygisk-ptrace32` absent the
    monitor disables abi 32 at startup and `zygote_secondary` is never handed
    over, frozen or injected. The installer now also deletes a stale
    `bin/zygisk-ptrace32` and `bin/zygiskd32`, because Magisk upgrades a module
    in place and a leftover tracer from an earlier flash would quietly turn abi
    32 back on. 64-bit apps keep the full runtime; 32-bit apps get no Zygisk
    modules.

*   **The WebUI About section says "Author", not "Authors".** One credit, one
    word, in the translation string and its fallback.

*   **One list decides the hiding, and it is the root manager's own.** The
    WebUI's "Apps" tab and its "no modules" list are gone, along with the flag
    file, the daemon bit and the loader branch behind them: the module keeps no
    per-app list of its own any more. What an app gets is decided by the root
    manager's own per-app hiding configuration, read where each one keeps it
    (Magisk's `denylist` table, KernelSU's per-app umount-modules answer from its
    driver, APatch's `package_config` exclude column). A listed app now gets the
    full hiding in one step: the module tree and the root solution's own mounts
    are both stripped from its mount namespace, so its mount table reads like a
    phone without root, and the modules are still injected into it, so LSPosed
    and every other enabled module keep working in that process. Before this
    build the denylist hid the module mounts only, and the strict namespace was
    tied to the no-modules list, which also skipped injection. If the root
    manager is unknown, too old, or has no such list, the module says so once in
    the log and runs with no per-app hiding; it never stands down and never
    fails a boot for it. When the daemon cannot answer for a process, only the
    module mounts are hidden, because stripping the root solution's mounts on a
    guess could take root away from an app that needs it.

*   **A monitor restart can no longer become a boot loop.** The device log from
    a failed boot showed the same cycle ten times: a monitor started, killed the
    running zygotes, handed one over, failed the other, and then a new monitor
    started and did it again, killing zygote every time. Each of those starts
    killed zygote on purpose, because the monitor treated every start as a
    late-load and killed any zygote that was already running. That is only ever
    right for a root that appears after boot (KernelSU LKM): on a normal boot
    post-fs-data runs before init execs zygote, so there is nothing to kill, and
    a kill there restarts Android from inside the monitor. Now the kill happens
    only when the bootstrap was entered from `late-load.sh`, and three more
    guards sit on top: the monitor refuses to start when another one is already
    alive, the startup script allows two starts per boot and then refuses with a
    line in the log, and a zygote pid is handed over at most once. One ABI's
    daemon failing to start also no longer stops the whole monitor. Finally, the
    injector's messages now name the ABI and no longer claim to request a zygote
    restart, and the monitor writes its hand-off and failure lines to stderr so
    the log shows them in the order they happened instead of in per-process
    blocks at exit.

*   **The boot can no longer hang on the logo.** Three ways the module could stop
    a boot were found and closed. First, a clean namespace was built with
    `unshare(CLONE_NEWNS)` and then unmounted into, without first making the tree
    private: a fresh namespace inherits the propagation flags of the one it was
    cloned from, and Android's init marks part of its tree shared, so an unmount
    inside the copy is a propagation event that reaches the live system. The
    namespace is now made recursively private before anything is unmounted, so
    every unmount stays inside it. Second, `post-fs-data.sh` ran the
    `post-fs-data.sh` of every other Zygisk module in the module directory,
    synchronously and with no time limit, in the one stage that must always
    finish and that Magisk already runs those scripts in: a script that waits for
    a socket, starts a daemon or locks a file stalled the whole boot on its
    second run. That mirror is gone, and the two commands this stage does run
    (`magisk --sqlite` and `magiskpolicy --live --apply`) are capped at five
    seconds each. Third, the monitor freezes zygote with SIGSTOP before handing
    it to the injector, so an injector that died without resuming it left zygote
    stopped for good: the tracer now resumes zygote on every exit it can catch,
    including a crash, and the monitor logs when it seizes init so the log says
    how far a boot got.

*   **A no-modules app no longer sees the root at all.** An app on the "no
    modules" list used to get no injection and no module mounts, which is what
    it needs, but its `/proc/self/mountinfo` still listed the root solution's own
    mounts: on the device this was found on, five `tmpfs` entries with source
    `magisk` (`/product/bin`, `/product/bin/magisk`, `/product/bin/magiskpolicy`,
    `/debug_ramdisk`, `/system/etc/permissions`). A detector inside the app only
    had to read its own mount table to see root. That list now gets a second,
    stricter clean namespace: the module tree goes, and everything the root
    solution mounted goes with it. The generic half of that rule is still
    structural, so it covers a solution nobody has named: a mount taken from
    anywhere in `/data/adb`, a mount pointed inside it, or an overlay whose
    layers live there is the solution's. On top of it come the well-known points
    (`/debug_ramdisk`, `/sbin`, `/product/bin`) and the source names the
    solutions use. The root manager's denylist keeps the narrow namespace
    exactly as it was, where the modules keep running and the root stays usable,
    and every app on neither list is untouched.

*   **A second list, for apps that must not see the framework.** The WebUI has a
    new Apps tab. An app on its "no modules" list gets no injection at all: no
    module library is mapped into it, no module hook exists, and it is switched
    into the clean mount namespace. That is the only promise worth making to a
    bank or a game that looks for injected code, because it is the only one a
    detector inside the process cannot contradict. The root manager's own
    denylist keeps its meaning: it hides the mounts and still runs the modules
    inside the app, which is what a browser that needs LSPosed wants. The list is
    one flag file per package in the work directory, so a change applies to the
    next start of that app with no daemon call and no reboot.
*   **The mount filter is structural, not name-based.** The clean namespace now
    removes a mount if, and only if, it is inside the module tree: the mount's
    root starts with `/adb/modules/` or `/data/adb/modules/`, or its mount point
    is under `/data/adb/modules`, or when it is backed by the same block device
    as whatever is mounted at `/data/adb/modules` (a loop image holding the
    modules). No source string is read and the active root solution is never
    asked, so the same rule covers Magisk, KernelSU, APatch, FolkPatch and
    anything that comes after them.
*   **The loader's own mapping is hidden.** `/proc/self/maps` no longer shows
    `libzygisk.so` or the work directory, and an app on the no-modules list arms
    the unloader immediately instead of waiting for the first property read, so
    the mapping disappears at the first thread the runtime creates.
*   **Sockets no longer name the module.** The daemon and the monitor keep their
    sockets in `/data/adb/.bridge` instead of the work directory, because
    `/proc/net/unix` lists every socket path to any process that can read it and
    procfs is not namespaced. Both sides fall back to the work directory when the
    directory is missing.
*   **Nothing is exported into the manager.** The loader used to call
    `setenv("ZYGISK_ENABLED", "1")` in the root manager's process. That is
    Magisk's own "the built-in Zygisk is running" variable, so the manager app
    and every child it spawned believed the built-in was on while it was off,
    and Magisk showed "Reboot to apply changes" for a switch nobody had touched.
    The call is gone.
*   **The stand-down check reads the root manager, not the environment.** The
    module stands down when the built-in Zygisk is genuinely on, and it now asks
    the root manager's own setting (Magisk: `settings.zygisk` in `magisk.db`,
    the same row the app reads) instead of `ZYGISK_ENABLED`, which any process
    could be carrying. KernelSU and APatch have no built-in Zygisk, so the check
    is always off there. If the setting cannot be read, the module runs and says
    so in its log, rather than guessing.
*   **The WebUI says when it is standing down.** When the built-in Zygisk is on,
    a banner on every page says the module is not running because the root
    manager is driving zygote, and what to do about it.
*   **A 64-bit device's 32-bit zygote is served too.** A phone with 32-bit apps
    runs two zygotes, `zygote64` and `zygote` (pid 4584 next to 4583 on the
    device this was found on), and only the 64-bit one was ever injected, so the
    Status tab could only say "Zygote 32-bit: Not available". One monitor now
    tracks both ABIs: it matches the target by executable path
    (`/system/bin/app_process64` and `/system/bin/app_process32`) instead of
    being built for a single ABI, forks the matching daemon for each, and writes
    both status rows. The install carries the 32-bit runtime on 64-bit devices
    (zygiskd32, zygisk-ptrace32, the 32-bit loader library), which it did not
    before. Each daemon reports to the one monitor socket and is told apart by
    the pid the kernel attaches to its datagram, so a message is never booked
    against the wrong zygote. If one ABI keeps failing it is left un-injected for
    that boot while the other keeps working, instead of stopping the monitor.

## 1.0.3 - Ezzeldine Zygisk

*   **The module description says Zygisk host.** The one user-facing string that
    still carried the old feature name is in `module.prop`, which the root
    manager shows in its module list. No code changed.

## 1.0.2 - Ezzeldine Zygisk

Hiding is now one behaviour instead of three choices, and it can no longer take
root away from the root manager.

*   **One mount mode.** Namespace switch is the only behaviour: zygote keeps its
    mounts and only a denylisted app is moved into the cached clean namespace on
    its first fork. The zygote-unmount path, the second (Root) namespace, the
    `mount_mode` file and the WebUI setting that chose between them are gone, so
    nothing can select another mode.
*   **The root manager is never hidden.** Its identity is resolved once at daemon
    start, per root solution: on Magisk from the database `requester` entry plus a
    scan of every user profile for the official, Alpha and Kitsune packages; on
    APatch/FolkPatch from its package scan plus an optional
    `/data/adb/ap/manager_package` override. The manager is exempt from hiding
    regardless of what the denylist says about a package sharing its uid, and a
    resolution failure is logged as an error instead of being ignored.
*   **Failing closed.** If the daemon cannot report a process's flags, the loader
    now hides the mounts from that process instead of exposing them.
*   **The module switch no longer reboots.** With Zygisk host switched on, each
    module row carries a switch that writes one flag and takes effect on the next
    app launch: no daemon call, no lifecycle scripts, no reboot. It stops the
    module loading into new processes; its files, its boot-time mounts and its own
    service stay until a reboot, and the row says so.
*   **Applying a staged update is a separate action.** It is the only path that
    reboots, and it is labelled as such.
*   **WebUI, English only.** The Japanese and Simplified Chinese locales, the
    language picker and its component are gone; a guard test asserts exactly one
    locale ships.
*   **Readable failures.** The error toast appends its marker after the message
    instead of before it, both output streams are shown (a reason on stderr was
    previously invisible), and every flag write is verified by reading the flag
    back, so a bridge that reports a false non-zero exit no longer turns a
    successful change into an error.

## 1.0 - Ezzeldine Zygisk

First release under this fork's own name, module id and update channel. Based on
OnyxZygisk v1.09 and aimed at one device: Samsung SM-A235F, Android 14, Magisk
31.1 with Magisk's built-in Zygisk disabled, arm64, SELinux enforcing.

*   **Renamed to Ezzeldine Zygisk.** Module id `ezzzygisk`, working directory
    `/data/adb/ezzzygisk`, log `/data/adb/ezzzygisk/ezzzygisk.log`, logcat tag
    `EzzZygisk`. It installs as a new module next to `onyxzygisk`, not as an
    upgrade, so the old module has to be removed by hand.
*   **Version 1.0 is versionCode 10000.** The code is derived from the version
    name (MAJOR*10000 + MINOR*100 + PATCH) because the Magisk app compares
    versionCode and never the version string.
*   **Updates come from this fork only.** `module.prop` points `updateJson` at
    `update.json` in this repository: a committed file that always exists, so an
    empty releases tab cannot break the check, and nothing points at the upstream
    project. The release workflow rewrites it whenever it publishes a release.
*   **The module applies its own SELinux rules again.** Magisk 31.x stopped
    applying a module's `sepolicy.rule`: magiskinit reads only
    `/data/adb/preinit/sepolicy.rule`, at pre-init, and magiskd no longer loads
    per-module rules. Without them zygote cannot traverse `/data/adb` (AOSP
    labels it `adb_data_file` and grants zygote no search there), so the injected
    loader could not open `/data/adb/ezzzygisk/lib64/libzygisk.so` and the
    injection ended in `remote openat(...) failed: -13` right after the entry
    point had been intercepted. `post-fs-data.sh` now runs
    `magiskpolicy --live --apply` on `sepolicy.rule` before the monitor starts,
    which is before the fresh zygote the monitor creates. KernelSU and APatch
    managers apply module rules themselves, so the call is Magisk only.
*   **A failed injection no longer takes the phone with it.** The tracer used to
    `kill(pid, SIGKILL)` a zygote it could not inject into; init respawns it, the
    monitor catches the fresh one, that fails the same way, and the device sat in
    a loop Magisk's boot-loop protection could never break. It now logs the
    failure, sends `SIGCONT` and exits non-zero, and the zygote crash-loop
    counter gives up after five attempts instead of restarting forever.
*   **Startup is observable.** `post-fs-data.sh`, `service.sh` and
    `zygisk-init.sh` append every decision to the module log and to logcat under
    `EzzZygisk`, the monitor's own stdout and stderr land in that log, and the
    WebUI Logs tab reads it first before falling back to logcat on the tags the
    runtime actually uses.

## v1.09 - WebUI rebuilt on React, and a versionCode that finally moves

*   **WebUI rebuilt from scratch on React 19 + Vite + Tailwind CSS 4**, replacing the Vue 3 frontend: a strictly monochrome design system (hierarchy from type, weight, hairlines, surface level and spacing, never from hue), five tabs (Status / Modules / FN / Logs / Settings), and a new interface-scale setting.
*   The Status tab now leads the runtime section with one plain word — Working / Stopped / Checking / Installed, not running / Unknown — with the raw monitor rows underneath as the evidence, so a partially healthy system reads as exactly that instead of collapsing into one coloured badge.
*   Added three build-time guards that scan the compiled output rather than the sources: no chromatic value can reach the stylesheet; every i18n key the sources use exists in `en.xml`; and the development bridge cannot reach a release bundle.
*   Added Playwright behaviour and axe accessibility suites (light, dark and amoled), replacing Vitest.
*   Module authors are credited in the WebUI About section.
*   **Fixed the released `versionCode`**: the android job cloned shallowly, so `git rev-list HEAD --count` returned 1 and every release archive shipped `versionCode=4` (the v1.08 asset is literally named `OnyxZygisk-v1.08-4-ebae065-release.zip`). Root managers compare that value, so a release cut without the fix would have reported the same number as v1.08 and never been offered as an update.
*   Fixed the android job aborting before compilation on the SDK package Google removed, by moving to `android-actions/setup-android@v4`.
*   Fixed a `webuiBuild` input that declared `package-lock.json` while the project uses pnpm; Gradle validates declared inputs before running a task, so the module zip build would have failed.

## v1.08 - ReZygisk compatibility and Magisk FN modules

* Added ReZygisk-compatible `SIGPIPE` protection for the daemon and companion processes.
* Added a best-effort `FileDescriptorInfo::ReopenOrDetach` hook for stale root-overlay file descriptors.
* Improved KernelSU Next detection, Waydroid fallback handling, Private Space manager UID matching, and `ksud` path compatibility.
* Added Samsung Android B Zygote JNI signature support.
* Added standard Magisk-installed FN modules with `fn.prop` discovery, native entry loading, and Magisk lifecycle ownership.
* Added a Magisk FN example package and validated the Zig loader core with Zig 0.14.1.

## 🧬 v1.1 - WebUI, FN Phase 2 & APatch Deep Adaptation 🧬

### 🌐 Built-in WebUI (manager app removed)
*   **WebUI replaces the Android manager app**: `zygiskd` now embeds an HTTP server (loopback `127.0.0.1:47654`, port overridable via `webui.port` / `--webui-port`) serving the management page and a JSON API — no companion app to install.
*   Pages: status dashboard, Zygisk module list, FN node management (list / toggle / install zip / remove), DenyList manager for the active root solution, APatch SuperKey & supercall console, logcat viewer.
*   The Android app (`app/`) and its Gradle configuration were removed.

### 🧩 FN (Functional Node) modules — phase 2 wired
*   **Loader injection (phase 2)**: FN entry libraries are now loaded into app processes and system_server by the loader, filtered by `trigger` (`app` / `system_server` / `zygote`) and `scope` / `apps` (allowlist / denylist, `pkg:sub` matching), ordered by `priority`. New `ReadFnModules` / `GetFnModuleDir` daemon actions.
*   **Script scheduling**: `post-fs-data.sh` runs at daemon start (`post_fs_data` trigger), `service.sh` at late-start (`boot` trigger); output is fed into the daemon log.
*   **Zip install**: `install_fn_node` validates the descriptor before touching disk, whitelists entries (no path traversal), applies the update flow in place, and sets script permissions.
*   Example node in `docs/examples/`.

### 🅰️ APatch comprehensive adaptation
*   `apd` detection via `/data/adb/ap/bin/apd` + robust `-V` parsing.
*   Real CSV parsing of `package_config` (quoted fields, malformed-row skipping, read retries) with **`to_uid` uid-range matching** for multi-user / work profiles.
*   Atomic config writes (tmp + rename, same as upstream `apd`); manager detection scans all user profiles.
*   **Kernel supercall interface** (`syscall 45`, `ver_and_cmd` handshake, `SuProfile`): grant/revoke root by uid range, list granted uids, query kernel safe mode, sync the kernel exclude list — driven from the WebUI with the SuperKey held in memory only.
*   Clean-namespace unmounting now covers all root overlay sources (`magisk`, `KSU`, `APatch`, `kpatch`).

### 🔧 Build & fixes
*   Fix `WORK_DIRECTORY` define mangling through the CMake → ninja pipeline on Windows hosts.

## 🧬 v1.0 - OnyxZygisk: A NeoZygisk Fork 🧬

First release of OnyxZygisk, forked from NeoZygisk v2.3 by JingMatrix.

### 🔄 Rebrand
*   **Full Rebrand**: Renamed the project from NeoZygisk to OnyxZygisk, including the module name, module ID (`onyxzygisk`), working directory (`/data/adb/onyxzygisk`), release artifacts, and all user-facing strings.

### ✨ New Features
*   **FN (Functional Node) Module Subsystem**: Added support for FN modules — declarative, scoped, hot-swappable extension units. See [docs/FN.md](../docs/FN.md) for the specification.
*   **OnyxZygisk Manager**: Added the official companion manager app (Android, Jetpack Compose + Material 3) in the `app/` directory.

## 🚀 v2.3 - Robustness & Improved Root Support 🚀

This release focuses on improving stability for older architectures, ensuring compatibility with the latest KernelSU interfaces.

### 🛠 KernelSU & Root Integration
*   **KernelSU Supercall Support**: Implemented the new `ioctl`-based supercall interface for KernelSU (v20000+). This replaces the deprecated `prctl` method, ensuring compatibility with the latest KernelSU versions.
*   **Relaxed Version Checks**: Version limits for KernelSU have been relaxed to support community variants, with warnings now issued in logs instead of strict enforcement.

### 📱 Android 12 & 32-bit Compatibility
*   **Direct FD Passing**: Migrated mount namespace transfers to use Unix domain sockets (`SCM_RIGHTS`). This resolves "Permission denied" errors (Errno 13) encountered on certain Android 12 (arm32) devices when accessing namespace paths via `/proc`.
*   **Ptrace Fallback Mechanism**: Introduced a fallback to `PTRACE_ATTACH` for kernels where `PTRACE_SEIZE` fails with an I/O error. This includes robust signal handling to ignore spurious "noise" signals during the injection process.
*   **Legacy Register Support**: Added support for `PTRACE_GETREGS` and `PTRACE_SETREGS` for 32-bit ARM devices that do not support modern regset interfaces.
*   **Path Correction**: Fixed the executable path for the 32-bit Zygote to correctly point to `/system/bin/app_process32`.

### 🐛 Bug Fixes & Internal Improvements
*   **Socket Communication Fix**: Resolved a critical buffer overwrite bug in `recv_fds` where control message validation was failing due to dummy data corruption.
*   **Improved Fossil Detection**: Enhanced the detection of suspicious "zygote fossils" by monitoring loop device mounts, improving the stealth and cleanliness of the environment.
*   **FD Sealing**: The daemon now gracefully ignores errors when adding seals to module file descriptors, improving compatibility with older or custom kernels that lack full sealing support.
*   **Protocol Synchronization**: Added status byte checks to the communication protocol to prevent stream desynchronization during namespace transfers.
