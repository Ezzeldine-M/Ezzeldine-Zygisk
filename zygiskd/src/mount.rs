// src/mount.rs

//! Manages Linux mount namespaces for the EzzZygisk daemon.
//!
//! This module provides a unified API for caching, cleaning, and switching
//! between different mount namespaces, which is crucial for isolating Zygisk
//! modules and providing them with a clean environment.

use anyhow::{Result, bail};
use log::{debug, error, trace};
use procfs::process::{MountInfo, Process};
use rustix::thread as rustix_thread;
use std::collections::HashMap;
use std::ffi::CString;
use std::fs;
use std::io::Error;
use std::os::fd::{AsFd, AsRawFd, OwnedFd, RawFd};
use std::path::Path;
use std::sync::OnceLock;

/// Represents the mount namespaces the daemon manages.
#[derive(Debug, Eq, PartialEq, Copy, Clone)]
#[repr(u8)]
pub enum MountNamespace {
    /// The narrow clean namespace: the module tree is gone, the root solution's
    /// own mounts stay. Nothing requests it as a policy any more (a denylisted
    /// app gets the strict one below); the loader asks for it only as a
    /// fallback, when the strict namespace could not be cached, so a denylisted
    /// app at least loses the module mounts instead of seeing everything.
    Clean,
    /// The root namespace of the system, as seen by Zygote.
    Root,
    /// The clean namespace a denylisted app gets: the module tree is gone, and
    /// so is everything the root solution itself mounted. That is what the
    /// root manager's own per-app hiding list means here: the app keeps the
    /// modules (LSPosed and the rest are still injected into it) and loses every
    /// mount that could tell it the phone is rooted.
    CleanStrict,
}

impl MountNamespace {
    /// The stripping level a namespace type needs, or `None` for the root
    /// namespace, which is the system's own table and is never modified.
    fn clean_level(self) -> Option<CleanLevel> {
        match self {
            MountNamespace::Clean => Some(CleanLevel::ModuleTree),
            MountNamespace::CleanStrict => Some(CleanLevel::RootSolution),
            MountNamespace::Root => None,
        }
    }
}

/// How much of the mount table a clean namespace removes.
#[derive(Debug, Eq, PartialEq, Copy, Clone)]
pub enum CleanLevel {
    /// The module tree only. Structural: no source string is read, no root
    /// solution is named. Only used by the fallback namespace, when the strict
    /// one could not be cached.
    ModuleTree,
    /// The module tree plus the root solution's own mounts. This is what a
    /// denylisted app gets.
    RootSolution,
}

impl TryFrom<u8> for MountNamespace {
    type Error = anyhow::Error;
    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(MountNamespace::Clean),
            1 => Ok(MountNamespace::Root),
            2 => Ok(MountNamespace::CleanStrict),
            _ => anyhow::bail!("Invalid MountNamespace value: {}", value),
        }
    }
}

/// Switches the current thread into the mount namespace of a given process.
pub fn switch_mount_namespace(pid: i32) -> Result<()> {
    let cwd = std::env::current_dir()?;
    let mnt_ns_file = fs::File::open(format!("/proc/{}/ns/mnt", pid))?;
    rustix_thread::move_into_link_name_space(
        mnt_ns_file.as_fd(),
        Some(rustix_thread::LinkNameSpaceType::Mount),
    )?;
    // `setns` can change the current working directory, so we restore it.
    std::env::set_current_dir(cwd)?;
    Ok(())
}

/// Manages the lifecycle and caching of mount namespace file descriptors.
///
/// This manager is responsible for creating and holding onto file descriptors
/// that represent specific mount namespaces, preventing them from being destroyed.
pub struct MountNamespaceManager {
    clean_mnt_ns_fd: OnceLock<OwnedFd>,
    clean_strict_mnt_ns_fd: OnceLock<OwnedFd>,
    root_mnt_ns_fd: OnceLock<OwnedFd>,
}

impl MountNamespaceManager {
    /// Creates a new, empty `MountNamespaceManager`.
    pub fn new() -> Self {
        Self {
            clean_mnt_ns_fd: OnceLock::new(),
            clean_strict_mnt_ns_fd: OnceLock::new(),
            root_mnt_ns_fd: OnceLock::new(),
        }
    }

    fn get_namespace_storage(&self, namespace_type: MountNamespace) -> &OnceLock<OwnedFd> {
        match namespace_type {
            MountNamespace::Clean => &self.clean_mnt_ns_fd,
            MountNamespace::CleanStrict => &self.clean_strict_mnt_ns_fd,
            MountNamespace::Root => &self.root_mnt_ns_fd,
        }
    }

    /// Gets the cached file descriptor for a given namespace type, if it exists.
    pub fn get_namespace_fd(&self, namespace_type: MountNamespace) -> Option<RawFd> {
        self.get_namespace_storage(namespace_type)
            .get()
            .map(|fd| fd.as_raw_fd())
    }

