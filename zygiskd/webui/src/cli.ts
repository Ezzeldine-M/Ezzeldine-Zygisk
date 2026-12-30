import { type ExecResult, getBridge } from "./bridge";
import {
	type AuditReport,
	decodeBase64Utf8,
	isValidModuleId,
	isValidPackageName,
	parseAudit,
	parseLogLineCount,
	parseStatus,
	type SystemState,
	shellQuote,
} from "./cli_parse";
import { WORKDIR } from "./module_info";

const MODULES_DIR = "/data/adb/modules";
const STAGED_MODULES_DIR = "/data/adb/modules_update";
const MODDIR = `${MODULES_DIR}/ezzzygisk`;
const STAGED_MODDIR = `${STAGED_MODULES_DIR}/ezzzygisk`;

/**
 * The module's own log file. post-fs-data.sh, service.sh and zygisk-init.sh
 * append every startup decision here and the monitor's stdout/stderr land in it
 * too, so this is the one record that exists on every root manager.
 */
const LOG_FILE = `${WORKDIR}/ezzzygisk.log`;

/**
 * Tags the runtime actually logs under. The monitor uses zygisk-core64/32
 * (loader/src/include/logging.hpp), the daemon takes its tag from argv[0] and
 * therefore logs as zygiskd64 or zygisk-ptrace64, and the module
 * scripts log as zygisk-sh. The old filter asked for "zygiskd:* zygisk-sh:*",
 * which never matched the daemon or the monitor at all.
 */
const LOG_TAGS = [
	"zygisk-core64",
	"zygiskd64",
	"zygisk-ptrace64",
	"EzzZygisk",
	"zygisk-sh",
];

/**
 * One round trip fetches the whole system state, so every tab renders from a
 * single shell invocation.
 *
 * Lines are joined with newlines, NOT "; ": a `; ` separator turns the
 * multi-line `for ...; do` loops into `do;` which is a shell syntax error.
 */
