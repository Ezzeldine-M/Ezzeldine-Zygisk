/** Parsed `key=value` header of the status script output. */
export interface StatusKeys {
	status_protocol?: string;
	installed?: string;
	runtime?: string;
	version?: string;
	root?: string;
	z64?: string;
	daemon?: string;
	hotplug?: string;
	/** "1" when the root manager's built-in Zygisk is on, which stands this module down. */
	builtin_zygisk?: string;
	workdir?: string;
	[key: string]: string | undefined;
}

/**
 * Undo the row escaping. The status script encodes every character that could
 * break a pipe-delimited row, so a module's own text is shown byte for byte:
 * `|` arrives as `%7C`, CR as `%0D`, U+2028 as `%2028`, U+2029 as `%2029`, and
 * the escape character itself as `%25`. Every code is decoded before `%25`,
 * which is what a literal "%" turns into: a module that really contains "%7C"
 * arrives as "%257C" and must come back as "%7C", not as a pipe.
 */
export function unescapeField(value: string): string {
	return value
		.replace(/%7C/g, "|")
		.replace(/%0D/g, "\r")
		.replace(/%2028/g, "\u2028")
		.replace(/%2029/g, "\u2029")
		.replace(/%25/g, "%");
}

/** A Zygisk module row (`M|id|name|version|author|zygisk|disabled|desc|pending|off|so64|served|removing`). */
export interface ModuleInfo {
	id: string;
	name: string;
	version: string;
	author: string;
	zygisk: boolean;
	disabled: boolean;
	desc: string;
	/**
	 * A newer version is staged, confirmed fully written, and waiting for the
	 * next reboot's official swap into the active directory.
	 */
	pendingUpdate: boolean;
	/**
	 * The user switched this module off in the WebUI: it is not served to
	 * processes started from now on. Its files, mounts and own processes are
	 * untouched.
	 */
	userDisabled: boolean;
	/** The module ships a 64-bit Zygisk library. */
	so64: boolean;
	/** The module ships a 32-bit Zygisk library. */
	/**
	 * This install can actually serve the module: the host is on, the root
	 * manager has not disabled it, no staged update is waiting for the swap,
	 * and a daemon for one of its ABIs exists. False means the row is a
	 * report, not a switch.
	 */
	served: boolean;
	/** The module is queued for removal by the root manager. */
	removing: boolean;
}

/** An FN node row (`F|id|name|version|trigger|scope|status`). */
export interface FnNodeInfo {
	id: string;
	name: string;
	version: string;
	trigger: string;
	scope: string;
	status: string;
}

/**
 * One row of the monitor status text. The ptrace monitor writes tab-prefixed
 * lines into the workdir module.prop: module metadata (`key=value`), then live
 * rows (`monitor: tracing`), then deeper detail lines. `label` is null for
 * plain detail lines.
 */
export interface MonitorRow {
	label: string | null;
	value: string;
}

/** Everything one `STATUS_SCRIPT` round trip yields. */
export interface SystemState {
	keys: StatusKeys;
	monitor: MonitorRow[];
	modules: ModuleInfo[];
	fns: FnNodeInfo[];
}

/** Module ids are directory basenames; anything else is a malformed payload. */
const MODULE_ID = /^[A-Za-z0-9._-]+$/;

export function isValidModuleId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value !== "" &&
		value !== "." &&
		value !== ".." &&
		MODULE_ID.test(value)
	);
}

/** Single-quote a value for `/system/bin/sh`. */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** base64 → UTF-8. `atob` gives a binary string; TextDecoder makes it UTF-8. */
export function decodeBase64Utf8(encoded: string): string {
	const clean = String(encoded).replace(/\s+/g, "");
	if (clean === "") return "";
	try {
		const binary = atob(clean);
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index++) {
			bytes[index] = binary.charCodeAt(index);
		}
		return new TextDecoder("utf-8").decode(bytes);
	} catch {
		return String(encoded);
	}
}

/** Clamp a user-supplied log line count onto the supported range. */
export function parseLogLineCount(value: number | string): number {
	const parsed = Number.parseInt(String(value), 10);
	return Math.min(300, Math.max(20, Number.isFinite(parsed) ? parsed : 120));
}

/** Normalise version display: strip a leading v/V then add one. */
export function formatVersion(value: string | undefined): string {
	const stripped = String(value ?? "")
		.trim()
		.replace(/^[vV]/, "");
	return `v${stripped === "" ? "?" : stripped}`;
}