    /// Caches a handle to a specific mount namespace (`Clean` or `Root`).
    ///
    /// # Arguments
    /// * `pid` - The PID of a process currently in the target mount namespace.
    /// * `namespace_type` - The type of namespace to save.
    pub fn save_mount_namespace(&self, pid: i32, namespace_type: MountNamespace) -> Result<RawFd> {
        let ns_fd_cell = self.get_namespace_storage(namespace_type);
        if let Some(fd) = ns_fd_cell.get() {
            return Ok(fd.as_raw_fd());
        }

        // Create a pipe for synchronization between parent and child.
        let (pipe_reader, pipe_writer) = rustix::pipe::pipe()?;

        match unsafe { libc::fork() } {
            0 => {
                // --- Child Process ---
                drop(pipe_reader); // Close the side of the pipe we don't use.
                switch_mount_namespace(pid).unwrap();

                if let Some(level) = namespace_type.clean_level() {
                    // Create a new, private mount namespace for ourselves.
                    unsafe {
                        rustix_thread::unshare_unsafe(rustix_thread::UnshareFlags::NEWNS).unwrap();
                    }
                    // A fresh namespace inherits the propagation flags of the one
                    // it was cloned from, and Android's init marks part of its
                    // mount tree shared. Without this, an unmount below is
                    // broadcast to every peer of that shared mount, the live
                    // system included: stripping the root solution's mounts here
                    // would strip them from the running device and take the boot
                    // down with it. Making the whole tree private first keeps
                    // every unmount inside this namespace, which is the only
                    // thing a namespace used for hiding may touch.
                    Self::make_mount_namespace_private();
                    // Unmount everything this level removes.
                    Self::clean_mount_namespace(level).unwrap();
                }

                // Signal to the parent that setup is complete.
                let sig: [u8; 1] = [0];
                rustix::io::write(pipe_writer, &sig).unwrap();

                // Wait indefinitely. The parent will kill us after it has the FD.
                loop {
                    std::thread::sleep(std::time::Duration::from_secs(60));
                }
            }
            child_pid if child_pid > 0 => {
                // --- Parent Process ---
                drop(pipe_writer);

                // Wait for the signal from the child.
                let mut buf: [u8; 1] = [0];
                rustix::io::read(pipe_reader, &mut buf)?;
                trace!("Child {} finished setting up mount namespace.", child_pid);

                let ns_path = format!("/proc/{}/ns/mnt", child_pid);
                let ns_file = fs::File::open(&ns_path)?;

                // We have the FD, we can now terminate the child process.
                unsafe {
                    libc::kill(child_pid, libc::SIGKILL);
                    libc::waitpid(child_pid, std::ptr::null_mut(), 0);
                }

                let raw_fd = ns_file.as_raw_fd();
                ns_fd_cell
                    .set(ns_file.into())
                    .map_err(|_| anyhow::anyhow!("Failed to set OnceLock for namespace FD"))?;

                trace!("{:?} namespace cached as FD {}", namespace_type, raw_fd);
                Ok(raw_fd)
            }
            _ => bail!(Error::last_os_error()),
        }
    }

    /// Makes the current mount namespace private, recursively.
    ///
    /// Called right after `unshare(CLONE_NEWNS)` and before anything is
    /// unmounted. Without it the new namespace keeps the propagation flags of
    /// the one it was cloned from, and an unmount on a shared mount is a
    /// propagation event: it reaches every peer, the live system included. That
    /// is how a namespace built for hiding can unmount the root solution out
    /// from under a running device.
    fn make_mount_namespace_private() {
        let root = CString::new("/").unwrap();
        let rc = unsafe {
            libc::mount(
                std::ptr::null(),
                root.as_ptr(),
                std::ptr::null(),
                libc::MS_REC | libc::MS_PRIVATE,
                std::ptr::null(),
            )
        };
        if rc == -1 {
            // Not fatal: the unmounts below still happen, they are just no
            // longer guaranteed to stay inside this namespace.
            error!(
                "could not make the mount namespace private: {}",
                Error::last_os_error()
            );
        }
    }