export const STATUS_SCRIPT = [
	'ACTIVE="' +
		MODDIR +
		'"; STAGED="' +
		STAGED_MODDIR +
		'"; W="' +
		WORKDIR +
		'"',
	'MOD="$ACTIVE"; [ -f "$MOD/module.prop" ] || MOD="$STAGED"',
	'v=$(sed -n "s/^version=//p" "$MOD/module.prop" 2>/dev/null | head -n1)',
	"r=none",
	// Root provider detection: only a RUNNING daemon counts. Stale files from a
	// previous setup (leftover `apd` on a KernelSU device) or a magisk-compatible
	// binary in PATH on APatch/KernelSU devices must not win, so there are no
	// file/PATH fallbacks. FolkPatch keeps APatch's `apd` next to its own `fpd`,
	// so fpd wins when both daemons run.
	"pidof apd >/dev/null 2>&1 && r=APatch",
	"pidof fpd >/dev/null 2>&1 && r=FolkPatch",
	"[ -d /data/adb/ksu ] && r=KernelSU",
	"pidof magiskd >/dev/null 2>&1 && r=Magisk",
	// Print an empty label instead of "none" when nothing was detected.
	'[ "$r" = none ] && r=',
	'echo "status_protocol=1"',
	'echo "installed=$([ -f "$MOD/module.prop" ] && echo 1 || echo 0)"',
	'echo "runtime=$([ -s "$W/module.prop" ] && echo 1 || echo 0)"',
	'echo "version=$v"; echo "root=$r"',
	'pidof zygote64 >/dev/null 2>&1 && echo "z64=1" || echo "z64=0"',
	// The daemon is exec'd as `zygiskd64` (the ABI is part of the name), so a
	// plain `pidof zygiskd` never matches and the dashboard would always show it
	// as stopped. Match both names.
	'echo "daemon=$(pidof zygiskd zygiskd64 >/dev/null 2>&1 && echo 1 || echo 0)"',
	'echo "workdir=$W"',
	// Zygisk host switch: on (the default) means a module is loaded only when
	// the root manager has it enabled; off means every module is loaded whether
	// or not the root manager has it enabled. Flag file: WORKDIR/hotplug_off.
	'host=0; [ -f "$W/hotplug_off" ] || host=1',
	'echo "hotplug=$host"',
	// Which daemons this install carries. A module can only be served by a
	// daemon whose ABI it ships a library for, and the rows below say so
	// instead of offering a switch that cannot work.
	'd64=0; [ -x "$MOD/bin/zygiskd64" ] && d64=1',
	'echo "d64=$d64"',
	// Built-in Zygisk state, read from the root manager's own settings, the same
	// thing the manager app reads. The module stands down when it is on, and the
	// banner explains why nothing of it is running. KernelSU and APatch have no
	// built-in Zygisk, so this stays 0 there.
	'bi=0',
	'if [ "$r" = Magisk ]; then',
	'  mbin=$(command -v magisk 2>/dev/null); [ -n "$mbin" ] || mbin=/data/adb/magisk/magisk',
	'  if [ -x "$mbin" ]; then',
	"    bv=$(\"$mbin\" --sqlite \"SELECT value FROM settings WHERE key='zygisk'\" 2>/dev/null | sed -n 's/^value=//p' | head -n1)",
	'    [ "$bv" = "1" ] && bi=1',
	'  fi',
	'fi',
	'echo "builtin_zygisk=$bi"',
	'echo "@@monitor"',
	'cat "$W/module.prop" 2>/dev/null | head -c 600; echo',
	'echo "@@modules"',
	// Collect module ids from BOTH the active directory and the staging
	// directory, deduplicated. A genuinely new install lives only in
	// modules_update/ until the next reboot: KernelSU leaves a metadata-only
	// stub in modules/<id>/ with no .so, APatch leaves modules/<id>/ empty — so
	// iterating the active directory alone hides new installs entirely, and
	// then their hotplug switch can never appear. `id` is the directory
	// basename, matching how the daemon keys modules.
	// A row is pipe-delimited, so any field that carries the separator shifts
	// every field after it: Integrity Box writes "•• Pixel 11 | v54" into its own
	// description, which put the `served` flag in the `removing` slot and drew a
	// working module with a "pending removal" badge and no switch.
	//
	// Every field is escaped rather than rewritten, so the module's own text is
	// shown byte for byte. The escape character is "%", so it is encoded first:
	//   %       -> %25     the escape character itself
	//   |       -> %7C     the field separator
	//   CR      -> %0D     a control character that ends lines for some readers
	//   U+2028  -> %2028   Unicode line separator
	//   U+2029  -> %2029   Unicode paragraph separator
	// A LF cannot reach a field: the value is taken from one line of module.prop.
	// A NUL cannot survive a shell variable, so NULs are dropped instead of
	// encoded. The parser undoes all of it in unescapeField().
	'  esc() {',
	'    cr=$(printf "\\015"); s28=$(printf "\\342\\200\\250"); s29=$(printf "\\342\\200\\251")',
	'    tr -d "\\000" | sed -e "s/%/%25/g" -e "s/|/%7C/g" -e "s/$cr/%0D/g" -e "s/$s28/%2028/g" -e "s/$s29/%2029/g"',
	'  }',
	'  mids=""',
	"  for d in /data/adb/modules/*/ /data/adb/modules_update/*/; do",
	'    [ -d "$d" ] || continue',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX expansion in shell code.
	"    bn=${d%/}; bn=${bn##*/}",
	'    case " $mids " in *" $bn "*) ;; *) mids="$mids $bn" ;; esac',
	"  done",
	"  for id in $mids; do",
	'    ad="/data/adb/modules/$id"; ud="/data/adb/modules_update/$id"',
	// Is a *complete* staged update present for this id? Same signal the daemon
	// uses: module.prop plus at least one ABI's Zygisk .so. The root solutions'
	// own "update" flags are not reliable in practice, so file completeness is
	// the signal.
	"    pend=0",
	'    [ -f "$ud/module.prop" ] && { [ -f "$ud/zygisk/arm64-v8a.so" ] || [ -f "$ud/zygisk/armeabi-v7a.so" ] || [ -f "$ud/zygisk/x86_64.so" ] || [ -f "$ud/zygisk/x86.so" ]; } && pend=1',
	// Read metadata + the .so from the staged copy when a staged update is
	// present (it is the version that will run once applied), else the active
	// copy. `dis` always comes from the active dir — the disable flag lives
	// there and the daemon inherits it across the swap.
	'    msrc="$ad"; [ "$pend" = 1 ] && [ -f "$ud/module.prop" ] && msrc="$ud"',
	'    zsrc="$ad"; [ "$pend" = 1 ] && zsrc="$ud"',
	'    p="$msrc/module.prop"; [ -f "$p" ] || continue',
	'    zy=0; { [ -f "$zsrc/zygisk/arm64-v8a.so" ] || [ -f "$zsrc/zygisk/armeabi-v7a.so" ]; } && zy=1',
	// Only Zygisk-capable modules are shown in the WebUI.
	'    [ "$zy" = 0 ] && continue',
	'    nm=$(sed -n "s/^name=//p" "$p" | head -n1 | esc)',
	'    ver=$(sed -n "s/^version=//p" "$p" | head -n1 | esc)',
	'    au=$(sed -n "s/^author=//p" "$p" | head -n1 | esc)',
	'    ds=$(sed -n "s/^description=//p" "$p" | head -n1 | esc)',
	// The root manager's own on/off flag, in either directory. This is the same
	// file the Magisk app flips and the same one the row's switch writes.
	'    dis=0; { [ -f "$ad/disable" ] || [ -f "$ud/disable" ]; } && dis=1',
	// Only the active copy's flag counts: a leftover marker in modules_update
	// belongs to a staged payload, not to the module that is installed.
	'    rem=0; [ -f "$ad/remove" ] && rem=1',
	// Retired: the per-module switch used to keep its own flag here. It is now
	// the root manager's flag above, so this field is always 0 and only stays
	// in the protocol so an older WebUI can still parse the row.
	'    off=0',
	// Which ABIs the module actually ships in the directory the daemon scans,
	// and whether this install can serve it at all: the host must be on, the
	// module must not be disabled by the root manager, no staged update may be
	// waiting for the swap, and a daemon for one of its ABIs must exist. A row
	// that cannot be served is marked, not given a switch that does nothing.
	// A library in either directory counts: the daemon prefers the active one
	// and falls back to modules_update, which is where a fresh install waits for
	// the root manager's swap.
	'    s64=0; { [ -f "$ad/zygisk/arm64-v8a.so" ] || [ -f "$ud/zygisk/arm64-v8a.so" ]; } && s64=1',
	// Served means the daemon will hand this library to a new process: the
	// module is not being removed, a daemon exists for one of its ABIs, and
	// either the host is off (everything is served) or the root manager has the
	// module enabled.
	'    served=0',
	'    if [ "$rem" = 0 ]; then',
	'      if [ "$host" = 0 ] || [ "$dis" = 0 ]; then',
	'        { [ "$s64" = 1 ] && [ "$d64" = 1 ]; } && served=1',
	'      fi',
	'    fi',
	'    echo "M|$(printf %s "$id" | esc)|$nm|$ver|$au|$zy|$dis|$ds|$pend|$off|$s64|$served|$rem"',
	"  done",
	'echo "@@fn"',
	'  fids=""',
	'for d in "$W"/fn/*/ /data/adb/modules/*/; do',
	'  [ -d "$d" ] || continue; p="$d/fn.prop"; [ -f "$p" ] || continue',
	'  id=$(sed -n "s/^id=//p" "$p" | head -n1)',
	'  case " $fids " in *" $id "*) continue ;; esac',
	'  fids="$fids $id"',
	'  nm=$(sed -n "s/^name=//p" "$p" | head -n1 | esc)',
	'  ver=$(sed -n "s/^version=//p" "$p" | head -n1 | esc)',
	'  trg=$(sed -n "s/^trigger=//p" "$p" | head -n1 | esc)',
	'  sc=$(sed -n "s/^scope=//p" "$p" | head -n1 | esc)',
	'  st=enabled; [ -f "$d/disable" ] && st=disabled; [ -f "$d/remove" ] && st=pending_remove',
	'  echo "F|$(printf %s "$id" | esc)|$nm|$ver|$trg|$sc|$st"',
	"done",
	// A glob with no FN directory can leave some Android shells with the test
	// command's non-zero status even though the full protocol was emitted.
	// Make the read-only status script explicitly successful.
	":",
].join("\n");