export function parseStatus(output: string): SystemState {
	const data: SystemState = { keys: {}, monitor: [], modules: [], fns: [] };
	let monitorText = "";
	let section: "keys" | "monitor" | "modules" | "fn" = "keys";
	for (const line of output.split("\n")) {
		if (line === "@@monitor") {
			section = "monitor";
			continue;
		}
		if (line === "@@modules") {
			section = "modules";
			continue;
		}
		if (line === "@@fn") {
			section = "fn";
			continue;
		}
		if (section === "keys") {
			const separator = line.indexOf("=");
			if (separator > 0) {
				data.keys[line.slice(0, separator)] = line.slice(separator + 1);
			}
		} else if (section === "monitor") {
			monitorText += `${line}\n`;
		} else if (section === "modules" && line.startsWith("M|")) {
			const parts = line.split("|");
			data.modules.push({
				id: unescapeField(parts[1] ?? ""),
				name: unescapeField(parts[2] ?? ""),
				version: unescapeField(parts[3] ?? ""),
				author: unescapeField(parts[4] ?? ""),
				zygisk: parts[5] === "1",
				disabled: parts[6] === "1",
				desc: unescapeField(parts[7] ?? ""),
				pendingUpdate: parts[8] === "1",
				userDisabled: parts[9] === "1",
				so64: parts[10] === "1",
				// A row is exactly fourteen pipe-delimited parts (thirteen before the
				// `removing` column existed). Anything else means a field carried the
				// separator anyway, so the columns cannot be trusted: keep the switch
				// rather than claim the module is being removed.
				served: parts.length === 13 ? parts[11] === "1" : true,
				removing: parts.length === 13 && parts[12] === "1",
			});
		} else if (section === "fn" && line.startsWith("F|")) {
			const parts = line.split("|");
			data.fns.push({
				id: unescapeField(parts[1] ?? ""),
				name: unescapeField(parts[2] ?? ""),
				version: unescapeField(parts[3] ?? ""),
				trigger: unescapeField(parts[4] ?? ""),
				scope: unescapeField(parts[5] ?? ""),
				status: parts[6] ?? "",
			});
		}
	}
	data.monitor = parseMonitor(monitorText);
	return data;
}

/**
 * Parse the monitor status section of the workdir module.prop.
 *
 * The ptrace monitor writes this file tab-prefixed: module metadata lines
 * (`key=value`), then live rows (`monitor: tracing`, `zygote64: injected`,
 * `daemon64: running`), then daemon detail lines indented deeper
 * (`Root: APatch`, `Modules (2):`, module names). Only the live rows and
 * detail lines are returned; metadata is skipped.
 */
export function parseMonitor(text: string): MonitorRow[] {
	const rows: MonitorRow[] = [];
	for (const raw of String(text ?? "").split("\n")) {
		const line = raw.replace(/^\t+/, "").trim();
		if (line === "") continue;
		// Module metadata ("key=value") and stray "=..." remnants from older
		// monitor builds are not status rows.
		if (/^[a-zA-Z][a-zA-Z0-9_]*=/.test(line) || line.startsWith("=")) continue;
		const match = /^([a-z][a-z0-9]*):\s*(.+)$/.exec(line);
		rows.push(
			match
				? { label: match[1] ?? null, value: match[2] ?? "" }
				: { label: null, value: line },
		);
	}
	return rows;
}

/** How a snapshot came back, once a load attempt has settled. */
export type StatusLevel = "loading" | "ready" | "error";

/**
 * The framework's state in one plain word.
 *
 * The per-fact rows answer "what exactly is running". This answers "is it
 * working" — the question someone who has never heard of `tracing` or
 * `not injected` actually has. It lives here rather than in the view so the
 * rules stay testable without a DOM.
 */
export type OverallState =
	| "checking"
	| "error"
	| "working"
	| "stopped"
	| "installed_inactive"
	| "unknown";

export function deriveOverallState(
	level: StatusLevel,
	state: SystemState | null,
): OverallState {
	if (level === "loading") return "checking";
	if (level === "error") return "error";
	if (state === null) return "unknown";

	// Only the labelled rows are live status; the rest are detail lines.
	const rows = state.monitor.filter((row) => row.label !== null);
	const installed = state.keys.installed === "1";
	const runtimeReady = state.keys.runtime === "1";
	const daemonRunning = state.keys.daemon === "1";

	// No monitor rows at all: an older build, or a monitor that never started.
	if (rows.length === 0) {
		if (daemonRunning) return "working";
		if (installed) return "installed_inactive";
		return "unknown";
	}

	// The `monitor` row is authoritative for whether the framework is running.
	const monitor = rows.find((row) => row.label === "monitor")?.value ?? "";
	if (/stopped|exited/i.test(monitor)) return "stopped";
	if (rows.some((row) => /crashed/i.test(row.value))) return "stopped";

	/*
	 * Tracing means the framework is up and watching, so it reads as working.
	 * A zygote that has not been injected yet only means no app has forked since
	 * boot; it must not water this down to "stopped" for the whole time between
	 * boot and the first fork.
	 */
	if (/tracing/i.test(monitor)) return "working";
	/*
	 * Only a *positive* live row counts. "not injected" contains "injected", so
	 * the negative forms have to be excluded before the healthy ones are looked
	 * for, or a zygote that simply has not forked yet would read as working.
	 */
	const healthy = rows.some(
		(row) =>
			!/not injected|stopped|exited|crashed|invalid/i.test(row.value) &&
			/tracing|injected|running/i.test(row.value),
	);
	if (healthy) return "working";

	if (installed && !runtimeReady) return "installed_inactive";
	return "unknown";
}

