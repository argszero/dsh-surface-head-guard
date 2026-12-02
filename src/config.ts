/** Configuration for the surface-head guard. */

/** How the guard reacts to a write that would become the session's first surface node. */
export type GuardMode = 'defer' | 'refuse' | 'observe'

/** Public plugin configuration. */
export interface Config {
  /**
   * `defer` (default) holds the write until the step's own system prompt is
   * logged, then releases it right after that head. `refuse` rejects the write at
   * its call site instead. `observe` writes everything unchanged and only counts
   * what it would have caught.
   */
  mode?: GuardMode
  /** Most writes held per session before the oldest is dropped. */
  maxHeld?: number
  /** Log what the guard defers, releases, refuses or drops, and every session it found already broken. */
  report?: boolean
}

/** Configuration after defaulting. */
export interface Settings {
  readonly mode: GuardMode
  readonly maxHeld: number
  readonly report: boolean
}

/** Defaults applied when the operator names none. */
export const defaultConfig: Required<Config> = {
  mode: 'defer',
  maxHeld: 100,
  report: true,
}

const MODES: readonly GuardMode[] = ['defer', 'refuse', 'observe']

/**
 * Apply defaults and reject a configuration the guard cannot honour.
 * @param config - what the operator wrote.
 * @returns the effective settings.
 * @throws when a value is not one this guard defines, so a typo fails at mount rather than on the first write.
 */
export function normalizeConfig(config: Config | undefined): Settings {
  const mode = config?.mode ?? defaultConfig.mode
  if (!MODES.includes(mode)) {
    throw new Error(`surface-head-guard: mode must be one of ${MODES.join(', ')}, got "${String(mode)}"`)
  }
  const maxHeld = config?.maxHeld ?? defaultConfig.maxHeld
  if (!Number.isSafeInteger(maxHeld) || maxHeld <= 0) {
    throw new Error(`surface-head-guard: maxHeld must be a positive safe integer, got ${String(maxHeld)}`)
  }
  return { mode, maxHeld, report: config?.report ?? defaultConfig.report }
}