/**
 * The self-audit: one shell round trip that measures what a denylisted app's own
 * uid can see, from the outside.
 *
 * Nothing is injected and no code of ours runs in the measured process. It reads
 * that process's mount table, descriptors, groups and the properties the whole
 * device shares, and it reports what our own runtime decided for it. That is the
 * point: the two hiding mechanisms shipped before this one could not be told
 * apart from a detection that simply did not look at them.
 */
export function auditScript(target: string): string {
	return [
		`P=${shellQuote(target)}`,
		`W=${shellQuote(WORKDIR)}`,
		"esc() {",
		'  cr=$(printf "\\015"); s28=$(printf "\\342\\200\\250"); s29=$(printf "\\342\\200\\251")',
		'  tr -d "\\000" | sed -e "s/%/%25/g" -e "s/|/%7C/g" -e "s/$cr/%0D/g" -e "s/$s28/%2028/g" -e "s/$s29/%2029/g"',
		"}",
		'echo "audit_protocol=1"',
		'echo "audit_package=$P"',
		// The uid, from the system's own package list.
		"uid=$(awk -v p=\"$P\" '$1==p{print $2; exit}' /data/system/packages.list 2>/dev/null)",
		'echo "audit_uid=$uid"',
		// The root manager's own per-app hiding list, which is what decides whether
		// this process gets the strict table or the module-tree one.
		"dl=unknown",
		'mb=$(command -v magisk 2>/dev/null); [ -n "$mb" ] || mb=/data/adb/magisk/magisk',
		'if [ -x "$mb" ]; then',
		"  v=$(\"$mb\" --sqlite \"SELECT count(*) FROM denylist WHERE package_name='$P'\" 2>/dev/null | sed -n 's/.*=//p' | head -n1)",
		'  if [ -n "$v" ]; then',
		'    if [ "$v" = 0 ]; then dl=0; else dl=1; fi',
		"  fi",
		"fi",
		'echo "audit_denylist=$dl"',
		// Every process of the package, and the main one specifically.
		'pids=""; primary=""',
		"for d in /proc/[0-9]*; do",
		'  [ -r "$d/cmdline" ] || continue',
		"  c=$(tr '\\000' '\\n' < \"$d/cmdline\" 2>/dev/null | head -n1)",
		'  case "$c" in',
		'    "$P") pids="$pids ${d#/proc/}"; [ -z "$primary" ] && primary=${d#/proc/} ;;',
		'    "$P":*) pids="$pids ${d#/proc/}" ;;',
		"  esac",
		"done",
		'echo "audit_pids=$(printf %s "$pids" | sed "s/^ //")"',
		'echo "audit_pid=$primary"',
		'if [ -n "$primary" ]; then echo "audit_running=1"; else echo "audit_running=0"; fi',
		// What our own runtime did for this package. The loader logs one line per
		// process at the moment it makes the decision, and that line is the only
		// evidence that the switch ran rather than being assumed.
		"st=unknown",
		'if [ -r "$W/ezzzygisk.log" ] && grep -Fq "$P]" "$W/ezzzygisk.log" 2>/dev/null; then',
		"  st=$(grep -F \"$P]\" \"$W/ezzzygisk.log\" | sed -n 's/.*strict clean namespace applied.*/strict/p; s/.*module mounts hidden.*/clean/p; s/.*no clean namespace available.*/failed/p' | tail -n1)",
		"fi",
		'if [ "$st" = unknown ]; then',
		'  lc=$(logcat -d -t 4000 2>/dev/null | grep -F "$P]" | tail -n 5)',
		'  case "$lc" in',
		'    *"strict clean namespace applied"*) st=strict ;;',
		'    *"module mounts hidden"*) st=clean ;;',
		'    *"no clean namespace available"*) st=failed ;;',
		"  esac",
		"fi",
		'[ -z "$st" ] && st=unknown',
		'echo "audit_setns=$st"',
		// The mount table of the app's namespace, diffed against init's: on a stock
		// device the app's table is init's plus its own data and storage mounts, so
		// anything else in it is something a root solution or a module put there.
		'if [ -n "$primary" ] && [ -r "/proc/$primary/mountinfo" ]; then',
		'  awk \'{ for (i = 1; i <= NF; i++) if ($i == "-") { fs = $(i + 1); src = $(i + 2) } print $5 "\t" fs "\t" src }\' "/proc/$primary/mountinfo" > "$W/audit.app" 2>/dev/null',
		'  awk \'{ print $5 }\' /proc/1/mountinfo > "$W/audit.init" 2>/dev/null',
		"  extra=0; rootn=0",
		'  while IFS="	" read -r pt fs src; do',
		'    [ -n "$pt" ] || continue',
		'    grep -Fxq "$pt" "$W/audit.init" 2>/dev/null && continue',
		"    extra=$((extra + 1))",
		"    kind=app",
		'    case "$pt$src" in',
		"      *magisk*|*Magisk*|*ksu*|*KSU*|*kernelsu*|*apatch*|*APatch*|*adb*|*debug_ramdisk*|*sbin*|*zygisk*|*module*) kind=root; rootn=$((rootn + 1)) ;;",
		"    esac",
		'    echo "A|$(printf %s "$pt" | esc)|$(printf %s "$src" | esc)|$(printf %s "$fs" | esc)|$kind"',
		'  done < "$W/audit.app"',
		'  echo "audit_mount_extra=$extra"',
		'  echo "audit_mount_root=$rootn"',
		"fi",
		// The descriptor graph: what a detection engine reads to find a runtime
		// sitting inside its own process.
		'if [ -n "$primary" ]; then',
		"  n=0; ours=0",
		'  for f in /proc/$primary/fd/*; do',
		'    [ -L "$f" ] || continue',
		'    t=$(readlink "$f" 2>/dev/null)',
		"    n=$((n + 1))",
		'    case "$t" in',
		"      /data/adb/*|*ezzzygisk*|*memfd:zygisk*) ours=$((ours + 1)) ;;",
		"    esac",
		'    [ "$n" -le 200 ] && echo "D|${f##*/}|$(printf %s "$t" | esc)"',
		"  done",
		'  echo "audit_fd_total=$n"',
		'  echo "audit_fd_ours=$ours"',
		"fi",
		// Supplementary groups: a process that kept a root group after dropping to
		// its app uid is exactly what a root check looks for.
		'if [ -n "$primary" ]; then',
		'  g=$(sed -n "s/^Groups:[[:space:]]*//p" "/proc/$primary/status" 2>/dev/null)',
		'  for x in $g; do echo "G|$x"; done',
		"fi",
		// Boot state and the properties a tamper tool leaves holes in.
		"for k in ro.boot.verifiedbootstate ro.boot.flash.locked ro.boot.vbmeta.device_state ro.secureboot.lockstate ro.debuggable ro.secure ro.build.type ro.build.tags ro.product.model; do",
		'  v=$(getprop "$k" 2>/dev/null)',
		'  echo "P|$k|$(printf %s "$v" | esc)"',
		'  if [ -z "$v" ]; then echo "H|$k"; fi',
		"done",
		'rm -f "$W/audit.app" "$W/audit.init" 2>/dev/null',
		":",
	].join("\n");
}

