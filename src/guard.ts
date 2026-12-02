/**
 * Seam: `Session.append` is the durable log's single acceptance boundary.
 *
 * The readers that reopen a log require the first surface node to be the system
 * prompt. `packages/session/session-format-v3-to-v4/src/relationships.ts:126-128`
 * throws `system/message requires a protected first surface head` when a
 * `system/message` arrives over a surface that already holds nodes and never
 * registered a head, and `packages/session/session-format-v2-to-v3/src/validation.ts:43`
 * applies the same rule one generation earlier. `Session.append` itself does not
 * look at surface membership (`packages/core/session/src/index.ts:552-570`): it
 * validates the payload and the marker, so a write that pre-empts the head is
 * accepted now and makes the session unreadable later.
 *
 * The window is structural, not a race with a plugin author's care: the core
 * appends its system updates and only then the accepted user messages
 * (`packages/core/agent-loop/src/agent.ts:441-455`), and `agent/pre-step` runs
 * before that step body. Anything a plugin writes from `agent/pre-step` on a
 * session's first turn therefore lands ahead of the head that nobody has written
 * yet.
 *
 * `append` is a prototype method, so an own-property wrapper in front of it is
 * what a plugin can install without touching the class — the same seam
 * `@argszero/dsh-prompt-admission-guard` uses. This wrapper defers rather than
 * refuses by default: a reminder or a delegated brief a plugin injects is
 * usually valuable, and holding it until the head exists keeps it while making
 * the log readable again.
 *
 * @module
 */

/** The event types that can join the model-visible surface. */
export const SURFACE_TYPES: readonly string[] = [
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
]

const SURFACE = new Set(SURFACE_TYPES)

/** What one shadow installation produced. */
export type InstallOutcome = 'patched' | 'not-a-session' | 'sealed'

/** One write the guard is holding until a protected head exists. */
export interface HeldWrite {
  /** Event type exactly as the caller passed it. */
  readonly type: string
  /** Deep copy of the caller's payload, taken when the write was held. */
  readonly data: unknown
  /** Surface metadata exactly as the caller passed it. */
  readonly opts: unknown
}

/** What the guard observed for one session. */
export interface GuardState {
  /** Whether the session's first surface node is the system prompt. */
  headSeen: boolean
  /** Whether the session was already unreadable when the guard reached it. */
  readonly doomed: boolean
  /** Writes currently held, oldest first. */
  held: HeldWrite[]
  /** Running counts, for the operator and for the plugin's own tests. */
  readonly counts: {
    deferred: number
    released: number
    refused: number
    observed: number
    dropped: number
    passed: number
  }
}

/** Something worth telling the operator about. */
export type GuardEvent =
  | { readonly kind: 'deferred'; readonly type: string; readonly held: number }
  | { readonly kind: 'released'; readonly count: number }
  | { readonly kind: 'refused'; readonly type: string }
  | { readonly kind: 'observed'; readonly type: string }
  | { readonly kind: 'dropped'; readonly type: string; readonly maxHeld: number }
  | { readonly kind: 'doomed'; readonly firstType: string }

/** What the wrapper needs to know about the operator's choice. */
export interface GuardPolicy {
  readonly mode: 'defer' | 'refuse' | 'observe'
  readonly maxHeld: number
  readonly onEvent: (event: GuardEvent) => void
}

/** An installed wrapper, and how to remove it. */
export interface Installed {
  /** What happened. */
  readonly outcome: InstallOutcome
  /** Puts the displaced method back; a no-op unless `outcome` is `patched`. */
  readonly restore: () => void
  /** Per-session state; absent unless `outcome` is `patched`. */
  readonly state: GuardState | undefined
}

/** The refusal raised in `refuse` mode, before the row is written. */
export class SurfaceHeadRefused extends Error {
  constructor(readonly eventType: string) {
    super(
      `surface-head-guard: refusing "${eventType}" before the session's system prompt is logged. `
      + 'A surface node written ahead of the protected head makes the session unreadable when it is reopened. '
      + 'Queue the write yourself until the first system/message lands, or mount this plugin in `defer` mode to have it held for you.',
    )
    this.name = 'SurfaceHeadRefused'
  }
}