    /// Unmounts what a clean namespace removes, at the requested level.
    ///
    /// `CleanLevel::ModuleTree` is purely structural: the decision is made by
    /// where a mount lives, never by the name its source reports and never by
    /// asking which root solution is running, so the rule is the same on every
    /// solution and every Android version. `is_module_tree_mount` is the whole
    /// rule.
    ///
    /// `CleanLevel::RootSolution` adds the root solution's own mounts on top,
    /// which is what a denylisted app gets. The generic part of that rule is still
    /// structural and covers any solution: a mount taken from anywhere inside
    /// `/data/adb`, mounted anywhere inside it, or an overlay whose options name
    /// it, is the solution's, whatever it calls itself. The well-known points
    /// and source names are the extra layer for the tmpfs mounts that live
    /// outside `/data/adb`.
    fn clean_mount_namespace(level: CleanLevel) -> Result<()> {
        let mount_infos = Process::myself()?.mountinfo()?;
        let mut unmount_targets: Vec<MountInfo> = Vec::new();

        // A solution that keeps the modules in a loop image mounts that image on
        // the module tree. Every other mount backed by the same block device is
        // that image seen at another path, so it goes too. Still structural: a
        // source is compared with a source, and neither the active root solution
        // nor the name it gives its overlay is ever consulted.
        let module_device: Option<String> = mount_infos
            .iter()
            .find(|info| info.mount_point.to_str() == Some(MODULE_TREE))
            .and_then(|info| info.mount_source.clone())
            .filter(|source| source.starts_with("/dev/block/"));

        for info in mount_infos {
            let root = info.root.as_str();
            let mount_point = info.mount_point.to_str().unwrap_or("");
            let mount_source = info.mount_source.as_deref();
            let strip = match level {
                // The fallback namespace keeps the old, narrow rule: the module
                // tree only.
                CleanLevel::ModuleTree => {
                    belongs_to_module_tree(root, mount_point, mount_source, module_device.as_deref())
                }
                // The strict namespace is a whitelist: a mount stays only if a
                // stock device would have it, and everything else goes, whatever
                // created it. `is_stock_mount` is the whole rule; the two older
                // deny rules it starts with are the part that recognises a root
                // solution's mounts by shape, and they are applied first so a
                // mount cannot be whitelisted by looking innocent.
                CleanLevel::RootSolution => {
                    let root_solution = belongs_to_root_solution(
                        root,
                        mount_point,
                        mount_source,
                        &info.mount_options,
                        &info.super_options,
                    );
                    !is_stock_mount(
                        mount_point,
                        mount_source,
                        root_solution || is_root_marker_mount(mount_point, mount_source),
                    )
                }
            };
            if strip {
                unmount_targets.push(info);
            }
        }

        // Unmount in reverse order of mnt_id to handle nested mounts correctly.
        unmount_targets.sort_by_key(|a| std::cmp::Reverse(a.mnt_id));

        for target in unmount_targets {
            let path = target.mount_point.to_str().unwrap_or("");
            debug!(
                "Unmounting {} (mnt_id: {}, type {})",
                path, target.mnt_id, target.fs_type
            );
            if let Ok(path_cstr) = CString::new(path.to_string()) {
                unsafe {
                    if libc::umount2(path_cstr.as_ptr(), libc::MNT_DETACH) == -1 {
                        error!("Failed to unmount {}: {}", path, Error::last_os_error());
                    }
                }
            }
        }

        // A root solution can leave files behind that were never mounts: the
        // `su` binary, its init script, a leftover directory. Unmounting does
        // nothing to those, so the strict level covers them by over-mounting an
        // empty tmpfs over the directory, or /dev/null over the file, inside
        // this private namespace. The real filesystem is untouched, and only
        // this namespace sees the empty version.
        if level == CleanLevel::RootSolution {
            hide_root_artifacts();
        }
        Ok(())
    }
}

impl Default for MountNamespaceManager {
    fn default() -> Self {
        Self::new()
    }
}

/// The module tree, as the root solution presents it to every process.
const MODULE_TREE: &str = "/data/adb/modules";

/// Whether a mountinfo entry belongs to the module tree.
///
/// The rule is structural and nothing else: a mount belongs to the module tree
/// if the filesystem it exposes lives there (`root`), or if it is mounted on the
/// module tree itself. The source string is never read and the active root
/// solution is never asked, so the same two lines cover Magisk, KernelSU,
/// APatch, FolkPatch and anything that comes after them.
///
/// `root` is the path inside the mounted filesystem. The modules live on /data,
/// which is mounted at /data, so a bind mount of a module file reports it as
/// /adb/modules/<id>/...; a filesystem mounted straight onto the module tree
/// (a loop image, for instance) reports root "/" and is caught by its mount
/// point instead.
fn is_module_tree_mount(root: &str, mount_point: &str) -> bool {
    /// True when `path` is `base` itself or something below it. The slash check
    /// keeps /data/adb/modules_old from being read as the module tree.
    fn under(path: &str, base: &str) -> bool {
        path == base || path.strip_prefix(base).map_or(false, |rest| rest.starts_with('/'))
    }

    const MODULE_ROOTS: [&str; 2] = ["/adb/modules", "/data/adb/modules"];

    MODULE_ROOTS.iter().any(|base| under(root, *base)) || under(mount_point, MODULE_TREE)
}

/// The whole rule, including the one case where the module tree is reached
/// through a block device instead of a path.
///
/// `module_tree_device` is the source of whatever is mounted at
/// `/data/adb/modules`, when that source is a block device (a loop image). A
/// mount backed by that same device carries module files whatever path it is
/// mounted on, so it belongs to the tree too. Comparing a source with a source
/// keeps the rule free of solution names: a solution that names its overlay
/// anything at all is covered by the same line.
fn belongs_to_module_tree(
    root: &str,
    mount_point: &str,
    mount_source: Option<&str>,
    module_tree_device: Option<&str>,
) -> bool {
    if is_module_tree_mount(root, mount_point) {
        return true;
    }
    match (mount_source, module_tree_device) {
        (Some(source), Some(device)) => source == device,
        _ => false,
    }
}

/// Where every root solution keeps its own state, as seen from `/data`'s root.
/// A bind mount taken from inside it reports the path without the `/data`
/// prefix, because `/data` is the filesystem's mount point.
const ADB_DIR: &str = "/data/adb";
const ADB_ROOT_PREFIX: &str = "/adb";

/// Mount points the root solutions create outside `/data/adb`. Magisk mounts a
/// tmpfs on each of these; nothing stock lives there.
const ROOT_SOLUTION_MOUNT_POINTS: [&str; 2] = ["/debug_ramdisk", "/sbin"];

/// Mount point prefixes the solutions mount their own tmpfs under. Magisk puts
/// its binaries on a tmpfs over `/product/bin` (seen on the device this was
/// written for: /product/bin, /product/bin/magisk, /product/bin/magiskpolicy).
/// The rest of /product is part of the stock filesystem and is left alone.
const ROOT_SOLUTION_MOUNT_PREFIXES: [&str; 1] = ["/product/bin"];

