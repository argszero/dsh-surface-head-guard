/** Configuration for the surface-head guard. */
/** Defaults applied when the operator names none. */
export const defaultConfig = {
    mode: 'defer',
    maxHeld: 100,
    report: true,
};
const MODES = ['defer', 'refuse', 'observe'];
/**
 * Apply defaults and reject a configuration the guard cannot honour.
 * @param config - what the operator wrote.
 * @returns the effective settings.
 * @throws when a value is not one this guard defines, so a typo fails at mount rather than on the first write.
 */
export function normalizeConfig(config) {
    const mode = config?.mode ?? defaultConfig.mode;
    if (!MODES.includes(mode)) {
        throw new Error(`surface-head-guard: mode must be one of ${MODES.join(', ')}, got "${String(mode)}"`);
    }
    const maxHeld = config?.maxHeld ?? defaultConfig.maxHeld;
    if (!Number.isSafeInteger(maxHeld) || maxHeld <= 0) {
        throw new Error(`surface-head-guard: maxHeld must be a positive safe integer, got ${String(maxHeld)}`);
    }
    return { mode, maxHeld, report: config?.report ?? defaultConfig.report };
}
