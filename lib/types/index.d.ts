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
import type { Context } from '@deepseek-ai/cordis';
import { type Config } from './config.ts';
import type { Settings } from './config.ts';
export * from './config.ts';
export * from './guard.ts';
/** Cordis plugin name used by loader diagnostics. */
export declare const name = "surface-head-guard";
/**
 * No service is a hard requirement: the seam is the Session each
 * `session/created` announces, and a composition with no session yet still
 * mounts — it simply has nothing to shadow until one exists.
 */
export declare const inject: readonly string[];
/** The Cordis name this plugin's registry is provided under. */
export declare const SERVICE_NAME = "surfaceHeadGuard";
/** The properties this plugin is honest about not having. */
export declare const BLIND_SPOTS: readonly string[];
/** The view this plugin provides under {@link SERVICE_NAME}. */
export interface Snapshot {
    /** The resolved mode. */
    readonly mode: Settings['mode'];
    /** Sessions currently shadowed. */
    readonly sessionsGuarded: number;
    /** Sessions whose first surface node was already not the system prompt. */
    readonly sessionsDoomed: number;
    /** Writes held right now, across every session. */
    readonly held: number;
    /** Writes released so far, across every session. */
    readonly released: number;
    /** Writes refused so far, across every session. */
    readonly refused: number;
    /** Writes written unchanged in observe mode. */
    readonly observed: number;
    /** Writes dropped because one session's hold reached its bound. */
    readonly dropped: number;
    /** The properties this plugin does not have, stated where an operator will read it. */
    readonly blindSpots: readonly string[];
}
/**
 * Mount the guard.
 * @param ctx - the Cordis context this row runs in.
 * @param config - the operator's configuration; defaults apply when absent.
 */
export declare function apply(ctx: Context, config?: Config): void;
/** The shape a cordis loader entry loads. */
declare const _default: {
    name: string;
    inject: readonly string[];
    apply: typeof apply;
    defaultConfig: Required<Config>;
};
export default _default;
//# sourceMappingURL=index.d.ts.map