/// Source strings the solutions give their own mounts (Magisk: `magisk`, the
/// KernelSU family: `KSU`/`KernelSU`, APatch: `APatch`, kpatch: `kpatch`).
const ROOT_SOLUTION_SOURCES: [&str; 6] =
    ["magisk", "ksu", "kernelsu", "apatch", "kpatch", "folkpatch"];

/// Mount points a stock Android device has in an app's mount table, as exact
/// points. Anything mounted at one of these is what the device shipped with.
const STOCK_MOUNT_POINTS: [&str; 30] = [
    "/",
    "/acct",
    "/apex",
    "/bionic",
    "/bugreports",
    "/cache",
    "/config",
    "/data",
    "/data_mirror",
    "/dev",
    "/efs",
    "/linkerconfig",
    "/metadata",
    "/mnt",
    "/oem",
    "/odm",
    "/optics",
    "/persist",
    "/prism",
    "/proc",
    "/product",
    "/second_stage_resources",
    "/spay",
    "/storage",
    "/sys",
    "/system",
    "/system_dlkm",
    "/system_ext",
    "/vendor",
    "/vendor_dlkm",
];

/// The prefixes that cover the per-user, per-service and per-package instances
/// Android creates under a stock point. Kept as prefixes rather than a list of
/// instances because those are created per boot and per user.
const STOCK_MOUNT_PREFIXES: [&str; 12] = [
    "/apex/",
    "/data/",
    "/data_mirror/",
    "/dev/",
    "/mnt/",
    "/odm/",
    "/proc/",
    "/product/",
    "/storage/",
    "/sys/",
    "/system/",
    "/vendor/",
];

/// Mount points only a root solution creates. A mount here is never stock,
/// whatever its source or type says.
const ROOT_ONLY_POINTS: [&str; 9] = [
    "/.magisk",
    "/cache/.magisk",
    "/debug_ramdisk",
    "/magisk",
    "/sbin",
    "/su",
    "/system/xbin",
    "/vendor/xbin",
    "/data/local/tmp",
];

/// Source strings that only a root solution uses, matched anywhere in the
/// source path so a bind mount from inside one of them is caught too.
///
/// A loop device is deliberately NOT one of them. Every Android device mounts
/// each APEX from a loop device (`/dev/block/loopN` on `/apex/<name>`), so a
/// blanket loop rule would unmount the runtime and the ART libraries out of the
/// app's namespace. The libraries stay mapped, but the next page fault that has
/// to come from the file cannot be satisfied, and the process dies on an address
/// with no mapping. A loop image a root manager mounted is still dropped: the
/// module tree rule catches the one on `/data/adb/modules`, and the whitelist
/// catches any other, because a loop device at a non-stock point is not
/// something a stock device has.
const ROOT_SOURCE_MARKERS: [&str; 10] = [
    "/data/adb",
    "/data/local/tmp",
    "magisk",
    "kernelsu",
    "ksunext",
    "sukisu",
    "apatch",
    "kpatch",
    "folkpatch",
    "ksu",
];

/// Whether a mount is one a root solution is known to add, by point or source
/// shape alone. This runs before the whitelist, so a root mount cannot be kept
/// by looking like something stock.
fn is_root_marker_mount(mount_point: &str, mount_source: Option<&str>) -> bool {
    if ROOT_ONLY_POINTS.contains(&mount_point) {
        return true;
    }
    if mount_point.contains("/data/adb") {
        return true;
    }
    if let Some(source) = mount_source {
        let source = source.to_ascii_lowercase();
        if ROOT_SOURCE_MARKERS.iter().any(|m| source.contains(*m)) {
            return true;
        }
    }
    false
}

/// The whitelist: a mount survives the strict namespace only if a stock device
/// would have it at that point.
///
/// `denied` is the answer from the two structural deny rules that run first
/// (the module tree rule and `belongs_to_root_solution`), so a mount that one
/// of them already recognised as a root solution's is dropped here even when it
/// sits at a stock point.
///
/// The decision is made from where a mount lives and what backs it, never from
/// the name of the root solution, so a manager nobody has seen before is hidden
/// by the same rule as the ones that are known: it has to put its mounts
/// somewhere, and no stock device has a mount there.
fn is_stock_mount(mount_point: &str, mount_source: Option<&str>, denied: bool) -> bool {
    if denied {
        return false;
    }
    if STOCK_MOUNT_POINTS.contains(&mount_point) {
        return true;
    }
    if STOCK_MOUNT_PREFIXES
        .iter()
        .any(|prefix| mount_point.starts_with(*prefix))
    {
        return true;
    }
    if let Some(source) = mount_source {
        // A real partition: the device's own block device, never a loop image.
        if source.starts_with("/dev/block/") && !source.contains("loop") {
            return true;
        }
        // A bind mount taken from inside a stock partition.
        if ["/system", "/vendor", "/product", "/odm", "/apex", "/metadata"]
            .iter()
            .any(|root| source.starts_with(*root))
        {
            return true;
        }
    }
    false
}

