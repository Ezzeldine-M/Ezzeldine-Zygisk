import { Card } from "../components/atoms/Card";
import { Slider } from "../components/atoms/Slider";
import { ChoiceRow } from "../components/molecules/ChoiceRow";
import { SectionHeader } from "../components/molecules/SectionHeader";
import {
	SettingRow,
	SettingRowList,
	SettingRowSwitch,
} from "../components/molecules/SettingRow";
import type { SnackbarTone } from "../components/molecules/Snackbar";
import { MODULE_AUTHORS, MODULE_NAME } from "../module_info";
import { cli } from "../state/app";
import { messageOf, type SystemSnapshot } from "../state/system";
import { tr } from "../utils/tr";

/** Interface scale bounds, in percent. */
export const SCALE_MIN = 80;
export const SCALE_MAX = 120;
export const SCALE_STEP = 5;

export interface SettingsViewProps {
	appearance: string;
	onAppearanceChange: (value: string) => void;
	scale: number;
	onScaleChange: (value: number) => void;
	snapshot: SystemSnapshot;
	onRefresh: () => Promise<void>;
	onNotify: (message: string, tone: SnackbarTone) => void;
}

const APPEARANCE_MODES = ["auto", "light", "dark", "amoled"] as const;

export function SettingsView({
	appearance,
	onAppearanceChange,
	scale,
	onScaleChange,
	snapshot,
	onRefresh,
	onNotify,
}: SettingsViewProps) {
	const masterOn = snapshot.state?.keys.hotplug !== "0";

	async function toggleMaster(enabled: boolean): Promise<void> {
		try {
			await cli.setHotplugMaster(enabled);
			await onRefresh();
		} catch (error) {
			onNotify(messageOf(error), "error");
		}
	}

	return (
		<>
			<SectionHeader>
				{tr("settings_appearance_section", "Appearance")}
			</SectionHeader>
			<div className="px-4">
				<SettingRowList>
					<ChoiceRow
						controlId="appearance"
						value={appearance}
						onChange={onAppearanceChange}
						choices={APPEARANCE_MODES}
						labels={{
							title: tr("settings_appearance", "Appearance"),
							dialogTitle: tr("settings_appearance", "Appearance"),
							options: {
								auto: tr("settings_appearance_auto", "Automatic"),
								light: tr("settings_appearance_light", "Light"),
								dark: tr("settings_appearance_dark", "Night"),
								amoled: tr("settings_appearance_amoled", "Night (pure black)"),
							},
						}}
					/>
				</SettingRowList>
			</div>

			<SectionHeader>
				{tr("settings_interaction_section", "Interaction")}
			</SectionHeader>
			<div className="px-4">
				<SettingRowList>
					{/*
					 * The slider lives in the row's trailing slot rather than in the row body,
					 * so the wrapper — not the slider — carries the width. Size the wrapper
					 * and let the control fill whatever it is given.
					 */}
					<SettingRow
						title={tr("settings_scale", "Interface scale")}
						summary={tr(
							"settings_scale_summary",
							"Adjust the overall display size",
						)}
						trailing={
							<span className="flex w-32 items-center">
								<Slider
									aria-label={tr("settings_scale", "Interface scale")}
									value={scale}
									min={SCALE_MIN}
									max={SCALE_MAX}
									step={SCALE_STEP}
									onChange={onScaleChange}
								/>
							</span>
						}
					/>
				</SettingRowList>
			</div>

			<SectionHeader>
				{tr("settings_host_section", "Zygisk host")}
			</SectionHeader>
			<div className="px-4">
				<SettingRowList>
					<SettingRowSwitch
						controlId="hotplug-master"
						title={tr("settings_hotplug", "Zygisk host")}
						summary={tr(
							"settings_hotplug_summary",
							"On: each module's own switch decides. Off: every module gets Zygisk",
						)}
						checked={masterOn}
						onChange={(next) => void toggleMaster(next)}
					/>
				</SettingRowList>
				<p className="px-4 pt-2 text-onx-caption text-onx-muted">
					{tr(
						"settings_hotplug_note",
						"On: a module is loaded into new processes only if it is enabled in the root manager, and each row's switch is that same switch. Off: every Zygisk module is loaded whether or not the root manager has it enabled, so the rows report state and their switches only change the root manager.",
					)}
				</p>
			</div>

			<SectionHeader>{tr("settings_about_section", "About")}</SectionHeader>
			<div className="px-4 pb-8">
				<Card className="flex flex-col gap-4">
					{/*
					 * Two blocks, two type roles: caption for every label, body-strong for
					 * every value. The names come from module_info because they are proper
					 * nouns, not copy that a translator should be able to change.
					 */}
					<div className="flex flex-col gap-1">
						<span className="text-onx-body-strong text-onx-on">
							{MODULE_NAME}
						</span>
						<span className="text-onx-caption text-onx-muted">
							{tr(
								"settings_about_text",
								"A Zygisk implementation via ptrace, with FN (Functional Node) modules. A fork of OnyxZygisk.",
							)}
						</span>
					</div>
					<div className="flex flex-col gap-1">
						<span className="text-onx-caption text-onx-muted">
							{tr("settings_authors", "Author")}
						</span>
						<span className="text-onx-body-strong text-onx-on">
							{MODULE_AUTHORS.join(" · ")}
						</span>
					</div>
				</Card>
			</div>
		</>
	);
}