/**
 * What a deferred `append` returns in place of the logged event.
 *
 * The logged event carries a `seq` the log has not assigned yet, so this
 * stand-in deliberately has none: fabricating one would be a number no row
 * holds. A caller that stored the event and later reads `.seq` sees `undefined`
 * and can check `.deferred`. The write itself is never lost — it is released in
 * the caller's original order as soon as the head exists.
 */
export class DeferredWrite {
  /** Discriminator: this is not a logged event. */
  readonly deferred = true as const
  constructor(
    /** Event type the caller asked to append. */
    readonly type: string,
    /** The payload that will be appended, already copied. */
    readonly data: unknown,
  ) {}
}

/** The one method this module needs; nothing else about a session is touched. */
interface Appendable {
  append?: unknown
  surface?: { readonly nodes?: readonly number[] }
  eventAt?: (seq: number) => unknown
}

/** The shape of the method this module wraps. */
type AppendMethod = (this: unknown, type: unknown, data?: unknown, ...rest: unknown[]) => unknown

/** The wrappers installed on one session, oldest first. */
interface Chain {
  /** What the property held before this module's first wrapper, as it was found. */
  readonly base: unknown
  /** Whether that value was an own property; `false` means it came from the class. */
  readonly baseHadOwn: boolean
  /** Installed wrappers, oldest first. */
  readonly entries: { readonly wrapper: AppendMethod }[]
}

/** One chain per session, reachable from every wrapper's disposer. */
const chains = new WeakMap<object, Chain>()

/** One normalised member of an `append` call. */
interface Member {
  readonly type: unknown
  readonly data: unknown
  readonly opts: unknown
}

/** Read one `append` call into its members, for either overload. */
function membersOf(type: unknown, data: unknown, rest: readonly unknown[]): Member[] {
  if (!Array.isArray(type)) return [{ type, data, opts: rest[0] }]
  return type.map((input) => {
    if (!Array.isArray(input)) return { type: input, data: undefined, opts: undefined }
    return { type: input[0], data: input[1], opts: input[2] }
  })
}

/** Whether one member is a surface write that would take a node the head should own. */
function preemptsHead(member: Member): boolean {
  if (typeof member.type !== 'string') return false
  if (!SURFACE.has(member.type) || member.type === 'system/message') return false
  const opts = member.opts
  if (opts === null || typeof opts !== 'object') return false
  const op = (opts as { surfaceOp?: unknown }).surfaceOp
  return op === 'append'
}

/** Whether one member is a system prompt that will register the protected head. */
function isHeadWrite(member: Member): boolean {
  return member.type === 'system/message'
}

/** The type of the session's first surface node, or `none` when the surface is empty. */
function firstSurfaceType(session: Appendable): 'none' | 'system' | 'other' {
  const nodes = session.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return 'none'
  const seq = nodes[0] as number
  const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
  const type = (event as { type?: unknown } | undefined)?.type
  return type === 'system/message' ? 'system' : 'other'
}

/** A copy of one payload, so a caller mutating its object cannot change what is logged later. */
function copyPayload(value: unknown): unknown {
  if (value === undefined) return undefined
  try {
    return structuredClone(value)
  } catch {
    // The base append rejects what cannot be copied losslessly; keeping the
    // reference lets its own validation name the offending value at flush time.
    return value
  }
}

/**
 * Release every held write, in the order it was held.
 * @param self - the session the writes belong to.
 * @param original - the displaced `append`.
 * @param state - the session's state; its queue is emptied.
 * @param policy - reporting and the bound already applied at hold time.
 */
function releaseHeld(self: unknown, original: AppendMethod, state: GuardState, policy: GuardPolicy): void {
  if (state.held.length === 0) return
  const pending = state.held
  state.held = []
  for (const write of pending) {
    original.call(self, write.type, write.data, write.opts)
  }
  state.counts.released += pending.length
  policy.onEvent({ kind: 'released', count: pending.length })
}

/** Hold one write, bounded, reporting a drop when the bound is reached. */
function hold(state: GuardState, member: Member, policy: GuardPolicy): void {
  if (state.held.length >= policy.maxHeld) {
    const dropped = state.held.shift()
    state.counts.dropped += 1
    policy.onEvent({ kind: 'dropped', type: String(dropped?.type ?? member.type), maxHeld: policy.maxHeld })
  }
  state.held.push({ type: String(member.type), data: copyPayload(member.data), opts: member.opts })
  state.counts.deferred += 1
  policy.onEvent({ kind: 'deferred', type: String(member.type), held: state.held.length })
}

