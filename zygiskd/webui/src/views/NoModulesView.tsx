import { useCallback, useEffect, useState } from "react";
import IconClose from "~icons/material-symbols/close";
import IconRefresh from "~icons/material-symbols/refresh";
import IconSearch from "~icons/material-symbols/search";
import { Card } from "../components/atoms/Card";
import { Icon } from "../components/atoms/Icon";
import { IconButton } from "../components/atoms/IconButton";
import { SectionHeader } from "../components/molecules/SectionHeader";
import {
	SettingRowList,
	SettingRowSeparator,
	SettingRowSwitch,
} from "../components/molecules/SettingRow";
import type { SnackbarTone } from "../components/molecules/Snackbar";
import type { PackageEntry } from "../cli_parse";
import { cli } from "../state/app";
import { messageOf } from "../state/system";
import { tr } from "../utils/tr";

export interface NoModulesViewProps {
	onNotify: (message: string, tone: SnackbarTone) => void;
}

interface LoadState {
	status: "loading" | "ready" | "error";
	/** Set only when the last read failed; the rows below stay on screen. */
	error: string | null;
	packages: PackageEntry[];
}

const EMPTY: LoadState = { status: "loading", error: null, packages: [] };

/**
 * The apps that must not see the framework at all.
 *
 * This is a second list on purpose. The root manager's denylist hides the
 * mounts and still runs the modules inside the app, which is exactly what a
 * browser that needs LSPosed wants. A bank or a game that looks for injected
 * code needs the opposite, and this list is that: no module library, no module
 * hook, and the clean mount namespace.
 */
export function NoModulesView({ onNotify }: NoModulesViewProps) {
	const [state, setState] = useState<LoadState>(EMPTY);
	const [query, setQuery] = useState("");
	const [busy, setBusy] = useState<string | null>(null);

	const load = useCallback(async () => {
		try {
			const packages = await cli.listPackages();
			setState({ status: "ready", error: null, packages });
		} catch (error) {
			// A failed read must not wipe a list that is still true on disk: the
			// rows stay, and the error names what failed.
			setState((previous) => ({
				status: "error",
				error: messageOf(error),
				packages: previous.packages,
			}));
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	async function toggle(entry: PackageEntry, next: boolean): Promise<void> {
		setBusy(entry.name);
		try {
			await cli.setPackageNoModules(entry.name, next);
			setState((previous) => ({
				...previous,
				packages: previous.packages.map((item) =>
					item.name === entry.name ? { ...item, noModules: next } : item,
				),
			}));
			onNotify(
				next
					? tr(
							"no_modules_added",
							'"%s" now gets no modules. It applies the next time the app starts.',
							entry.name,
						)
					: tr(
							"no_modules_removed",
							'"%s" gets modules again the next time it starts.',
							entry.name,
						),
				"normal",
			);
		} catch (error) {
			onNotify(messageOf(error), "error");
		} finally {
			setBusy(null);
		}
	}

	const needle = query.trim().toLowerCase();
	const visible =
		needle === ""
			? state.packages
			: state.packages.filter((entry) => entry.name.toLowerCase().includes(needle));
	const listed = state.packages.filter((entry) => entry.noModules).length;

	return (
		<>
			<SectionHeader>{tr("no_modules_section", "Apps with no modules")}</SectionHeader>
			<div className="px-4">
				<Card>
					<p className="text-onx-caption text-onx-muted">
						{tr(
							"no_modules_intro",
							"An app on this list gets no Zygisk module at all: nothing is loaded into it and it sees no module mounts. Use it for banking, payment and root-checking apps, and for games that crash. The root manager's own denylist is separate: it hides the mounts and still runs the modules inside the app.",
						)}
					</p>
				</Card>

				<div className="mt-3 flex h-10 items-center gap-2 rounded-onx-md bg-onx-container-high px-3">
					<Icon as={IconSearch} size="md" className="text-onx-muted" />
					<input
						type="search"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						placeholder={tr("no_modules_search", "Search apps")}
						aria-label={tr("no_modules_search", "Search apps")}
						className="min-w-0 flex-1 bg-transparent text-onx-body text-onx-on outline-none placeholder:text-onx-muted"
					/>
					{query !== "" ? (
						<IconButton
							aria-label={tr("no_modules_clear_search", "Clear search")}
							className="size-8"
							onClick={() => setQuery("")}
						>
							<Icon as={IconClose} size="sm" />
						</IconButton>
					) : null}
					<IconButton
						aria-label={tr("common_refresh", "Refresh")}
						className="size-8"
						onClick={() => void load()}
					>
						<Icon as={IconRefresh} size="sm" />
					</IconButton>
				</div>

				{state.error !== null ? (
					<p className="mt-2 text-onx-caption text-onx-muted">{state.error}</p>
				) : null}

				<p className="mt-2 px-1 text-onx-caption text-onx-muted">
					{tr(
						"no_modules_count",
						"%1$s of %2$s apps listed",
						String(listed),
						String(state.packages.length),
					)}
				</p>

				<div className="mt-2">
					{state.status === "loading" ? (
						<Card>
							<span className="text-onx-caption text-onx-muted">
								{tr("no_modules_loading", "Reading the installed apps")}
							</span>
						</Card>
					) : visible.length === 0 ? (
						<Card>
							<span className="text-onx-caption text-onx-muted">
								{needle === ""
									? tr("no_modules_empty", "No installed app was found.")
									: tr("no_modules_no_match", "No app matches that search.")}
							</span>
						</Card>
					) : (
						<SettingRowList>
							{visible.map((entry, index) => (
								<div key={entry.name}>
									{index > 0 ? <SettingRowSeparator /> : null}
									<SettingRowSwitch
										controlId={`pkg-${entry.name}`}
										title={entry.name}
										controlLabel={tr("no_modules_switch", "No modules")}
										checked={entry.noModules}
										disabled={busy === entry.name}
										onChange={(next) => void toggle(entry, next)}
									/>
								</div>
							))}
						</SettingRowList>
					)}
				</div>

				<p className="mt-3 px-1 text-onx-caption text-onx-muted">
					{tr(
						"no_modules_note",
						"A switch applies to the next start of that app, and only to that app. It does not uninstall anything, and it cannot reload an app that is already running.",
					)}
				</p>
			</div>
		</>
	);
}
