/**
 * The guard on its own: a session-shaped object, the wrapper in front of its
 * `append`, and the order the log ends up in.
 *
 * These cases exercise the seam the plugin installs. The proof that the resulting
 * log is *readable* is in `reader.spec.mjs`, which hands the events to the shipped
 * format reader; a passing case here only says the ordering is what the guard
 * claims.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DeferredWrite, SurfaceHeadRefused, installGuard } from '../lib/index.js'

/** A session with just the three members the guard reads, plus a real log. */
function fakeSession(id = 'session-1') {
  const log = []
  const nodes = []
  const commit = (type, data, opts) => {
    const event = { type, seq: log.length, time: 0, data }
    if (opts !== undefined) {
      event.surfaceOp = opts.surfaceOp
      if (opts.sourceEventSeqs !== undefined) event.sourceEventSeqs = opts.sourceEventSeqs
    }
    log.push(event)
    if (opts?.surfaceOp === 'append') nodes.push(event.seq)
    return event
  }
  const session = {
    id,
    log,
    nodes,
    get surface() {
      return { nodes }
    },
    eventAt(seq) {
      return log.find(event => event.seq === seq)
    },
    append(type, data, opts) {
      // The core's two overloads: one typed event, or a batch of `[type, data, opts]` members.
      if (Array.isArray(type)) return type.map(member => commit(member[0], member[1], member[2]))
      return commit(type, data, opts)
    },
  }
  return session
}

const quiet = { mode: 'defer', maxHeld: 100, onEvent: () => {} }
const user = { role: 'user', content: [{ type: 'text', text: 'injected reminder' }] }
const system = { role: 'system', content: [{ type: 'text', text: 'you are a harness' }] }

test('a user/message written before the head is held, then released after it', () => {
  const session = fakeSession()
  const installed = installGuard(session, quiet)
  assert.equal(installed.outcome, 'patched')

  const held = session.append('user/message', user, { surfaceOp: 'append' })
  assert.ok(held instanceof DeferredWrite, 'the caller gets a stand-in, not a logged event')
  assert.equal(held.deferred, true)
  assert.equal(held.seq, undefined, 'no sequence is fabricated for a row that does not exist yet')
  assert.equal(session.log.length, 0, 'nothing entered the log')

  const head = session.append('system/message', system, { surfaceOp: 'append' })
  assert.equal(head.type, 'system/message')
  assert.deepEqual(session.log.map(event => event.type), ['system/message', 'user/message'],
    'the head lands first and the held write follows it, in the caller order')
  assert.deepEqual(session.nodes, [0, 1])
  assert.equal(installed.state.counts.released, 1)
  assert.equal(installed.state.held.length, 0)
})

test('two held writes keep the order they were written in', () => {
  const session = fakeSession()
  installGuard(session, quiet)
  session.append('user/message', { ...user, n: 1 }, { surfaceOp: 'append' })
  session.append('user/message', { ...user, n: 2 }, { surfaceOp: 'append' })
  session.append('system/message', system, { surfaceOp: 'append' })

  assert.deepEqual(session.log.map(event => event.data.n ?? null), [null, 1, 2])
})

test('once the head exists, later writes pass straight through', () => {
  const session = fakeSession()
  installGuard(session, quiet)
  session.append('system/message', system, { surfaceOp: 'append' })
  const event = session.append('user/message', user, { surfaceOp: 'append' })
  assert.equal(event.seq, 1)
  assert.equal(session.log.length, 2)
})

test('a replacement write is not a head and is left alone', () => {
  const session = fakeSession()
  installGuard(session, quiet)
  session.append('system/message', system, { surfaceOp: 'append' })
  session.append('user/message', user, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } })
  assert.equal(session.log.length, 2)
})

test('a batch that carries its own system prompt commits whole', () => {
  const session = fakeSession()
  installGuard(session, quiet)
  const committed = session.append([
    ['system/message', system, { surfaceOp: 'append' }],
    ['user/message', user, { surfaceOp: 'append' }],
  ])
  assert.equal(Array.isArray(committed), true)
  assert.deepEqual(session.log.map(event => event.type), ['system/message', 'user/message'])
})

