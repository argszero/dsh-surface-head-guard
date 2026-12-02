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
export const SURFACE_TYPES = [
    'system/message',
    'developer/message',
    'user/message',
    'assistant/message',
    'tool/result',
];
const SURFACE = new Set(SURFACE_TYPES);
/** The refusal raised in `refuse` mode, before the row is written. */
export class SurfaceHeadRefused extends Error {
    eventType;
    constructor(eventType) {
        super(`surface-head-guard: refusing "${eventType}" before the session's system prompt is logged. `
            + 'A surface node written ahead of the protected head makes the session unreadable when it is reopened. '
            + 'Queue the write yourself until the first system/message lands, or mount this plugin in `defer` mode to have it held for you.');
        this.eventType = eventType;
        this.name = 'SurfaceHeadRefused';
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
    type;
    data;
    /** Discriminator: this is not a logged event. */
    deferred = true;
    constructor(
    /** Event type the caller asked to append. */
    type, 
    /** The payload that will be appended, already copied. */
    data) {
        this.type = type;
        this.data = data;
    }
}
/** One chain per session, reachable from every wrapper's disposer. */
const chains = new WeakMap();
/** Read one `append` call into its members, for either overload. */
function membersOf(type, data, rest) {
    if (!Array.isArray(type))
        return [{ type, data, opts: rest[0] }];
    return type.map((input) => {
        if (!Array.isArray(input))
            return { type: input, data: undefined, opts: undefined };
        return { type: input[0], data: input[1], opts: input[2] };
    });
}
/** Whether one member is a surface write that would take a node the head should own. */
function preemptsHead(member) {
    if (typeof member.type !== 'string')
        return false;
    if (!SURFACE.has(member.type) || member.type === 'system/message')
        return false;
    const opts = member.opts;
    if (opts === null || typeof opts !== 'object')
        return false;
    const op = opts.surfaceOp;
    return op === 'append';
}
/** Whether one member is a system prompt that will register the protected head. */
function isHeadWrite(member) {
    return member.type === 'system/message';
}
/** The type of the session's first surface node, or `none` when the surface is empty. */
function firstSurfaceType(session) {
    const nodes = session.surface?.nodes;
    if (!Array.isArray(nodes) || nodes.length === 0)
        return 'none';
    const seq = nodes[0];
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
    const type = event?.type;
    return type === 'system/message' ? 'system' : 'other';
}
/** A copy of one payload, so a caller mutating its object cannot change what is logged later. */
function copyPayload(value) {
    if (value === undefined)
        return undefined;
    try {
        return structuredClone(value);
    }
    catch {
        // The base append rejects what cannot be copied losslessly; keeping the
        // reference lets its own validation name the offending value at flush time.
        return value;
    }
}
/**
 * Release every held write, in the order it was held.
 * @param self - the session the writes belong to.
 * @param original - the displaced `append`.
 * @param state - the session's state; its queue is emptied.
 * @param policy - reporting and the bound already applied at hold time.
 */
function releaseHeld(self, original, state, policy) {
    if (state.held.length === 0)
        return;
    const pending = state.held;
    state.held = [];
    for (const write of pending) {
        original.call(self, write.type, write.data, write.opts);
    }
    state.counts.released += pending.length;
    policy.onEvent({ kind: 'released', count: pending.length });
}
/** Hold one write, bounded, reporting a drop when the bound is reached. */
function hold(state, member, policy) {
    if (state.held.length >= policy.maxHeld) {
        const dropped = state.held.shift();
        state.counts.dropped += 1;
        policy.onEvent({ kind: 'dropped', type: String(dropped?.type ?? member.type), maxHeld: policy.maxHeld });
    }
    state.held.push({ type: String(member.type), data: copyPayload(member.data), opts: member.opts });
    state.counts.deferred += 1;
    policy.onEvent({ kind: 'deferred', type: String(member.type), held: state.held.length });
}
/** Put one wrapper into the chain, or report that the session refused it. */
function installOn(session, policy) {
    const target = session;
    const found = session.append;
    if (typeof found !== 'function')
        return { outcome: 'not-a-session', restore: () => { }, state: undefined };
    const original = found;
    const first = firstSurfaceType(session);
    const state = {
        // A session whose surface already starts with something else can never be
        // repaired by holding writes: the head it needed was never written and the
        // reader will reject it whatever happens next. Stop guarding writes it will
        // not save, and say so once.
        headSeen: first !== 'none',
        doomed: first === 'other',
        held: [],
        counts: { deferred: 0, released: 0, refused: 0, observed: 0, dropped: 0, passed: 0 },
    };
    if (state.doomed) {
        const head = session.surface?.nodes?.[0];
        const event = typeof session.eventAt === 'function' && head !== undefined ? session.eventAt(head) : undefined;
        policy.onEvent({ kind: 'doomed', firstType: String(event?.type ?? 'unknown') });
    }
    const wrapper = function (type, data, ...rest) {
        const members = membersOf(type, data, rest);
        const head = members.some(isHeadWrite);
        const preempting = members.filter(preemptsHead);
        // A batch that carries its own system prompt fixes the ordering by itself.
        if (!head && preempting.length > 0 && !state.headSeen && !state.doomed) {
            if (policy.mode === 'refuse') {
                state.counts.refused += 1;
                policy.onEvent({ kind: 'refused', type: String(preempting[0]?.type) });
                throw new SurfaceHeadRefused(String(preempting[0]?.type));
            }
            if (policy.mode === 'observe') {
                state.counts.observed += preempting.length;
                policy.onEvent({ kind: 'observed', type: String(preempting[0]?.type) });
                return original.call(this, type, data, ...rest);
            }
            // The head cannot be written by this call, so the whole call waits.
            for (const member of members)
                hold(state, member, policy);
            const held = members.map(member => new DeferredWrite(String(member.type), copyPayload(member.data)));
            return Array.isArray(type) ? held : held[0];
        }
        const result = original.call(this, type, data, ...rest);
        if (head) {
            state.headSeen = true;
            releaseHeld(this, original, state, policy);
        }
        else {
            state.counts.passed += members.length;
        }
        return result;
    };
    let chain = chains.get(target);
    if (chain === undefined) {
        chain = {
            base: found,
            baseHadOwn: Object.hasOwn(target, 'append'),
            entries: [],
        };
        chains.set(target, chain);
    }
    const entry = { wrapper };
    chain.entries.push(entry);
    try {
        Object.defineProperty(target, 'append', {
            value: wrapper,
            configurable: true,
            writable: true,
            enumerable: false,
        });
    }
    catch {
        chain.entries.splice(chain.entries.indexOf(entry), 1);
        if (chain.entries.length === 0)
            chains.delete(target);
        return { outcome: 'sealed', restore: () => { }, state: undefined };
    }
    const restore = () => {
        const current = chains.get(target);
        if (current === undefined)
            return;
        const index = current.entries.indexOf(entry);
        if (index < 0)
            return;
        current.entries.splice(index, 1);
        const top = current.entries.at(-1);
        if (top !== undefined) {
            // Another guard still owns the property: put its wrapper back on top
            // instead of the value this one happened to find at install time.
            Object.defineProperty(target, 'append', {
                value: top.wrapper,
                configurable: true,
                writable: true,
                enumerable: false,
            });
            return;
        }
        chains.delete(target);
        if (current.baseHadOwn) {
            Object.defineProperty(target, 'append', {
                value: current.base,
                configurable: true,
                writable: true,
                enumerable: false,
            });
            return;
        }
        delete target.append;
    };
    return { outcome: 'patched', restore, state };
}
/**
 * Shadow one session's `append`.
 * @param session - the session to guard.
 * @param policy - mode, bound and reporting.
 * @returns what happened, how to undo it, and the state the guard keeps.
 */
export function installGuard(session, policy) {
    return installOn(session, policy);
}