/** Both streams, in the order a person wants to read them. */
function detailOf(result: ExecResult): string {
	return [result.stdout.trim(), result.stderr.trim()]
		.filter((part) => part !== "")
		.join("\n");
}

export class Cli {
	async readState(): Promise<SystemState> {
		const result = await this.#exec(STATUS_SCRIPT);
		const state = parseStatus(result.stdout);
		// The protocol marker is authoritative. A few root-manager shells report
		// a non-zero callback errno after an otherwise complete multi-line script
		// (notably when its final glob is empty), so rejecting solely on errno
		// turns valid state into an error containing the entire status payload.
		if (state.keys.status_protocol !== "1") {
			const detail = (result.stdout || result.stderr).trim();
			throw new Error(
				detail ||
					`status command returned incomplete data (exit ${result.errno})`,
			);
		}
		return state;
	}

	async fetchLogs(lines: number | string): Promise<string> {
		const count = parseLogLineCount(lines);

		// 1. The module's own log file: present on Magisk, KernelSU and APatch
		// alike, and the only place a failed start actually says why.
		const file = await this.#exec(
			`[ -r ${shellQuote(LOG_FILE)} ] && tail -n ${count} ${shellQuote(LOG_FILE)}`,
		);
		const fileOutput = file.stdout.trim();
		if (fileOutput !== "") return fileOutput;