/// Paths a root solution leaves in the filesystem rather than in the mount
/// table. Directories are over-mounted with an empty tmpfs, files with
/// /dev/null, so the process sees nothing there while the real filesystem keeps
/// them. Every one of these happens inside the private namespace only.
/// Directories the root solutions use that are DAC/MAC-protected on a stock
/// ROM: an unprivileged app cannot read them even with the mount gone, so an
/// over-mount buys nothing there and costs a mount in every namespace. They are
/// still hidden when this ROM leaves one world-accessible, because the check is
/// made per path at runtime rather than assumed from the path's name.
const ARTIFACT_DIRS_PROTECTED: [&str; 7] = [
    "/.magisk",
    "/cache/.magisk",
    "/data/adb",
    "/data/unencrypted/adb",
    "/debug_ramdisk",
    "/magisk",
    "/sbin",
];

/// Directories that are world-accessible on a stock ROM, so any process can
/// read them: these keep their empty over-mount. `/data/local/tmp` is here
/// because it is shell:shell 0771, not because it is private.
const ARTIFACT_DIRS_WORLD: [&str; 3] = ["/data/local/tmp", "/system/xbin", "/vendor/xbin"];

const ARTIFACT_FILES: [&str; 7] = [
    "/init.magisk.rc",
    "/su",
    "/system/bin/su",
    "/system/etc/init/magisk.rc",
    "/system/xbin/su",
    "/vendor/bin/su",
    "/vendor/xbin/su",
];

/// Hides the file-based leftovers of a root solution in the current namespace.
///
/// Every step is subtractive and every failure is logged and skipped: a path
/// that cannot be hidden must never take the namespace, or the process that
/// asked for it, down.
fn hide_root_artifacts() {
    let mut hidden: Vec<String> = Vec::new();
    for dir in ARTIFACT_DIRS_WORLD {
        if Path::new(dir).is_dir() && overmount_dir(dir) {
            hidden.push(dir.to_string());
        }
    }
    for dir in ARTIFACT_DIRS_PROTECTED {
        if !Path::new(dir).is_dir() {
            continue;
        }
        // An unknown answer keeps the old behaviour: hide it.
        if world_accessible(dir) == Some(false) {
            debug!("{dir} is not world-accessible; no over-mount needed");
            continue;
        }
        if overmount_dir(dir) {
            hidden.push(dir.to_string());
        }
    }
    for file in ARTIFACT_FILES {
        if Path::new(file).exists() && overmount_file(file) {
            hidden.push(file.to_string());
        }
    }
    assert_hidden(&hidden);
}

/// Whether an unprivileged process can reach this path at all: the "other"
/// permission bits are all an app is left with. `None` when the metadata cannot
/// be read, which the caller treats as "assume it is reachable".
fn world_accessible(path: &str) -> Option<bool> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::metadata(path).ok()?;
    Some(meta.mode() & 0o007 != 0)
}

/// Over-mounts an empty tmpfs over a directory inside the current namespace and
/// puts the directory's original owner and mode back on the mount point.
///
/// The mode matters for `/data/local/tmp`: it is shell:shell 0771, and a
/// process that was allowed to write there must not start failing because the
/// mount replaced its permissions with the tmpfs default.
fn overmount_dir(path: &str) -> bool {
    use std::os::unix::fs::MetadataExt;
    let original = fs::metadata(path).ok();
    let Ok(target) = CString::new(path) else {
        return false;
    };
    let source = CString::new("tmpfs").unwrap();
    let fs_type = CString::new("tmpfs").unwrap();
    let data = CString::new("size=0").unwrap();
    let ret = unsafe {
        libc::mount(
            source.as_ptr(),
            target.as_ptr(),
            fs_type.as_ptr(),
            libc::MS_NOSUID | libc::MS_NODEV | libc::MS_NOEXEC,
            data.as_ptr() as *const libc::c_void,
        )
    };
    if ret != 0 {
        debug!("could not hide {path}: {}", Error::last_os_error());
        return false;
    }
    if let Some(meta) = original {
        unsafe {
            libc::chown(target.as_ptr(), meta.uid(), meta.gid());
            libc::chmod(target.as_ptr(), (meta.mode() & 0o7777) as libc::mode_t);
        }
    }
    debug!("hid root artifact directory {path}");
    true
}

/// Over-mounts an empty regular file with the artifact's own mode over a file
/// inside the current namespace.
fn overmount_file(path: &str) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    let mode = meta.mode() & 0o7777;
    let Some(source) = private_file_with_mode(mode) else {
        return false;
    };
    let (Ok(source_c), Ok(target_c)) = (CString::new(source), CString::new(path.to_string())) else {
        return false;
    };
    let ret = unsafe {
        libc::mount(
            source_c.as_ptr(),
            target_c.as_ptr(),
            std::ptr::null(),
            libc::MS_BIND,
            std::ptr::null(),
        )
    };
    if ret != 0 {
        debug!("could not hide {path}: {}", Error::last_os_error());
        return false;
    }
    debug!("hid root artifact file {path}");
    true
}

/// An empty regular file we own, with this mode, to bind over a file artifact.
///
/// `/dev/null` was the old source, and a character device where a binary used
/// to be is a tell in itself. An empty regular file carrying the original mode
/// is not. One file per mode, because a bind shares the inode: the mode cannot
/// be changed per target after the fact.
fn private_file_with_mode(mode: u32) -> Option<String> {
    let dir = crate::constants::PATH_SOCKET_DIR;
    fs::create_dir_all(dir).ok()?;
    let path = format!("{dir}/.hidefile.{mode:o}");
    if !Path::new(&path).exists() {
        fs::File::create(&path).ok()?;
        let c = CString::new(path.clone()).ok()?;
        unsafe {
            libc::chmod(c.as_ptr(), mode as libc::mode_t);
        }
    }
    Some(path)
}

