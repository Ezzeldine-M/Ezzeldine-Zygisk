import { useState } from "react";
import { formatVersion, type ModuleInfo } from "../cli_parse";
import { Badge } from "../components/atoms/Badge";
import { Card } from "../components/atoms/Card";
import { SectionHeader } from "../components/molecules/SectionHeader";
import {
	SettingRow,
	SettingRowList,
	SettingRowSeparator,
	SettingRowSwitch,
} from "../components/molecules/SettingRow";
import type { SnackbarTone } from "../components/molecules/Snackbar";
import { cli } from "../state/app";
import { messageOf, type SystemSnapshot } from "../state/system";
import { tr } from "../utils/tr";

export interface ModulesViewProps {
	snapshot: SystemSnapshot;
	onRefresh: () => Promise<void>;
	onNotify: (message: string, tone: SnackbarTone) => void;
}

/** Whether the module is in effect: neither the root manager nor the user
 * switched it off. */
function isActive(module: ModuleInfo): boolean {
	return !module.disabled && !module.userDisabled;
}

function summaryOf(module: ModuleInfo): string {
	const parts = [
		module.desc,
		formatVersion(module.version),
		module.author || tr("modules_unknown_author", "unknown"),
	];
	if (module.disabled) {
		parts.push(tr("modules_root_disabled", "disabled by the root manager"));
	}
	if (!module.served && !module.disabled) {
		parts.push(
			module.pendingUpdate
				? tr("modules_pending_update", "Update staged")
				: tr("modules_not_served", "not served by this runtime"),
		);
	}
	return parts.filter((part) => part !== "").join(" · ");
}

export function ModulesView({
	snapshot,
	onRefresh,
	onNotify,
}: ModulesViewProps) {
	const [busyId, setBusyId] = useState<string | null>(null);
	const modules = (snapshot.state?.modules ?? []).filter(
		(module) => module.zygisk,
	);
	// The master switch decides whether this tab only reports, or also lets a
	// module be switched off. It never changes a module by itself.
	const switchesOn = snapshot.state?.keys.hotplug !== "0";

	async function toggle(module: ModuleInfo, enabled: boolean): Promise<void> {
		setBusyId(module.id);
		try {
			await cli.setModuleEnabled(module.id, enabled);
			onNotify(
				enabled
					? tr(
							"modules_enabled",
							'"%s" loads into processes started from now on.',
							module.name || module.id,
						)
					: tr(
							"modules_disabled",
							'"%s" stops loading into new processes. Its files, mounts and own service stay until a reboot.',
							module.name || module.id,
						),
				"normal",
			);
			await onRefresh();
		} catch (error) {
			onNotify(messageOf(error), "error");
		} finally {
			setBusyId(null);
		}
	}

	async function applyUpdate(module: ModuleInfo): Promise<void> {
		setBusyId(module.id);
		try {
			await cli.applyStagedUpdate(module.id);
			onNotify(
				tr(
					"modules_update_applied",
					"Applied. The device will reboot to finish loading it.",
				),
				"normal",
			);
			await onRefresh();
		} catch (error) {
			onNotify(messageOf(error), "error");
		} finally {
			setBusyId(null);
		}
	}

	return (
		<>
			<SectionHeader>{tr("modules_section", "Zygisk modules")}</SectionHeader>
			<div className="px-4">
				{snapshot.status === "error" ? (
					<Card>
						<span className="text-onx-caption text-onx-muted">
							{snapshot.error}
						</span>
					</Card>
				) : modules.length === 0 ? (
					<Card>
						<span className="text-onx-caption text-onx-muted">
							{tr("modules_empty", "No Zygisk modules installed.")}
						</span>
					</Card>
				) : (
					<SettingRowList>
						{modules.map((module, index) => (
							<div key={module.id}>
								{index > 0 ? <SettingRowSeparator /> : null}
								{switchesOn && !module.disabled && module.served ? (
									<SettingRowSwitch
										controlId={`module-${module.id}`}
										title={module.name || module.id}
										summary={summaryOf(module)}
										controlLabel={tr(
											"modules_switch",
											"Load into new processes",
										)}
										checked={!module.userDisabled}
										disabled={busyId === module.id}
										onChange={(next) => void toggle(module, next)}
									/>
								) : (
									<SettingRow
										title={module.name || module.id}
										summary={summaryOf(module)}
										trailing={
											<Badge variant={isActive(module) ? "solid" : "outline"}>
												{isActive(module)
													? tr("common_enabled", "Enabled")
													: tr("common_disabled", "Disabled")}
											</Badge>
										}
									/>
								)}
								{module.pendingUpdate ? (
									<SettingRow
										title={tr(
											"modules_update_action",
											"Apply staged update",
										)}
										summary={tr(
											"modules_update_note",
											"Reboots the device once to load the new version.",
										)}
										disabled={busyId === module.id}
										onPress={() => void applyUpdate(module)}
										trailing={
											<Badge>
												{tr("modules_pending_update", "Update staged")}
											</Badge>
										}
									/>
								) : null}
							</div>
						))}
					</SettingRowList>
				)}
				{switchesOn && modules.length > 0 ? (
					<p className="px-4 pt-2 text-onx-caption text-onx-muted">
						{tr(
							"modules_switch_note",
							"A switch takes effect on the next app launch. It does not touch the module's files, its boot-time mounts or its own running service.",
						)}
					</p>
				) : null}
			</div>
		</>
	);
}