		// 2. logcat, restricted to the tags the runtime really uses.
		const readLimit = Math.min(2000, Math.max(count * 4, 200));
		const probe = await this.#exec(
			`logcat -d -v brief -t ${readLimit} ` +
				LOG_TAGS.map((tag) => `${tag}:*`).join(" ") +
				` 2>/dev/null | tail -n ${count}`,
		);
		const logcatOutput = probe.stdout.trim();
		if (logcatOutput !== "" || probe.errno === 0) return logcatOutput;

		// 3. KernelSU keeps its own logcat snapshot; some WebUI bridges report
		// a non-zero errno for `logcat` itself, so use it when it is there.
		const fallback = [
			`n=${count}`,
			`read=${readLimit}`,
			"for f in /data/adb/ksu/log/logcat.log /data/adb/ksu/log/logcat.old.log; do",
			'  [ -r "$f" ] || continue',
			'  tail -n "$read" "$f" 2>/dev/null | grep -E "zygisk-core64|zygiskd64|zygisk-ptrace|EzzZygisk|zygisk-sh" | tail -n "$n"',
			"  exit 0",
			"done",
			":",
		].join("\n");
		const fb = await this.#exec(fallback);
		const fallbackOutput = fb.stdout.trim();
		if (fallbackOutput !== "" || fb.errno === 0) return fallbackOutput;

		const detail = (
			probe.stderr ||
			fb.stderr ||
			file.stderr ||
			probe.stdout ||
			fb.stdout
		).trim();
		throw new Error(detail || `read logs failed (exit ${probe.errno})`);
	}

	/** Enable/disable an FN node through its `disable` flag file. */
	async setFnEnabled(id: string, enabled: boolean): Promise<void> {
		if (!isValidModuleId(id)) throw new Error("invalid FN node id");
		await this.#setFlag(`${WORKDIR}/fn/${id}`, "disable", !enabled, "update FN node");
	}

	/**
	 * Enables or disables a module, in the root manager and here at once.
	 *
	 * The switch is not a second opinion: it writes (or removes)
	 * `/data/adb/modules/<id>/disable`, the same file the Magisk app flips, so
	 * the WebUI and the manager always show the same state. The daemon re-scans
	 * the module directory on every fork, so serving follows on the next app
	 * launch with no reboot and no daemon restart.
	 */
	async setModuleEnabled(id: string, enabled: boolean): Promise<void> {
		if (!isValidModuleId(id)) throw new Error("invalid module id");
		const active = `${MODULES_DIR}/${id}`;
		const staged = `${STAGED_MODULES_DIR}/${id}`;
		// Write, then read the file back and judge by that. The host bridge
		// reports a non-zero exit for commands that worked (see `#setFlag`),
		// and this one did: the switch changed the module while the WebUI
		// announced a failure. The file is the truth, so the exit code is
		// ignored here.
		const script = [
			`for d in ${shellQuote(active)} ${shellQuote(staged)}; do`,
			'  [ -d "$d" ] || continue',
			enabled ? '  rm -f "$d/disable"' : '  : > "$d/disable"',
			'done',
			`{ [ -d ${shellQuote(active)} ] && [ -f ${shellQuote(`${active}/disable`)} ] && echo 1; } || echo 0`,
			`{ [ -d ${shellQuote(staged)} ] && [ -f ${shellQuote(`${staged}/disable`)} ] && echo 1; } || echo 0`,
		].join("\n");
		const result = await this.#exec(script);
		const lines = result.stdout.trim().split("\n");
		const activeFlag = (lines[lines.length - 2] ?? "").trim() === "1";
		const stagedFlag = (lines[lines.length - 1] ?? "").trim() === "1";
		const wanted = !enabled;
		const landed =
			lines.length >= 2 &&
			(activeFlag === wanted || stagedFlag === wanted);
		if (!landed) {
			const detail = detailOf(result);
			throw new Error(detail || `update module switch failed (exit ${result.errno})`);
		}
	}

	/**
	 * Applies a module's staged update now: the daemon moves the staged copy
	 * into the active directory, runs its lifecycle scripts and reboots the
	 * device once so the framework loads the new version.
	 *
	 * This is the only action in the WebUI that reboots, which is why it is a
	 * separate, explicitly labelled action rather than part of the switch.
	 */
	async applyStagedUpdate(id: string): Promise<void> {
		if (!isValidModuleId(id)) throw new Error("invalid module id");
		const apply = [
			'bin=""',
			"for b in " +
				[
					`${MODDIR}/bin/zygiskd64`,
					`${STAGED_MODDIR}/bin/zygiskd64`,
				]
					.map(shellQuote)
					.join(" ") +
				"; do",
			'  [ -x "$b" ] && { bin="$b"; break; }',
			"done",
			'[ -n "$bin" ] || { echo "Ezzeldine Zygisk daemon binary not found"; exit 127; }',
			`"$bin" apply-staged-update ${shellQuote(id)} --workdir ${shellQuote(WORKDIR)}`,
		].join("\n");
		await this.#runChecked(apply, "apply staged update");
	}

	/**
	 * The Zygisk host switch. On (the default) means the root manager's
	 * per-module state is honoured; off means every module is served whatever
	 * the root manager says. Flag file: WORKDIR/hotplug_off, absent = on.
	 */
	async setHotplugMaster(enabled: boolean): Promise<void> {
		await this.#setFlag(WORKDIR, "hotplug_off", !enabled, "update host setting");
	}

	/**
	 * Measure what a denylisted app can actually see, and whether the namespace
	 * switch ran for it. Read-only: it changes nothing on the device.
	 */
	async runAudit(target: string): Promise<AuditReport> {
		if (!isValidPackageName(target)) throw new Error("invalid package name");
		const result = await this.#exec(auditScript(target));
		const report = parseAudit(result.stdout);
		if (report === null) {
			const detail = detailOf(result);
			throw new Error(detail || `self-audit failed (exit ${result.errno})`);
		}
		return report;
	}

	async #runChecked(command: string, operation: string): Promise<ExecResult> {
		const result = await this.#exec(command);
		if (result.errno !== 0) {
			const detail = detailOf(result);
			throw new Error(detail || `${operation} failed (exit ${result.errno})`);
		}
		return result;
	}

	/**
	 * Writes or clears a flag file, then proves the change actually landed.
	 *
	 * Some host bridges report a non-zero errno for a command that worked (see
	 * the note on `#exec`), so the bridge's exit code alone must not decide the
	 * outcome of a state change: the file is read back, and only a flag that
	 * did not change is reported as a failure.
	 */
	async #setFlag(
		directory: string,
		name: string,
		present: boolean,
		operation: string,
	): Promise<void> {
		const flag = `${directory}/${name}`;
		const write = present
			? `mkdir -p ${shellQuote(directory)} && : > ${shellQuote(flag)}`
			: `rm -f ${shellQuote(flag)}`;
		const probe = `[ -f ${shellQuote(flag)} ] && echo 1 || echo 0`;
		const result = await this.#exec(`${write}\n${probe}`);
		const lines = result.stdout.trim().split("\n");
		const landed = (lines[lines.length - 1] ?? "").trim() === (present ? "1" : "0");
		if (!landed) {
			const detail = detailOf(result);
			throw new Error(detail || `${operation} failed (exit ${result.errno})`);
		}
	}

	/**
	 * Runs a command through the host bridge with its output base64-wrapped.
	 *
	 * The WebView bridge mangles non-ASCII bytes on the way back from the shell,
	 * and the module names and descriptions this WebUI renders are routinely
	 * Chinese or emoji, so stdout is transported as base64 and decoded as UTF-8
	 * here. Piping straight into `base64` would make the pipeline report
	 * base64's (usually zero) status, which previously turned every failed
	 * write into a fake success — hence the explicit `rc` round trip.
	 */
	async #exec(command: string): Promise<ExecResult> {
		const wrapped = [
			'out="$({',
			command,
			'} 2>&1)"',
			"rc=$?",
			'printf "%s" "$out" | base64',
			'exit "$rc"',
		].join("\n");
		const result = await getBridge().exec(wrapped);
		return {
			errno: result.errno,
			stdout: decodeBase64Utf8(result.stdout),
			stderr: result.stderr,
		};
	}
}
