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
export declare const SURFACE_TYPES: readonly string[];
/** What one shadow installation produced. */
export type InstallOutcome = 'patched' | 'not-a-session' | 'sealed';
/** One write the guard is holding until a protected head exists. */
export interface HeldWrite {
    /** Event type exactly as the caller passed it. */
    readonly type: string;
    /** Deep copy of the caller's payload, taken when the write was held. */
    readonly data: unknown;
    /** Surface metadata exactly as the caller passed it. */
    readonly opts: unknown;
}
/** What the guard observed for one session. */
export interface GuardState {
    /** Whether the session's first surface node is the system prompt. */
    headSeen: boolean;
    /** Whether the session was already unreadable when the guard reached it. */
    readonly doomed: boolean;
    /** Writes currently held, oldest first. */
    held: HeldWrite[];
    /** Running counts, for the operator and for the plugin's own tests. */
    readonly counts: {
        deferred: number;
        released: number;
        refused: number;
        observed: number;
        dropped: number;
        passed: number;
    };
}
/** Something worth telling the operator about. */
export type GuardEvent = {
    readonly kind: 'deferred';
    readonly type: string;
    readonly held: number;
} | {
    readonly kind: 'released';
    readonly count: number;
} | {
    readonly kind: 'refused';
    readonly type: string;
} | {
    readonly kind: 'observed';
    readonly type: string;
} | {
    readonly kind: 'dropped';
    readonly type: string;
    readonly maxHeld: number;
} | {
    readonly kind: 'doomed';
    readonly firstType: string;
};
/** What the wrapper needs to know about the operator's choice. */
export interface GuardPolicy {
    readonly mode: 'defer' | 'refuse' | 'observe';
    readonly maxHeld: number;
    readonly onEvent: (event: GuardEvent) => void;
}
/** An installed wrapper, and how to remove it. */
export interface Installed {
    /** What happened. */
    readonly outcome: InstallOutcome;
    /** Puts the displaced method back; a no-op unless `outcome` is `patched`. */
    readonly restore: () => void;
    /** Per-session state; absent unless `outcome` is `patched`. */
    readonly state: GuardState | undefined;
}
/** The refusal raised in `refuse` mode, before the row is written. */
export declare class SurfaceHeadRefused extends Error {
    readonly eventType: string;
    constructor(eventType: string);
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
export declare class DeferredWrite {
    /** Event type the caller asked to append. */
    readonly type: string;
    /** The payload that will be appended, already copied. */
    readonly data: unknown;
    /** Discriminator: this is not a logged event. */
    readonly deferred: true;
    constructor(
    /** Event type the caller asked to append. */
    type: string, 
    /** The payload that will be appended, already copied. */
    data: unknown);
}
/** The one method this module needs; nothing else about a session is touched. */
interface Appendable {
    append?: unknown;
    surface?: {
        readonly nodes?: readonly number[];
    };
    eventAt?: (seq: number) => unknown;
}
/**
 * Shadow one session's `append`.
 * @param session - the session to guard.
 * @param policy - mode, bound and reporting.
 * @returns what happened, how to undo it, and the state the guard keeps.
 */
export declare function installGuard(session: Appendable, policy: GuardPolicy): Installed;
export {};
//# sourceMappingURL=guard.d.ts.map