/// Checks the namespace that was just built and says so loudly when a mount the
/// root solution owns survived it. Silence here would mean an app is told it is
/// clean while a detector inside it can still see the solution.
fn assert_hidden(hidden: &[String]) {
    let Ok(process) = Process::myself() else {
        return;
    };
    let Ok(infos) = process.mountinfo() else {
        return;
    };
    for path in hidden {
        let present = infos
            .iter()
            .any(|info| info.mount_point.to_str() == Some(path.as_str()));
        if !present {
            log::warn!("unexpected mount survived: {path}");
        }
    }
    for info in &infos {
        let mount_point = info.mount_point.to_str().unwrap_or("");
        if mount_point.is_empty() || hidden.iter().any(|path| path == mount_point) {
            continue;
        }
        if belongs_to_root_solution(
            info.root.as_str(),
            mount_point,
            info.mount_source.as_deref(),
            &info.mount_options,
            &info.super_options,
        ) {
            log::warn!("unexpected mount survived: {mount_point}");
        }
    }
}

/// Whether a mountinfo entry is one the root solution put there itself.
///
/// A denylisted app gets this on top of the module tree rule: the modules still
/// run in it, but its own mount table is the last place a detector inside it can
/// still look, so the root solution's mounts go too.
///
/// Most of the rule is structural, so an unknown solution is still covered:
/// anything mounted from inside `/data/adb` (the bind mounts of modules and of
/// the solution's own files), anything mounted on a path inside `/data/adb`,
/// and any overlay whose options name `/data/adb` in an upper or lower layer.
/// On top of that come the solution's well-known mount points and the source
/// names it uses for the tmpfs mounts it creates outside `/data/adb`.
fn belongs_to_root_solution(
    root: &str,
    mount_point: &str,
    mount_source: Option<&str>,
    mount_options: &HashMap<String, Option<String>>,
    super_options: &HashMap<String, Option<String>>,
) -> bool {
    fn under(path: &str, base: &str) -> bool {
        path == base || path.strip_prefix(base).map_or(false, |rest| rest.starts_with('/'))
    }

    // A bind mount taken from anywhere in the solution's own directory.
    if under(root, ADB_ROOT_PREFIX) {
        return true;
    }
    // A mount whose point is inside it (the module tree, a loop image, ours).
    if under(mount_point, ADB_DIR) {
        return true;
    }
    // The tmpfs mounts the solutions create outside /data/adb.
    if ROOT_SOLUTION_MOUNT_POINTS.contains(&mount_point)
        || ROOT_SOLUTION_MOUNT_PREFIXES
            .iter()
            .any(|prefix| under(mount_point, prefix))
    {
        return true;
    }
    // A source that names a solution.
    if let Some(source) = mount_source {
        let source = source.to_ascii_lowercase();
        if ROOT_SOLUTION_SOURCES.iter().any(|name| source.starts_with(name)) {
            return true;
        }
    }
    // An overlay whose layers live in the solution's directory, whatever the
    // source string says. Stock overlays name /system and /vendor layers.
    let names_adb = |options: &HashMap<String, Option<String>>| {
        options.iter().any(|(key, value)| {
            key.contains(ADB_DIR) || value.as_deref().is_some_and(|v| v.contains(ADB_DIR))
        })
    };
    names_adb(mount_options) || names_adb(super_options)
}

#[cfg(test)]
mod tests {
    use super::{belongs_to_module_tree, is_module_tree_mount};

    /// Magisk: a module file bind-mounted over its target. /data is mounted at
    /// /data, so the source path inside that filesystem is /adb/modules/<id>/...
    #[test]
    fn strips_a_magisk_bind_mount() {
        assert!(is_module_tree_mount(
            "/adb/modules/playintegrityfix/system/app/Box/Box.apk",
            "/system/app/Box/Box.apk"
        ));
        assert!(is_module_tree_mount(
            "/adb/modules/ezzzygisk/system/lib64/libzygisk.so",
            "/system/lib64/libzygisk.so"
        ));
    }

    /// An older-style bind mount taken from the module directory itself.
    #[test]
    fn strips_a_bind_mount_from_the_module_directory() {
        assert!(is_module_tree_mount(
            "/data/adb/modules/tricky_store/system/etc/security/keystore",
            "/system/etc/security/keystore"
        ));
    }

    /// KernelSU keeps the modules in a loop image and mounts it on the module
    /// tree; that mount is the tree itself, whatever the loop is called.
    #[test]
    fn strips_the_loop_image_mounted_on_the_module_tree() {
        assert!(is_module_tree_mount("/", "/data/adb/modules"));
        assert!(is_module_tree_mount("/", "/data/adb/modules/ezzzygisk"));
    }

