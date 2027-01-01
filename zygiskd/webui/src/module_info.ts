/**
 * The module's id.
 *
 * It is the directory name under /data/adb/modules, so every path the WebUI
 * builds for the installed module derives from it. It must match `moduleId` in
 * the root build.gradle.kts, which is what the packaging step substitutes into
 * module.prop.
 */
export const MODULE_ID = "ezzzygisk";

/**
 * The module's display name.
 *
 * Deliberately not a translation key: it is a product name, and the same
 * string is the `name` in the module's module.prop and the `title` in
 * public/config.json. Those files are consumed by the host and by the
 * packaging script, so this constant is the copy the WebUI itself renders.
 */
export const MODULE_NAME = "Ezzeldine Zygisk";

/**
 * The module authors, in credit order.
 *
 * Proper nouns, so not translation keys — the same reason MODULE_NAME is not
 * one. These are the strings the module credits carry, and they read the same
 * in every locale.
 */
export const MODULE_AUTHORS = ["Ezzeldine"] as const;

/** Where the daemon keeps its runtime state. Mirrors docs/WEBUI.md. */
export const WORKDIR = "/data/adb/ezzzygisk";