test('a batch with no head in it waits whole, and releases whole', () => {
  const session = fakeSession()
  const installed = installGuard(session, quiet)
  const held = session.append([
    ['user/message', user, { surfaceOp: 'append' }],
    ['turn/start', { turn: 1 }],
  ])
  assert.equal(held.length, 2)
  assert.ok(held.every(member => member instanceof DeferredWrite))
  assert.equal(session.log.length, 0)

  session.append('system/message', system, { surfaceOp: 'append' })
  assert.deepEqual(session.log.map(event => event.type), ['system/message', 'user/message', 'turn/start'])
  assert.equal(installed.state.counts.released, 2)
})

test('refuse mode throws at the call site and writes nothing', () => {
  const session = fakeSession()
  installGuard(session, { mode: 'refuse', maxHeld: 100, onEvent: () => {} })
  assert.throws(
    () => session.append('user/message', user, { surfaceOp: 'append' }),
    (error) => error instanceof SurfaceHeadRefused && /protected head/.test(error.message),
  )
  assert.equal(session.log.length, 0)
})

test('observe mode writes unchanged and only counts', () => {
  const session = fakeSession()
  const seen = []
  const installed = installGuard(session, {
    mode: 'observe',
    maxHeld: 100,
    onEvent: event => seen.push(event.kind),
  })
  session.append('user/message', user, { surfaceOp: 'append' })
  assert.equal(session.log.length, 1, 'the damage still happens in observe mode')
  assert.equal(installed.state.counts.observed, 1)
  assert.deepEqual(seen, ['observed'])
})

test('a session whose surface already precedes its head is reported, not held', () => {
  const session = fakeSession()
  session.append('user/message', user, { surfaceOp: 'append' })
  const seen = []
  const installed = installGuard(session, { mode: 'defer', maxHeld: 100, onEvent: event => seen.push(event) })
  assert.equal(installed.state.doomed, true)
  assert.deepEqual(seen.map(event => event.kind), ['doomed'])
  assert.equal(seen[0].firstType, 'user/message')

  // Holding later writes cannot make this log readable, so they are not held.
  session.append('user/message', { ...user, n: 2 }, { surfaceOp: 'append' })
  assert.equal(session.log.length, 2)
})

test('the hold is bounded and drops the oldest write', () => {
  const session = fakeSession()
  const seen = []
  const installed = installGuard(session, { mode: 'defer', maxHeld: 2, onEvent: event => seen.push(event) })
  for (const n of [1, 2, 3]) session.append('user/message', { ...user, n }, { surfaceOp: 'append' })
  assert.equal(installed.state.held.length, 2)
  assert.ok(seen.some(event => event.kind === 'dropped' && event.maxHeld === 2))

  session.append('system/message', system, { surfaceOp: 'append' })
  assert.deepEqual(session.log.map(event => event.data.n ?? null), [null, 2, 3], 'the oldest write is the one dropped')
})

test('a caller mutating its payload after the hold does not change what is logged', () => {
  const session = fakeSession()
  installGuard(session, quiet)
  const payload = { role: 'user', content: [{ type: 'text', text: 'first' }] }
  session.append('user/message', payload, { surfaceOp: 'append' })
  payload.content[0].text = 'rewritten after the call'
  session.append('system/message', system, { surfaceOp: 'append' })
  assert.equal(session.log[1].data.content[0].text, 'first')
})

test('an object that is not a session is reported, not patched', () => {
  assert.equal(installGuard({}, quiet).outcome, 'not-a-session')
  assert.equal(installGuard({ append: 'not a function' }, quiet).outcome, 'not-a-session')
})

test('a session that refuses the property write is reported, not broken', () => {
  const session = Object.freeze(fakeSession())
  assert.equal(installGuard(session, quiet).outcome, 'sealed')
})

test('restore puts the displaced method back', () => {
  const session = fakeSession()
  const before = session.append
  const installed = installGuard(session, quiet)
  assert.notEqual(session.append, before)
  installed.restore()
  assert.equal(session.append, before)
  assert.equal(Object.hasOwn(session, 'append'), true, 'an own property that existed before is restored as one')
})

test('two guards compose: removing the inner one leaves the outer one in charge', () => {
  const session = fakeSession()
  const first = installGuard(session, quiet)
  const second = installGuard(session, quiet)
  assert.equal(Object.hasOwn(session, 'append'), true)

  first.restore()
  assert.equal(second.state.counts.deferred, 0)
  session.append('system/message', system, { surfaceOp: 'append' })
  assert.equal(session.log.length, 1)

  second.restore()
  assert.equal(Object.hasOwn(session, 'append'), true)
})
