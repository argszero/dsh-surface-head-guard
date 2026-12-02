/**
 * The claim this plugin makes, checked by the reader that makes it matter.
 *
 * `restoreReleasedV3Artifact` is the shipped reader for the generation whose logs
 * fail with `system/message requires a protected first surface head`. The two
 * artifacts below are the same conversation in the same order except for one
 * thing: whether the plugin's `user/message` was written before the system prompt
 * or after it. The reader is the judge, so a passing case here is the reader's
 * verdict and not this plugin's opinion.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { restoreReleasedV3Artifact } from '@deepseek-ai/dsh-session-format-v2-to-v3'

const header = {
  version: 3,
  id: 'session-surface-head',
  createdAt: 1_700_000_000_000,
  cwd: '/tmp',
  isSeeded: false,
  delegationDepth: 0,
}

const turnStart = { type: 'turn/start', time: 1, data: { turn: 1 } }
const stepStart = { type: 'step/start', time: 1, data: { turn: 1, step: 1 } }

const systemMessage = {
  type: 'system/message',
  time: 2,
  data: {
    turn: 1,
    step: 1,
    message: {
      id: 'system-1',
      role: 'system',
      source: { kind: 'plugin', plugin: 'agent-loop' },
      content: [{ type: 'text', text: 'you are a harness' }],
    },
  },
  surfaceOp: 'append',
}

/** What a plugin writing from `agent/pre-step` appends: a user message, before the head exists. */
const injectedUser = {
  type: 'user/message',
  time: 3,
  data: {
    id: 'user-1',
    role: 'user',
    source: { kind: 'plugin', plugin: 'some-reminder-plugin' },
    content: [{ type: 'text', text: 'remember to cite the file' }],
  },
  surfaceOp: 'append',
}

/** The user's own message, for the healthy conversation. */
const realUser = {
  ...injectedUser,
  data: { ...injectedUser.data, id: 'user-2', source: { kind: 'user' } },
}

/** Assign the sequence the log would have given each row. */
const artifactOf = rows => ({
  header,
  inheritedEventCount: 0,
  events: rows.map((row, seq) => ({ ...row, seq })),
})

const none = new Set()

test('the reader rejects a log whose first surface node is not the system prompt', () => {
  const artifact = artifactOf([turnStart, stepStart, injectedUser, systemMessage])
  assert.throws(
    () => restoreReleasedV3Artifact(artifact, none),
    (error) => /protected first surface head/.test(error.message),
    'this is the failure a plugin writing from agent/pre-step produces, days later',
  )
})

test('the reader accepts the same conversation once the system prompt comes first', () => {
  const artifact = artifactOf([turnStart, stepStart, systemMessage, injectedUser])
  const restored = restoreReleasedV3Artifact(artifact, none)
  assert.deepEqual(restored.events.map(event => event.type),
    ['turn/start', 'step/start', 'system/message', 'user/message'],
    'the held write is present, in the caller order, right after the head')
})

test('a conversation the user started is unaffected by the ordering rule', () => {
  const artifact = artifactOf([turnStart, stepStart, systemMessage, realUser])
  const restored = restoreReleasedV3Artifact(artifact, none)
  assert.equal(restored.events.length, 4)
})