/* ---------------------------------------------------------------------------
 * Self-audit
 *
 * What a denylisted app's uid can actually see, measured from the outside: the
 * mounts in the app's own namespace that init does not have, the descriptors it
 * holds, its supplementary groups, the boot properties, and whether the
 * runtime's namespace switch ran for it. Every field is measured on the device,
 * never inferred, which is the whole point: the two hiding mechanisms shipped
 * before this one could not be told apart from a detection that simply did not
 * care about them.
 * ------------------------------------------------------------------------- */

/** A package name, as `pm list packages` prints it. */
const PACKAGE_NAME = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;

export function isValidPackageName(value: unknown): value is string {
	return typeof value === "string" && value.length <= 200 && PACKAGE_NAME.test(value);
}

export interface AuditMount {
	/** Mount point inside the app's namespace. */
	point: string;
	source: string;
	fstype: string;
	/** `root` when the entry names something a stock device never has. */
	kind: string;
}

export interface AuditFd {
	fd: string;
	target: string;
	/** The target points into /data/adb or at a descriptor the runtime made. */
	ours: boolean;
}

export interface AuditProp {
	name: string;
	value: string;
}

export interface AuditReport {
	packageName: string;
	uid: string;
	pids: string[];
	/** The process the report was measured on: the app's main process. */
	pid: string;
	running: boolean;
	/** "1", "0" or "unknown": the root manager's own per-app hiding list. */
	denylist: string;
	/** "ran", "not_ran" or "unknown": whether the namespace switch ran for it. */
	setns: string;
	mounts: AuditMount[];
	mountExtra: number;
	mountRoot: number;
	fds: AuditFd[];
	fdTotal: number;
	fdOurs: number;
	gids: string[];
	props: AuditProp[];
	/** Security-relevant properties the device does not have at all. */
	holes: string[];
}

/** Groups a stock app process never carries; the root and system ones. */
const SUSPICIOUS_GIDS = new Set(["0", "1000", "2000", "3004", "3010", "3011"]);

export function isSuspiciousGid(gid: string): boolean {
	return SUSPICIOUS_GIDS.has(gid);
}

function fdIsOurs(target: string): boolean {
	return (
		target.startsWith("/data/adb/") ||
		target.includes("ezzzygisk") ||
		target.includes("memfd:zygisk")
	);
}

/** Parse the audit script's output. `null` when the run did not complete. */
export function parseAudit(output: string): AuditReport | null {
	const report: AuditReport = {
		packageName: "",
		uid: "",
		pids: [],
		pid: "",
		running: false,
		denylist: "unknown",
		setns: "unknown",
		mounts: [],
		mountExtra: 0,
		mountRoot: 0,
		fds: [],
		fdTotal: 0,
		fdOurs: 0,
		gids: [],
		props: [],
		holes: [],
	};
	let protocol = false;
	for (const line of String(output ?? "").split("\n")) {
		if (line.startsWith("A|")) {
			const parts = line.split("|");
			report.mounts.push({
				point: unescapeField(parts[1] ?? ""),
				source: unescapeField(parts[2] ?? ""),
				fstype: unescapeField(parts[3] ?? ""),
				kind: parts[4] ?? "",
			});
			continue;
		}
		if (line.startsWith("D|")) {
			const parts = line.split("|");
			const target = unescapeField(parts[2] ?? "");
			report.fds.push({ fd: parts[1] ?? "", target, ours: fdIsOurs(target) });
			continue;
		}
		if (line.startsWith("G|")) {
			report.gids.push(line.slice(2).trim());
			continue;
		}
		if (line.startsWith("P|")) {
			const parts = line.split("|");
			report.props.push({
				name: parts[1] ?? "",
				value: unescapeField(parts[2] ?? ""),
			});
			continue;
		}
		if (line.startsWith("H|")) {
			report.holes.push(line.slice(2).trim());
			continue;
		}
		const separator = line.indexOf("=");
		if (separator <= 0) continue;
		const key = line.slice(0, separator);
		const value = line.slice(separator + 1);
		switch (key) {
			case "audit_protocol":
				protocol = value === "1";
				break;
			case "audit_package":
				report.packageName = value;
				break;
			case "audit_uid":
				report.uid = value;
				break;
			case "audit_pids":
				report.pids = value.split(/\s+/).filter((pid) => pid !== "");
				break;
			case "audit_pid":
				report.pid = value;
				break;
			case "audit_running":
				report.running = value === "1";
				break;
			case "audit_denylist":
				report.denylist = value === "" ? "unknown" : value;
				break;
			case "audit_setns":
				report.setns = value === "" ? "unknown" : value;
				break;
			case "audit_mount_extra":
				report.mountExtra = Number.parseInt(value, 10) || 0;
				break;
			case "audit_mount_root":
				report.mountRoot = Number.parseInt(value, 10) || 0;
				break;
			case "audit_fd_total":
				report.fdTotal = Number.parseInt(value, 10) || 0;
				break;
			case "audit_fd_ours":
				report.fdOurs = Number.parseInt(value, 10) || 0;
				break;
			default:
				break;
		}
	}
	return protocol ? report : null;
}