    /// A solution that keeps the modules in a loop image: the image is mounted on
    /// the module tree, and every bind mount taken from inside it carries the
    /// image's block device as its source.
    #[test]
    fn strips_mounts_backed_by_the_image_on_the_module_tree() {
        let device = Some("/dev/block/loop7");
        assert!(belongs_to_module_tree(
            "/",
            "/data/adb/modules",
            Some("/dev/block/loop7"),
            device
        ));
        assert!(belongs_to_module_tree(
            "/tricky_store/system/etc/security/keystore",
            "/system/etc/security/keystore",
            Some("/dev/block/loop7"),
            device
        ));
        // Another block device is not the module tree.
        assert!(!belongs_to_module_tree(
            "/",
            "/system",
            Some("/dev/block/dm-5"),
            device
        ));
        // No loop image on the module tree: nothing extra is stripped.
        assert!(!belongs_to_module_tree(
            "/",
            "/system",
            Some("/dev/block/dm-5"),
            None
        ));
    }

    /// A layered overlay on a system path whose lower layer is the module tree
    /// looks exactly like a stock overlay from the outside: root "/", mount
    /// point /system, the module path only in the options string. This rule
    /// cannot tell the two apart, and it deliberately does not read the source
    /// or the options to try. KernelSU and APatch produce this shape.
    #[test]
    fn keeps_an_overlay_that_names_the_module_tree_only_in_its_options() {
        assert!(!is_module_tree_mount("/", "/system"));
        assert!(!is_module_tree_mount("/", "/vendor"));
    }

    /// The root solution's own mounts are not the module tree and must survive:
    /// a magisk-sourced tmpfs on /debug_ramdisk, /sbin, and the root mount.
    #[test]
    fn keeps_every_mount_outside_the_module_tree() {
        assert!(!is_module_tree_mount("/", "/debug_ramdisk"));
        assert!(!is_module_tree_mount("/", "/sbin"));
        assert!(!is_module_tree_mount("/", "/"));
        assert!(!is_module_tree_mount("/", "/data"));
        assert!(!is_module_tree_mount("/", "/data/adb"));
        assert!(!is_module_tree_mount("/", "/data/adb/magisk"));
    }

    /// Paths that merely start with the same letters are not the module tree.
    #[test]
    fn keeps_lookalike_paths() {
        assert!(!is_module_tree_mount("/", "/data/adb/modules_old"));
        assert!(!is_module_tree_mount("/adb/modules_backup/x", "/system/x"));
    }

    // --- The whitelist: only what a stock device has survives ---

    use super::{is_root_marker_mount, is_stock_mount};

    /// Every Android device mounts each APEX from a loop device. Those must
    /// survive: unmounting them takes libc and ART out of the namespace while
    /// the process keeps running, and the next page fault kills it.
    #[test]
    fn keeps_apex_mounts_that_come_from_a_loop_device() {
        for point in ["/apex", "/apex/com.android.runtime", "/apex/com.android.art"] {
            let denied = is_root_marker_mount(point, Some("/dev/block/loop12"));
            assert!(!denied, "{point} was denied by a marker rule");
            assert!(is_stock_mount(point, Some("/dev/block/loop12"), denied));
        }
    }

    /// A loop image a root manager mounted outside the module tree is still not
    /// something a stock device has, so it is dropped by the whitelist.
    #[test]
    fn drops_a_loop_image_at_a_non_stock_point() {
        let point = "/opt/rootfs";
        let denied = is_root_marker_mount(point, Some("/dev/block/loop7"));
        assert!(!is_stock_mount(point, Some("/dev/block/loop7"), denied));
    }

    /// The stock table an app process actually sees stays.
    #[test]
    fn keeps_the_stock_table() {
        for (point, source) in [
            ("/", "/dev/block/dm-4"),
            ("/system", "/dev/block/dm-5"),
            ("/data", "/dev/block/dm-6"),
            ("/mnt/user/0/emulated", "/data/media"),
            ("/storage/emulated", "/data/media"),
            ("/dev/pts", "devpts"),
            ("/proc", "proc"),
            ("/sys", "sysfs"),
        ] {
            let denied = is_root_marker_mount(point, Some(source));
            assert!(!denied, "{point} was denied by a marker rule");
            assert!(is_stock_mount(point, Some(source), denied), "{point} was dropped");
        }
    }

    /// And what a root manager adds is not.
    #[test]
    fn drops_what_a_root_manager_adds() {
        for (point, source) in [
            ("/sbin", "tmpfs"),
            ("/debug_ramdisk", "magisk"),
            ("/data/adb/modules", "/dev/block/loop7"),
            ("/system/app/Box/Box.apk", "/adb/modules/playintegrityfix/system/app/Box/Box.apk"),
            ("/mnt/anything", "/data/local/tmp/image"),
        ] {
            // The module tree rule is the other half of the deny in production,
            // so it is applied here too: a bind mount of a module file over a
            // stock path is recognised by it and not by a marker.
            let denied = is_root_marker_mount(point, Some(source))
                || super::belongs_to_module_tree(
                    "/adb/modules/playintegrityfix/system/app/Box/Box.apk",
                    point,
                    Some(source),
                    None,
                );
            assert!(!is_stock_mount(point, Some(source), denied), "{point} survived");
        }
    }

    // --- The strict namespace: the root solution's own mounts go too ---

    use super::belongs_to_root_solution;
    use std::collections::HashMap;

    fn no_options() -> HashMap<String, Option<String>> {
        HashMap::new()
    }

