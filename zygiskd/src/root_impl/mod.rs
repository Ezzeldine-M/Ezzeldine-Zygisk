// src/root_impl/mod.rs

//! A module for detecting and interfacing with the underlying root solution.
//!
//! It supports APatch, KernelSU, and Magisk. The active root solution is detected
//! once at startup and cached for all subsequent calls.

mod apatch;
mod kernelsu;
mod magisk;

use std::sync::OnceLock;

/// Represents the detected root solution on the system.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootImpl {
    /// No supported root solution was found.
    None,
    /// A supported root solution was found, but its version is too old.
    TooOld,
    /// Multiple conflicting root solutions were detected.
    Multiple,
    /// APatch is the active root solution.
    APatch,
    /// KernelSU is the active root solution.
    KernelSU,
    /// Magisk is the active root solution.
    Magisk,
}

/// A thread-safe, lazily initialized static variable holding the detected `RootImpl`.
static ROOT_IMPL: OnceLock<RootImpl> = OnceLock::new();

/// Probes the system to detect which root solution is active.
///
/// This function should only be called once. `get()` handles this logic automatically.
fn detect_root() -> RootImpl {
    let apatch_version = apatch::detect_version();
    let ksu_version = kernelsu::detect_version();
    let magisk_version = magisk::detect_version();

    let detections = [
        apatch_version.is_some(),
        ksu_version.is_some(),
        magisk_version.is_some(),
    ];
    let detection_count = detections.iter().filter(|&&x| x).count();

    if detection_count > 1 {
        return RootImpl::Multiple;
    }

    if let Some(version) = apatch_version {
        return match version {
            apatch::Version::Supported => RootImpl::APatch,
            apatch::Version::TooOld => RootImpl::TooOld,
        };
    }
    if let Some(version) = ksu_version {
        return match version {
            kernelsu::Version::Supported => RootImpl::KernelSU,
            kernelsu::Version::TooOld => RootImpl::TooOld,
        };
    }
    if let Some(version) = magisk_version {
        return match version {
            magisk::Version::Supported => RootImpl::Magisk,
            magisk::Version::TooOld => RootImpl::TooOld,
        };
    }

    RootImpl::None
}

/// Performs the root detection and caches the result.
/// This must be called once near startup before any other functions in this module are used.
pub fn setup() {
    ROOT_IMPL
        .set(detect_root())
        .expect("setup() should only be called once");

    // Per-app hiding is the root manager's decision, and every manager keeps it
    // somewhere different. Say once, at startup, which list is being read, and
    // say it just as clearly when there is none: a device whose root manager is
    // unknown keeps working, it simply has no per-app hiding, and that must
    // never be mistaken for a failure to boot or for a reason to stand down.
    match get() {
        RootImpl::Magisk => log::info!(
            "per-app hiding list: Magisk denylist (magisk --sqlite, denylist table)"
        ),
        RootImpl::KernelSU => log::info!(
            "per-app hiding list: KernelSU per-app umount-modules (kernel driver query)"
        ),
        RootImpl::APatch => log::info!(
            "per-app hiding list: APatch package_config exclude column ({})",
            apatch::CONFIG_FILE
        ),
        RootImpl::None => log::warn!(
            "no supported root manager detected: running with no per-app hiding list"
        ),
        RootImpl::TooOld => log::warn!(
            "the root manager is older than this module supports: running with no per-app hiding list"
        ),
        RootImpl::Multiple => log::warn!(
            "more than one root manager answered: running with no per-app hiding list"
        ),
    }

    // Resolve the manager identity once, at startup: it decides whether the
    // root manager itself is exempt from mount hiding, so it must be settled
    // before the first app launch and its failure must be visible in the log.
    match get() {
        RootImpl::Magisk => magisk::init_manager_uids(),
        RootImpl::APatch => apatch::init_manager_uids(),
        _ => (),
    }
}

/// Returns a reference to the detected root implementation.
/// Panics if `setup()` has not been called first.
pub fn get() -> &'static RootImpl {
    ROOT_IMPL
        .get()
        .expect("root_impl::setup() must be called before get()")
}

/// Checks if a given UID has been granted root privileges by the active root manager.
pub fn uid_granted_root(uid: i32) -> bool {
    match get() {
        RootImpl::APatch => apatch::uid_granted_root(uid),
        RootImpl::KernelSU => kernelsu::uid_granted_root(uid),
        RootImpl::Magisk => magisk::uid_granted_root(uid),
        _ => false,
    }
}

/// Checks if mounts should be hidden (unmounted) for a given UID.
pub fn uid_should_umount(uid: i32) -> bool {
    match get() {
        RootImpl::APatch => apatch::uid_should_umount(uid),
        RootImpl::KernelSU => kernelsu::uid_should_umount(uid),
        RootImpl::Magisk => magisk::uid_should_umount(uid),
        _ => false,
    }
}

/// Checks if a given UID belongs to the active root manager application.
pub fn uid_is_manager(uid: i32) -> bool {
    match get() {
        RootImpl::APatch => apatch::uid_is_manager(uid),
        RootImpl::KernelSU => kernelsu::uid_is_manager(uid),
        RootImpl::Magisk => magisk::uid_is_manager(uid),
        _ => false,
    }
}

// --- WebUI-facing pass-throughs (APatch) ---
// These used to back the loopback HTTP API and are kept (with their tests) as
// the canonical programmatic interface for APatch policy management; a future
// management surface (e.g. a shell frontend) can drive them directly.

/// The parsed APatch package configuration (used by the WebUI denylist page).
#[allow(dead_code)]
pub fn apatch_config() -> Vec<apatch::PackageConfig> {
    apatch::read_package_config()
}

/// Updates the allow/exclude flags of one APatch package entry.
#[allow(dead_code)]
pub fn apatch_set(
    pkg: &str,
    uid: i32,
    allow: Option<bool>,
    exclude: Option<bool>,
) -> anyhow::Result<()> {
    apatch::set_package_flags(pkg, uid, allow, exclude)
}

/// Removes an APatch package entry.
#[allow(dead_code)]
pub fn apatch_remove(pkg: &str, uid: Option<i32>) -> anyhow::Result<()> {
    apatch::remove_package(pkg, uid)
}

/// The APatch daemon version code, if apd is installed.
#[allow(dead_code)]
pub fn apd_version() -> Option<i32> {
    apatch::apd_version()
}