/** Put one wrapper into the chain, or report that the session refused it. */
function installOn(session: Appendable, policy: GuardPolicy): Installed {
  const target = session as object
  const found = (session as { append?: unknown }).append
  if (typeof found !== 'function') return { outcome: 'not-a-session', restore: () => {}, state: undefined }
  const original = found as AppendMethod

  const first = firstSurfaceType(session)
  const state: GuardState = {
    // A session whose surface already starts with something else can never be
    // repaired by holding writes: the head it needed was never written and the
    // reader will reject it whatever happens next. Stop guarding writes it will
    // not save, and say so once.
    headSeen: first !== 'none',
    doomed: first === 'other',
    held: [],
    counts: { deferred: 0, released: 0, refused: 0, observed: 0, dropped: 0, passed: 0 },
  }
  if (state.doomed) {
    const head = session.surface?.nodes?.[0]
    const event = typeof session.eventAt === 'function' && head !== undefined ? session.eventAt(head) : undefined
    policy.onEvent({ kind: 'doomed', firstType: String((event as { type?: unknown } | undefined)?.type ?? 'unknown') })
  }

  const wrapper: AppendMethod = function (this: unknown, type: unknown, data?: unknown, ...rest: unknown[]): unknown {
    const members = membersOf(type, data, rest)
    const head = members.some(isHeadWrite)
    const preempting = members.filter(preemptsHead)
    // A batch that carries its own system prompt fixes the ordering by itself.
    if (!head && preempting.length > 0 && !state.headSeen && !state.doomed) {
      if (policy.mode === 'refuse') {
        state.counts.refused += 1
        policy.onEvent({ kind: 'refused', type: String(preempting[0]?.type) })
        throw new SurfaceHeadRefused(String(preempting[0]?.type))
      }
      if (policy.mode === 'observe') {
        state.counts.observed += preempting.length
        policy.onEvent({ kind: 'observed', type: String(preempting[0]?.type) })
        return original.call(this, type, data, ...rest)
      }
      // The head cannot be written by this call, so the whole call waits.
      for (const member of members) hold(state, member, policy)
      const held = members.map(member => new DeferredWrite(String(member.type), copyPayload(member.data)))
      return Array.isArray(type) ? held : held[0]
    }
    const result = original.call(this, type, data, ...rest)
    if (head) {
      state.headSeen = true
      releaseHeld(this, original, state, policy)
    } else {
      state.counts.passed += members.length
    }
    return result
  }

  let chain = chains.get(target)
  if (chain === undefined) {
    chain = {
      base: found,
      baseHadOwn: Object.hasOwn(target, 'append'),
      entries: [],
    }
    chains.set(target, chain)
  }
  const entry = { wrapper }
  chain.entries.push(entry)
  try {
    Object.defineProperty(target, 'append', {
      value: wrapper,
      configurable: true,
      writable: true,
      enumerable: false,
    })
  } catch {
    chain.entries.splice(chain.entries.indexOf(entry), 1)
    if (chain.entries.length === 0) chains.delete(target)
    return { outcome: 'sealed', restore: () => {}, state: undefined }
  }

  const restore = (): void => {
    const current = chains.get(target)
    if (current === undefined) return
    const index = current.entries.indexOf(entry)
    if (index < 0) return
    current.entries.splice(index, 1)
    const top = current.entries.at(-1)
    if (top !== undefined) {
      // Another guard still owns the property: put its wrapper back on top
      // instead of the value this one happened to find at install time.
      Object.defineProperty(target, 'append', {
        value: top.wrapper,
        configurable: true,
        writable: true,
        enumerable: false,
      })
      return
    }
    chains.delete(target)
    if (current.baseHadOwn) {
      Object.defineProperty(target, 'append', {
        value: current.base,
        configurable: true,
        writable: true,
        enumerable: false,
      })
      return
    }
    delete (target as { append?: unknown }).append
  }
  return { outcome: 'patched', restore, state }
}

/**
 * Shadow one session's `append`.
 * @param session - the session to guard.
 * @param policy - mode, bound and reporting.
 * @returns what happened, how to undo it, and the state the guard keeps.
 */
export function installGuard(session: Appendable, policy: GuardPolicy): Installed {
  return installOn(session, policy)
}
