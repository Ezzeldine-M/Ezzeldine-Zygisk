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
use std::ffi::CString;
use std::fs;
use std::io::Error;
use std::os::fd::{AsFd, AsRawFd, OwnedFd, RawFd};
use std::sync::OnceLock;

/// Represents the two types of mount namespaces the daemon manages.
#[derive(Debug, Eq, PartialEq, Copy, Clone)]
#[repr(u8)]
pub enum MountNamespace {
    /// A "clean" namespace with all root-related mounts removed.
    Clean,
    /// The root namespace of the system, as seen by Zygote.
    Root,
}

impl TryFrom<u8> for MountNamespace {
    type Error = anyhow::Error;
    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(MountNamespace::Clean),
            1 => Ok(MountNamespace::Root),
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
    root_mnt_ns_fd: OnceLock<OwnedFd>,
}

impl MountNamespaceManager {
    /// Creates a new, empty `MountNamespaceManager`.
    pub fn new() -> Self {
        Self {
            clean_mnt_ns_fd: OnceLock::new(),
            root_mnt_ns_fd: OnceLock::new(),
        }
    }

    fn get_namespace_storage(&self, namespace_type: MountNamespace) -> &OnceLock<OwnedFd> {
        match namespace_type {
            MountNamespace::Clean => &self.clean_mnt_ns_fd,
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

                if namespace_type == MountNamespace::Clean {
                    // Create a new, private mount namespace for ourselves.
                    unsafe {
                        rustix_thread::unshare_unsafe(rustix_thread::UnshareFlags::NEWNS).unwrap();
                    }
                    // Unmount all root and module mounts.
                    Self::clean_mount_namespace().unwrap();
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

    /// Unmounts the module tree from the current mount namespace.
    ///
    /// The decision is made by where a mount lives, never by the name its
    /// source reports and never by asking which root solution is running, so the
    /// rule is the same on every solution and every Android version.
    /// `is_module_tree_mount` is the whole rule.
    fn clean_mount_namespace() -> Result<()> {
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
            let root = info.root.to_str().unwrap_or("");
            let mount_point = info.mount_point.to_str().unwrap_or("");
            let mount_source = info.mount_source.as_deref();
            if belongs_to_module_tree(root, mount_point, mount_source, module_device.as_deref()) {
                unmount_targets.push(info);
            }
        }

        // Unmount in reverse order of mnt_id to handle nested mounts correctly.
        unmount_targets.sort_by_key(|a| std::cmp::Reverse(a.mnt_id));

        for target in unmount_targets {
            let path = target.mount_point.to_str().unwrap_or("");
            debug!("Unmounting {} (mnt_id: {})", path, target.mnt_id);
            if let Ok(path_cstr) = CString::new(path.to_string()) {
                unsafe {
                    if libc::umount2(path_cstr.as_ptr(), libc::MNT_DETACH) == -1 {
                        error!("Failed to unmount {}: {}", path, Error::last_os_error());
                    }
                }
            }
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
}
