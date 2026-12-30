import { useState } from "react";
import IconSearch from "~icons/material-symbols/search";
import { Badge } from "../components/atoms/Badge";
import { Button } from "../components/atoms/Button";
import { Card } from "../components/atoms/Card";
import { Icon } from "../components/atoms/Icon";
import { SectionHeader } from "../components/molecules/SectionHeader";
import { type AuditReport, isSuspiciousGid } from "../cli_parse";
import { cli } from "../state/app";
import { messageOf } from "../state/system";
import { tr } from "../utils/tr";

/** The app this was built for: a payment app that has detected the runtime. */
const DEFAULT_PACKAGE = "com.fawry.myfawry";

/** The runtime's own decision for the package, as its log recorded it. */
function switchLabel(setns: string): string {
	switch (setns) {
		case "strict":
			return tr("audit_switch_strict", "strict clean namespace applied");
		case "clean":
			return tr("audit_switch_clean", "module mounts hidden, root mounts kept");
		case "failed":
			return tr("audit_switch_failed", "the switch did not run");
		default:
			return tr("audit_switch_unknown", "no record for this package");
	}
}

function hideListLabel(denylist: string): string {
	switch (denylist) {
		case "1":
			return tr("audit_hide_listed", "on the Hide list");
		case "0":
			return tr("audit_hide_not_listed", "not on the Hide list");
		default:
			return tr("audit_hide_unknown", "unknown");
	}
}

function Field({
	label,
	value,
	badge,
}: {
	label: string;
	value: string;
	badge?: string;
}) {
	return (
		<div className="flex items-start gap-3 py-1">
			<span className="w-40 shrink-0 text-onx-caption text-onx-muted">
				{label}
			</span>
			<span className="min-w-0 flex-1 break-all text-onx-caption text-onx-on">
				{value === "" ? tr("common_none", "None") : value}
			</span>
			{badge === undefined ? null : (
				<Badge variant="outline">{badge}</Badge>
			)}
		</div>
	);
}

/**
 * The self-audit.
 *
 * It answers the question the last two builds could not: for a chosen package,
 * did the namespace switch actually run, and what can that app still see. Every
 * number here is measured on the device, not inferred from a log line alone.
 */
export function AuditView() {
	const [target, setTarget] = useState(DEFAULT_PACKAGE);
	const [report, setReport] = useState<AuditReport | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function run(): Promise<void> {
		setBusy(true);
		setError(null);
		try {
			setReport(await cli.runAudit(target.trim()));
		} catch (failure) {
			setReport(null);
			setError(messageOf(failure));
		} finally {
			setBusy(false);
		}
	}

	return (
		<>
			<SectionHeader>{tr("audit_section", "Self-audit")}</SectionHeader>
			<div className="flex flex-col gap-3 px-4">
				<Card>
					<div className="flex items-center gap-3">
						<input
							id="audit-package"
							aria-label={tr("audit_package", "Package")}
							value={target}
							onChange={(event) => setTarget(event.target.value)}
							placeholder={DEFAULT_PACKAGE}
							className="h-10 min-w-0 flex-1 rounded-onx-md bg-onx-container-high px-2 text-onx-body text-onx-on"
						/>
						<Button busy={busy} onClick={() => void run()}>
							<Icon as={IconSearch} size="md" />
							{tr("audit_run", "Run")}
						</Button>
					</div>
					<p className="pt-2 text-onx-caption text-onx-muted">
						{tr(
							"audit_note",
							"Measures the app's own process from the outside: the mounts init does not have, its descriptors, its groups, the boot properties, and what this runtime decided for it. Open the app once before running it.",
						)}
					</p>
				</Card>

				{error === null ? null : (
					<Card>
						<span className="text-onx-caption text-onx-muted">
							{tr("common_error", "Error")}: {error}
						</span>
					</Card>
				)}

				{report === null ? null : (
					<>
						<Card>
							<Field
								label={tr("audit_package", "Package")}
								value={report.packageName}
							/>
							<Field label={tr("audit_uid", "UID")} value={report.uid} />
							<Field
								label={tr("audit_running", "Running")}
								value={
									report.running
										? `${report.pid} (${report.pids.join(", ")})`
										: tr("audit_not_running", "not running")
								}
							/>
							<Field
								label={tr("audit_hide_list", "Hide list")}
								value={hideListLabel(report.denylist)}
							/>
							<Field
								label={tr("audit_switch", "Our switch")}
								value={switchLabel(report.setns)}
								badge={report.setns === "failed" ? "!" : undefined}
							/>
						</Card>

						<Card>
							<Field
								label={tr("audit_mounts_extra", "Mounts init lacks")}
								value={String(report.mountExtra)}
							/>
							<Field
								label={tr("audit_mounts_root", "Of those, root-shaped")}
								value={String(report.mountRoot)}
							/>
							{report.mounts.map((mount) => (
								<Field
									key={`${mount.point}|${mount.source}`}
									label={mount.fstype}
									value={`${mount.point} <- ${mount.source}`}
									badge={mount.kind === "root" ? "root" : "app"}
								/>
							))}
						</Card>

						<Card>
							<Field
								label={tr("audit_fds", "Descriptors")}
								value={`${report.fdTotal} (${report.fdOurs} into /data/adb)`}
							/>
							{report.fds.map((fd) => (
								<Field
									key={fd.fd}
									label={fd.fd}
									value={fd.target}
									badge={fd.ours ? "ours" : undefined}
								/>
							))}
						</Card>

						<Card>
							<Field
								label={tr("audit_groups", "Groups")}
								value={report.gids.join(" ")}
								badge={
									report.gids.some(isSuspiciousGid) ? "system" : undefined
								}
							/>
						</Card>

						<Card>
							{report.props.map((prop) => (
								<Field
									key={prop.name}
									label={prop.name}
									value={prop.value}
									badge={report.holes.includes(prop.name) ? "missing" : undefined}
								/>
							))}
						</Card>
					</>
				)}
			</div>
		</>
	);
}
