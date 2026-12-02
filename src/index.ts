/**
 * Keep a session's first surface node its system prompt.
 *
 * A plugin that writes a `user/message` — a reminder, a delegated brief, an
 * injected note — from `agent/pre-step` on a session's first turn writes it
 * before the core has logged the step's `system/message`. The write is accepted,
 * the session keeps working, and the next time it is opened the reader rejects
 * it: `system/message requires a protected first surface head`. Nothing in the
 * log is corrupt; only the narrative order is, and the failure arrives days
 * later with no repair path.
 *
 * This plugin shadows `Session.append` on every session and holds those writes
 * until the head exists, releasing them immediately after it. `refuse` rejects
 * the write at its own call site instead, and `observe` writes everything
 * unchanged while counting what it would have caught.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import { type Config, defaultConfig, normalizeConfig } from './config.ts'
import type { Settings } from './config.ts'
import { type GuardEvent, type GuardState, installGuard } from './guard.ts'

export * from './config.ts'
export * from './guard.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'surface-head-guard'

/**
 * No service is a hard requirement: the seam is the Session each
 * `session/created` announces, and a composition with no session yet still
 * mounts — it simply has nothing to shadow until one exists.
 */
export const inject: readonly string[] = []

/** The Cordis name this plugin's registry is provided under. */
export const SERVICE_NAME = 'surfaceHeadGuard'

/** The properties this plugin is honest about not having. */
export const BLIND_SPOTS: readonly string[] = [
  'It prevents new damage; it does not repair a session that is already unreadable. The reader rejects that log before this plugin can reach a session for it.',
  'A deferred write returns a `DeferredWrite` stand-in rather than the logged event, because the log has not assigned the event a sequence yet. A caller that stored the returned event sees `deferred: true` and no `seq`.',
  'The hold releases on the first `system/message` the session logs. On a turn rejected or cancelled before commitment the head is never written, so the held write waits for the next turn instead.',
  'A session whose surface already precedes its first system prompt when this row mounts is reported, not repaired, and its later writes are left alone because holding them cannot make the log readable.',
  'A plugin that replaces `Session.append` itself, outside this guard, composes only in the order the two wrappers happen to be installed.',
]

/** One session this plugin currently guards. */
interface Guarded {
  readonly state: GuardState
  readonly restore: () => void
}

/** The view this plugin provides under {@link SERVICE_NAME}. */
export interface Snapshot {
  /** The resolved mode. */
  readonly mode: Settings['mode']
  /** Sessions currently shadowed. */
  readonly sessionsGuarded: number
  /** Sessions whose first surface node was already not the system prompt. */
  readonly sessionsDoomed: number
  /** Writes held right now, across every session. */
  readonly held: number
  /** Writes released so far, across every session. */
  readonly released: number
  /** Writes refused so far, across every session. */
  readonly refused: number
  /** Writes written unchanged in observe mode. */
  readonly observed: number
  /** Writes dropped because one session's hold reached its bound. */
  readonly dropped: number
  /** The properties this plugin does not have, stated where an operator will read it. */
  readonly blindSpots: readonly string[]
}

/**
 * Mount the guard.
 * @param ctx - the Cordis context this row runs in.
 * @param config - the operator's configuration; defaults apply when absent.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const settings = normalizeConfig(config)
  const guarded = new Map<object, Guarded>()
  let doomed = 0
  let dropped = 0

  const say = (level: 'info' | 'warn', text: string): void => {
    if (!settings.report) return
    const logger = (ctx as unknown as { logger?: { info?: (m: string) => void; warn?: (m: string) => void } }).logger
    const write = logger?.[level]
    if (typeof write === 'function') write.call(logger, `surface-head-guard: ${text}`)
  }

  const onEvent = (sessionId: string, event: GuardEvent): void => {
    switch (event.kind) {
      case 'deferred':
        say('info', `held "${event.type}" on ${sessionId} until the system prompt is logged (${event.held} held)`)
        return
      case 'released':
        say('info', `released ${event.count} held write(s) on ${sessionId} after the system prompt`)
        return
      case 'refused':
        say('warn', `refused "${event.type}" on ${sessionId}: it would precede the system prompt`)
        return
      case 'observed':
        say('warn', `"${event.type}" on ${sessionId} would precede the system prompt; written unchanged in observe mode`)
        return
      case 'dropped':
        say('warn', `dropped the oldest held write ("${event.type}") on ${sessionId}: the hold is bounded at ${event.maxHeld}`)
        dropped += 1
        return
      case 'doomed':
        doomed += 1
        say('warn', `${sessionId} is already unreadable: its first surface node is "${event.firstType}", not the system prompt`)
        return
      default:
        return
    }
  }

  const install = (session: unknown): void => {
    if (session === null || typeof session !== 'object') return
    if (guarded.has(session)) return
    const id = String((session as { id?: unknown }).id ?? 'unknown session')
    try {
      const installed = installGuard(session, {
        mode: settings.mode,
        maxHeld: settings.maxHeld,
        onEvent: event => onEvent(id, event),
      })
      if (installed.outcome !== 'patched' || installed.state === undefined) {
        if (installed.outcome !== 'not-a-session') say('warn', `${id} refused the append shadow (${installed.outcome})`)
        return
      }
      guarded.set(session, { state: installed.state, restore: installed.restore })
    } catch (error) {
      // Fail open: a session this plugin could not shadow is a session it does
      // not guard, never a session that cannot be created.
      say('warn', `could not shadow ${id}: ${String(error)}`)
    }
  }

  // `session/created` is announced inside the creation transaction, and the
  // shipped session refuses an append until it completes, so shadowing there
  // covers every row of every new session from its first one.
  const on = ctx.on.bind(ctx) as (event: string, handler: (payload: unknown) => void) => () => void
  const disposers: (() => void)[] = [
    on('session/created', payload => install(payload)),
    on('session/disposed', (payload) => {
      if (payload === null || typeof payload !== 'object') return
      const entry = guarded.get(payload)
      if (entry === undefined) return
      guarded.delete(payload)
      entry.restore()
    }),
  ]

  // A session that already exists when this row mounts — a hot reload, or a row
  // added to a running composition — hears no creation signal. Reach the store
  // when the composition supplies one.
  try {
    const store = (ctx as unknown as { get?: (name: string) => unknown }).get?.('sessions')
    const list = store !== null && typeof store === 'object'
      ? (store as { list?: () => readonly unknown[] }).list
      : undefined
    if (typeof list === 'function') {
      for (const session of list.call(store)) install(session)
    }
  } catch {
    // Optional catch-up only: a composition without a session store is not an
    // error, and `session/created` still covers every session created later.
  }

  const snapshot = (): Snapshot => {
    let held = 0
    let released = 0
    let refused = 0
    let observed = 0
    for (const entry of guarded.values()) {
      held += entry.state.held.length
      released += entry.state.counts.released
      refused += entry.state.counts.refused
      observed += entry.state.counts.observed
    }
    return {
      mode: settings.mode,
      sessionsGuarded: guarded.size,
      sessionsDoomed: doomed,
      held,
      released,
      refused,
      observed,
      dropped,
      blindSpots: BLIND_SPOTS,
    }
  }

  ctx.effect(() => (): void => {
    for (const entry of guarded.values()) entry.restore()
    guarded.clear()
    for (const dispose of disposers) dispose()
  }, 'surface-head-guard: append shadow')

  say('info', `mounted in ${settings.mode} mode (${guarded.size} session(s) already present)`)
  ctx.provide(SERVICE_NAME, { snapshot })
}

/** The shape a cordis loader entry loads. */
export default { name, inject, apply, defaultConfig }
