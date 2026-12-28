<div align="center">

<img src="assets/tux.png" alt="Ezzeldine Zygisk" width="128">

# Ezzeldine Zygisk

**The Zygisk runtime that just works — on every root.**

A ptrace-powered Zygisk implementation with a built-in WebUI, hot-swappable FN modules, and an advanced DenyList. No kernel module required.

[![Release](https://img.shields.io/github/v/release/Ezzeldine-M/Ezzeldine-Zygisk?label=Latest&color=brightgreen)](https://github.com/Ezzeldine-M/Ezzeldine-Zygisk/releases/latest)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md)

</div>

---

## Why Ezzeldine Zygisk?

### Root-agnostic

Works out of the box on **APatch**, **KernelSU** (including LKM late-load), and **Magisk**. Switch root solutions without switching your Zygisk — one module covers them all.

### Zero-reboot workflow

- **Zygisk host** — enable or disable Zygisk modules without rebooting.
- **FN modules** — declarative, scoped, hot-swappable extension nodes that take effect on the next app launch. [Learn more →](docs/FN.md)

### Built-in WebUI

A full control panel built with React + Vite + Tailwind CSS, served locally by KernelSU / APatch Manager / MMRL — no network port, no server process. Status, module list, FN management, logcat viewer and settings. A strictly monochrome design in light, dark and pure-black themes. [Learn more →](docs/WEBUI.md)

### Advanced stealth

One list: the one your root manager already has. Put an app on Magisk's DenyList,
KernelSU's per-app "unmount modules", or APatch's exclude column, and it gets both
halves of the hiding at once:

- the module mounts and the root solution's own mounts are stripped from that
  app's mount namespace, so its mount table reads like a phone without root;
- the modules are still injected into it, so LSPosed and every other enabled
  module keep working in that process. A payment app can be hidden from root and
  still be hooked for screenshots.

There is no second per-app list to keep in sync. The module reads the root
manager's own configuration: the Magisk denylist table, KernelSU's per-app
umount-modules setting from its driver, APatch's `package_config` exclude column.
A root manager it does not recognise simply means no per-app hiding; the module
logs it and carries on.

The strict clean namespace is a whitelist: a mount stays only if a stock device
has one at that point (a stock mount point, a real partition device, or a bind
mount from inside a stock partition) and everything else is unmounted, whatever
created it. That is what makes it work against a root nobody has written a rule
for. On top of the mounts, the file-based leftovers are over-mounted inside the
private namespace only (an empty tmpfs over `/sbin`, `/debug_ramdisk`,
`/data/adb`, `/.magisk`; `/dev/null` over a `su` binary), and the read hook blanks
the socket path in `/proc/net/unix` and the root markers in the kernel version
and command line. The root manager and any app you granted root are never
switched or stripped, so root keeps working where it has to.

No traces in `/proc/self/maps`, no leaked mount points, no socket paths that name
the module, no stale file descriptors.

### Userspace-only, no kernel module

Pure ptrace injection — no custom kernel module to build, maintain, or break on kernel updates. Works on any kernel that supports `PTRACE_SEIZE`.

---

## Quick start

### Install

Flash the zip from the [latest release](https://github.com/Ezzeldine-M/Ezzeldine-Zygisk/releases/latest) in your root manager (APatch / KernelSU / Magisk) and reboot.

### Configure the DenyList

| Root solution | Where to enable |
| :--- | :--- |
| **APatch / KernelSU** | Enable **Umount modules** for the target app |
| **Magisk** | **Configure DenyList** (keep Magisk's own *Enforce DenyList* **off**) |

An app that must not see the framework at all, such as a bank or a game that
crashes, goes on the WebUI's own list instead: open the **Apps** tab and switch
that app on. It is a separate list on purpose, and it applies to the app's next
start.

### Open the WebUI

Open the module page in KernelSU Manager, APatch Manager, or MMRL and tap **WebUI**.

---

## Build from source

```sh
git clone https://github.com/Ezzeldine-M/Ezzeldine-Zygisk.git
cd Ezzeldine-Zygisk
./gradlew :module:zipRelease
```

The flashable zip is written to `module/build/outputs/release/`.

---

---

## Credits

Ezzeldine Zygisk is built on and inspired by:

- **Zygisk API** — [topjohnwu](https://github.com/topjohnwu) / [Magisk](https://github.com/topjohnwu/Magisk)
- **Zygisk Next** — [Dr-TSNG](https://github.com/Dr-TSNG/ZygiskNext)
- **NeoZygisk** — [JingMatrix](https://github.com/JingMatrix/NeoZygisk)
- **Ezzeldine Zygisk** — Ezzeldine

## License

[AGPL-3.0](LICENSE). Ezzeldine Zygisk is a fork of OnyxZygisk, which is a downstream of NeoZygisk (GPL-3.0) and integrates CSOLoader (AGPL-3.0) as its in-process custom module loader; per GPL-3.0 §13 the combined work is conveyed under AGPL-3.0. Upstream GPL-3.0 notices are retained — see [NOTICE.md](NOTICE.md).
