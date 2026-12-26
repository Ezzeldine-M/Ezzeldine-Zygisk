// src/root_impl/magisk.rs

//! Detection and interaction logic for the Magisk root solution.

use crate::constants::MIN_MAGISK_VERSION;
use log::{debug, error, info};
use std::os::unix::fs::MetadataExt;
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::{fs, str};

const MAGISK_OFFICIAL_PKG: &str = "com.topjohnwu.magisk";
const MAGISK_THIRD_PARTIES: &[(&str, &str)] = &[
    ("alpha", "io.github.vvb2060.magisk"),
    ("kitsune", "io.github.huskydg.magisk"),
];

/// Represents the detected version status of Magisk.
pub enum Version {
    Supported,
    TooOld,
}

/// Lazily detected package name of the installed Magisk variant.
static MAGISK_VARIANT_PKG: OnceLock<&'static str> = OnceLock::new();

/// Helper to execute a command and capture its stdout.
fn run_command(program: &str, args: &[&str]) -> Option<String> {
    Command::new(program)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?
        .wait_with_output()
        .ok()
        .and_then(|output| String::from_utf8(output.stdout).ok())
}

/// Detects the installed Magisk variant (Official, Alpha, Kitsune, etc.).
fn detect_variant() -> &'static str {
    if let Some(version_str) = run_command("magisk", &["-v"]) {
        for (keyword, pkg_name) in MAGISK_THIRD_PARTIES {
            if version_str.contains(keyword) {
                info!("Detected Magisk variant: {}", keyword);
                return pkg_name;
            }
        }
    }
    info!("Detected official Magisk variant.");
    MAGISK_OFFICIAL_PKG
}

/// Detects if Magisk is installed and if its version is supported.
pub fn detect_version() -> Option<Version> {
    let version_str = run_command("magisk", &["-V"])?;
    let version = version_str.trim().parse::<i32>().ok()?;

    // As a side effect of successful version detection, cache the variant.
    MAGISK_VARIANT_PKG.get_or_init(detect_variant);

    if version >= MIN_MAGISK_VERSION {
        Some(Version::Supported)
    } else {
        Some(Version::TooOld)
    }
}

/// Checks if a UID has been granted root by querying the Magisk database.
pub fn uid_granted_root(uid: i32) -> bool {
    let query = format!("SELECT 1 FROM policies WHERE uid={uid} AND policy=2 LIMIT 1");
    if let Some(output) = run_command("magisk", &["--sqlite", &query]) {
        return !output.trim().is_empty();
    }
    false
}

/// Checks if a UID is on the denylist by querying the Magisk database.
pub fn uid_should_umount(uid: i32) -> bool {
    // 1. Find the primary package name for the given UID.
    let packages_list = match run_command("pm", &["list", "packages", "--uid", &uid.to_string()]) {
        Some(list) => list,
        None => return false,
    };

    let pkg_name = packages_list
        .lines()
        .find_map(|line| line.trim().strip_prefix("package:"))
        .and_then(|pkg| pkg.split(' ').next());

    let pkg_name = match pkg_name {
        Some(name) => name,
        None => return false,
    };

    // 2. Check if that package name is in the denylist table.
    let query = format!("SELECT 1 FROM denylist WHERE package_name=\"{pkg_name}\" LIMIT 1");
    if let Some(output) = run_command("magisk", &["--sqlite", &query]) {
        return !output.trim().is_empty();
    }
    false
}

/// The package name Magisk records for its own manager app.
///
/// `strings.requester` is what a hidden ("repackaged") Magisk app writes, so it
/// is the only name that survives hiding. Read through `magisk --sqlite`; a
/// failure here is logged, never silently ignored.
fn requester_package() -> Option<String> {
    let query = "SELECT value FROM strings WHERE key=\"requester\" LIMIT 1";
    let output = run_command("magisk", &["--sqlite", query])?;
    output
        .trim()
        .strip_prefix("value=")
        .map(str::trim)
        .filter(|pkg| !pkg.is_empty())
        .map(str::to_string)
}

/// UIDs of every package that can be the Magisk manager, resolved once.
///
/// Three sources are unioned so that a single failure cannot make the manager
/// invisible: the `requester` name from Magisk's database, the official package
/// and the known third-party variants, each looked up for every user profile.
/// An empty result is logged as an error, because it means the manager would be
/// treated as an ordinary app.
fn manager_uids() -> &'static [u32] {
    static MANAGER_UIDS: OnceLock<Vec<u32>> = OnceLock::new();
    MANAGER_UIDS.get_or_init(|| {
        let mut packages: Vec<String> = Vec::new();
        if let Some(pkg) = requester_package() {
            packages.push(pkg);
        } else {
            debug!("Magisk did not report a requester package; scanning the known names");
        }
        packages.push(MAGISK_OFFICIAL_PKG.to_string());
        for (_, pkg) in MAGISK_THIRD_PARTIES {
            packages.push((*pkg).to_string());
        }
        if let Some(cached) = MAGISK_VARIANT_PKG.get() {
            packages.push((*cached).to_string());
        }
        packages.dedup();

        let mut uids: Vec<u32> = Vec::new();
        for base in ["/data/user_de", "/data/user"] {
            let Ok(users) = fs::read_dir(base) else {
                continue;
            };
            for user in users.flatten() {
                for pkg in &packages {
                    if let Ok(metadata) = fs::metadata(user.path().join(pkg)) {
                        let uid = metadata.uid();
                        if !uids.contains(&uid) {
                            uids.push(uid);
                        }
                    }
                }
            }
        }

        if uids.is_empty() {
            error!(
                "Magisk manager UID could not be resolved from any source; the manager will be \
                 treated as an ordinary app and may lose its own mounts"
            );
        } else {
            info!("Magisk manager UIDs: {:?}", uids);
        }
        uids
    })
}

/// Resolves the manager UIDs now, so the first app launch after boot does not
/// pay for the shell-outs and so a failure is logged at startup.
pub fn init_manager_uids() {
    let _ = manager_uids();
}

/// Checks if a UID belongs to the Magisk manager app.
pub fn uid_is_manager(uid: i32) -> bool {
    manager_uids().contains(&(uid as u32))
}