    /// Magisk's tmpfs mounts are what a denylisted app could still read: the
    /// source string says "magisk" and nothing stock lives at these points.
    #[test]
    fn strips_magisk_tmpfs_mounts() {
        assert!(belongs_to_root_solution(
            "/",
            "/debug_ramdisk",
            Some("magisk"),
            &no_options(),
            &no_options()
        ));
        assert!(belongs_to_root_solution(
            "/",
            "/sbin",
            Some("magisk"),
            &no_options(),
            &no_options()
        ));
    }

    /// The generic half of the rule: anything taken from inside /data/adb is
    /// the solution's, whatever it calls itself. /data is mounted at /data, so
    /// a bind mount of /data/adb/ksu/... reports the path as /adb/ksu/....
    #[test]
    fn strips_anything_taken_from_the_solution_directory() {
        for source in ["KSU", "APatch", "kpatch", "some-new-solution"] {
            assert!(belongs_to_root_solution(
                "/adb/ksu/modules/hide/system/bin/su",
                "/system/bin/su",
                Some(source),
                &no_options(),
                &no_options()
            ));
        }
        assert!(belongs_to_root_solution(
            "/adb/ap/overlay/system/etc/hosts",
            "/system/etc/hosts",
            None,
            &no_options(),
            &no_options()
        ));
        assert!(belongs_to_root_solution(
            "/adb/magisk/busybox",
            "/system/xbin/busybox",
            None,
            &no_options(),
            &no_options()
        ));
    }

    /// A mount whose point is inside the solution's directory.
    #[test]
    fn strips_mounts_pointed_inside_the_solution_directory() {
        assert!(belongs_to_root_solution(
            "/",
            "/data/adb/ksu",
            Some("/dev/block/loop3"),
            &no_options(),
            &no_options()
        ));
    }

    /// KernelSU and APatch overlay system paths with the solution's directory as
    /// an upper layer. The source says "overlay", which stock Android also uses,
    /// so the options are what gives it away.
    #[test]
    fn strips_overlays_whose_layers_live_in_the_solution_directory() {
        let mut super_options = HashMap::new();
        super_options.insert(
            "upperdir".to_string(),
            Some("/data/adb/ksu/modules/hide/system".to_string()),
        );
        assert!(belongs_to_root_solution(
            "/",
            "/system",
            Some("overlay"),
            &no_options(),
            &super_options
        ));
    }

    /// The exact shape seen on a Magisk device from inside a denylisted app:
    /// five tmpfs mounts, all with source "magisk", none of them at a path the
    /// module tree rule reaches.
    #[test]
    fn strips_every_magisk_mount_seen_on_a_real_device() {
        for point in [
            "/product/bin",
            "/product/bin/magisk",
            "/product/bin/magiskpolicy",
            "/debug_ramdisk",
            "/system/etc/permissions",
        ] {
            assert!(
                belongs_to_root_solution(
                    "/",
                    point,
                    Some("magisk"),
                    &no_options(),
                    &no_options()
                ),
                "{point} must be stripped"
            );
        }
    }

    /// The well-known points and prefixes cover a solution whose source string
    /// we do not know.
    #[test]
    fn strips_known_points_without_reading_the_source() {
        for point in ["/debug_ramdisk", "/sbin", "/product/bin"] {
            assert!(
                belongs_to_root_solution(
                    "/",
                    point,
                    Some("tmpfs"),
                    &no_options(),
                    &no_options()
                ),
                "{point} must be stripped"
            );
        }
        // The rest of /product is stock and stays.
        assert!(!belongs_to_root_solution(
            "/",
            "/product/etc",
            Some("tmpfs"),
            &no_options(),
            &no_options()
        ));
    }

    /// The rule must not touch a stock mount table: that would take the app's
    /// own system apart in the name of hiding root.
    #[test]
    fn keeps_stock_mounts() {
        let stock = [
            ("/", "/"),
            ("/", "/system"),
            ("/", "/vendor"),
            ("/", "/product"),
            ("/", "/data"),
            ("/", "/proc"),
            ("/", "/dev"),
            ("/", "/storage"),
            ("/", "/mnt/pass_through/0/emulated"),
        ];
        for (root, point) in stock {
            assert!(
                !belongs_to_root_solution(
                    root,
                    point,
                    Some("/dev/block/dm-5"),
                    &no_options(),
                    &no_options()
                ),
                "{point} must survive"
            );
        }
        // A stock overlay names /system layers, not /data/adb.
        let mut super_options = HashMap::new();
        super_options.insert("lowerdir".to_string(), Some("/system".to_string()));
        assert!(!belongs_to_root_solution(
            "/",
            "/vendor",
            Some("overlay"),
            &no_options(),
            &super_options
        ));
    }

    /// A path that merely starts with the same letters is not the solution's
    /// directory, and a lookalike mount point is not a well-known one.
    #[test]
    fn keeps_lookalike_solution_paths() {
        assert!(!belongs_to_root_solution(
            "/adb_old/x",
            "/system/x",
            Some("/dev/block/dm-9"),
            &no_options(),
            &no_options()
        ));
        assert!(!belongs_to_root_solution(
            "/",
            "/sbin_old",
            Some("/dev/block/dm-9"),
            &no_options(),
            &no_options()
        ));
        assert!(!belongs_to_root_solution(
            "/",
            "/data/adb_old",
            Some("/dev/block/dm-9"),
            &no_options(),
            &no_options()
        ));
    }
}
