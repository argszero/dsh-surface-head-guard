# @argszero/dsh-surface-head-guard

Keeps a session's first surface node its system prompt, so the session still opens tomorrow.

A plugin that writes a `user/message` from `agent/pre-step` on a session's first turn writes it
before the core has logged that step's `system/message`. The write is accepted, the turn runs
normally, and nothing looks wrong — until the session is opened again. The reader wants the first
surface node to be the system prompt and throws
`system/message requires a protected first surface head` instead. There is no repair path: the log
is not truncated or corrupt, its narrative order is simply impossible, so every later open fails
the same way.

This plugin shadows `Session.append` on each session and holds such a write until the head exists,
then releases it immediately after in the caller's original order. The message is kept, and the log
stays readable.

Answers [discussion #14760](https://github.com/deepseek-ai/deepseek-harness/discussions/14760).

## Install

```sh
dsh plugin add github:argszero/dsh-surface-head-guard#v0.1.0
```

The package is not on npm yet, so this repository is the distribution channel: the tag carries the
built `lib/`, the bundle patch and this file. It declares `dsh.bundle.patch`, so `dsh plugin add`
mounts it; a bare `npm install` does not. To mount it by hand, add the row from
[`cordis.patch.yml`](./cordis.patch.yml) to your composition.

## Modes

| `mode` | what happens to a write that would precede the system prompt |
|---|---|
| `defer` (default) | it is held and released right after the step's system prompt lands |
| `refuse` | the append throws at its own call site, so the plugin that wrote it learns the ordering |
| `observe` | it is written unchanged and only counted — mount this first on a deployment whose behaviour you do not want to change yet |

| key | default | meaning |
|---|---|---|
| `mode` | `defer` | see above |
| `maxHeld` | `100` | most writes held per session before the oldest is dropped |
| `report` | `true` | log each hold, release, refusal and every session already broken |

## What it does and does not do

It prevents new damage. It does not repair a session that is already unreadable — the reader
rejects that log before this plugin can reach a session for it.

A deferred write returns a `DeferredWrite` stand-in rather than the logged event, because the log
has not assigned the event a sequence yet. A caller that stored the returned event sees
`deferred: true` and no `seq`; the write itself is never lost. The full list of limits is exported
as `BLIND_SPOTS` and is visible at runtime through the `surfaceHeadGuard` service's `snapshot()`.

## Where the seam is

`Session.append` is the durable log's single acceptance boundary. It validates the payload and the
marker but never asks whether the event would become the session's first surface node, so a write
that pre-empts the head is accepted now and makes the session unreadable later. The core logs its
own system updates and only then the accepted user messages, and `agent/pre-step` runs before that
step body — which is exactly the window a plugin writing from `agent/pre-step` lands in.

`append` is a prototype method, so an own-property wrapper in front of it is what a plugin can
install without touching the class. The displaced method is restored when this row unloads, and
sessions are shadowed when `session/created` announces them, with a catch-up read of the session
store for a row mounted into a running composition.

## Tests

```sh
npm test
```

The suite drives a session-shaped double and hands the rows it produces to the shipped
`@deepseek-ai/dsh-session-format-v2-to-v3` reader, so the assertion that matters is the reader's
own verdict rather than this plugin's opinion:

- unguarded, a `user/message` written ahead of the head produces a log the reader refuses with
  `system/message requires a protected first surface head`;
- guarded in `defer` mode, the same writes produce a log the reader accepts, with the held message
  present and in order;
- a session that already has the right head passes through unchanged;
- a session whose `append` cannot be shadowed is left alone rather than broken.

## License

MIT
