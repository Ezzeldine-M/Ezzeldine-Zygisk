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

/** What is actually happening to this module right now.
 *
 * This is not the switch's state: the switch is the user's saved choice, and the
 * two only differ while the Zygisk host is off, when every module is served
 * whatever its own switch says. With the host on the switch already answers the
 * question, so no label is drawn at all and the row stays quiet. */
function activeLabelOf(module: ModuleInfo): string {
	return module.served
		? tr("modules_state_active", "active")
		: tr("modules_state_inactive", "not loaded");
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
	if (!module.served && !module.disabled && !module.removing) {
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
	// The switch follows the tap, not the round trip: a status refresh is a
	// shell round trip through the root bridge and can take seconds. The entry
	// is dropped once the refresh that follows the write comes back, so the
	// snapshot takes over again.
	const [pending, setPending] = useState<Record<string, boolean>>({});
	const modules = (snapshot.state?.modules ?? []).filter(
		(module) => module.zygisk,
	);
	// The host switch does not remove the per-module switches any more: a row's
	// switch is the root manager's own on/off flag, and it is the only place the
	// user can flip that from the WebUI. What the host switch decides is whether
	// that flag is honoured when modules are served.
	const hostOn = snapshot.state?.keys.hotplug !== "0";

	async function toggle(module: ModuleInfo, enabled: boolean): Promise<void> {
		setPending((current) => ({ ...current, [module.id]: enabled }));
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
			setPending((current) => {
				const next = { ...current };
				delete next[module.id];
				return next;
			});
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
								{module.removing ? (
									<SettingRow
										title={module.name || module.id}
										summary={summaryOf(module)}
										trailing={
											<span className="flex items-center gap-2">
												{hostOn ? null : (
													<Badge variant="outline">
														{activeLabelOf(module)}
													</Badge>
												)}
												<Badge variant="outline">
													{tr("modules_pending_remove", "pending removal")}
												</Badge>
											</span>
										}
									/>
								) : (
									// Always offered, including for a module the root
									// manager has disabled: this switch is that state, so
									// it is also the way back in without opening Magisk.
									<SettingRowSwitch
										controlId={`module-${module.id}`}
										title={module.name || module.id}
										summary={summaryOf(module)}
										controlLabel={tr(
											"modules_switch",
											"Load into new processes",
										)}
										checked={pending[module.id] ?? !module.disabled}
										// With the host off every module is served whatever this
										// flag says, so the switch is shown but inert: the state
										// stays visible and his choices survive for when the host
										// goes back on.
										disabled={!hostOn}
										// The label is what is happening, the switch is his choice.
										// They differ only while the host is off, so that is the
										// only time a label has something to say.
										trailing={
											hostOn ? undefined : (
												<Badge variant="outline">
													{activeLabelOf(module)}
												</Badge>
											)
										}
										onChange={(next) => void toggle(module, next)}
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
				{modules.length > 0 ? (
					<p className="px-4 pt-2 text-onx-caption text-onx-muted">
						{hostOn
							? tr(
									"modules_switch_note",
									"A switch is the module's on/off state in the root manager, so Magisk shows the same thing. Serving follows on the next app launch, with no reboot; the module's own boot scripts and mounts change at the next boot.",
								)
							: tr(
									"modules_switch_note_host_off",
									"The Zygisk host is off: every Zygisk module is loaded into new processes, so each row says what is happening now. The greyed switches keep showing your own choice, and that choice takes effect again the moment the host goes back on.",
								)}
					</p>
				) : null}
			</div>
		</>
	);
}
