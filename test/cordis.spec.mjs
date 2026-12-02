/**
 * Mounted the way a profile mounts it: a real Cordis context, a plugin row, and
 * the `session/created` announcement the plugin subscribes to.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import plugin, { BLIND_SPOTS, SERVICE_NAME } from '../lib/index.js'

const user = { role: 'user', content: [{ type: 'text', text: 'reminder' }] }
const system = { role: 'system', content: [{ type: 'text', text: 'you are a harness' }] }

function fakeSession(id) {
  const log = []
  const nodes = []
  const commit = (type, data, opts) => {
    const event = { type, seq: log.length, time: 0, data }
    if (opts !== undefined) event.surfaceOp = opts.surfaceOp
    log.push(event)
    if (opts?.surfaceOp === 'append') nodes.push(event.seq)
    return event
  }
  return {
    id,
    log,
    get surface() {
      return { nodes }
    },
    eventAt: seq => log.find(event => event.seq === seq),
    append(type, data, opts) {
      if (Array.isArray(type)) return type.map(member => commit(member[0], member[1], member[2]))
      return commit(type, data, opts)
    },
  }
}

test('a session announced after mount is guarded, and a gone one is released', async () => {
  const ctx = new Context()
  const fiber = await ctx.plugin(plugin, { report: false })
  const session = fakeSession('session-a')

  ctx.emit('session/created', session)
  const held = session.append('user/message', user, { surfaceOp: 'append' })
  assert.equal(held.deferred, true)
  assert.equal(session.log.length, 0, 'the write waits for the head')

  const service = ctx.get(SERVICE_NAME)
  assert.equal(service.snapshot().sessionsGuarded, 1)
  assert.equal(service.snapshot().held, 1)
  assert.equal(service.snapshot().mode, 'defer')
  assert.equal(service.snapshot().blindSpots.length, BLIND_SPOTS.length)

  session.append('system/message', system, { surfaceOp: 'append' })
  assert.deepEqual(session.log.map(event => event.type), ['system/message', 'user/message'])
  assert.equal(service.snapshot().released, 1)

  const patched = session.append
  ctx.emit('session/disposed', session)
  assert.equal(service.snapshot().sessionsGuarded, 0)
  assert.notEqual(session.append, patched, 'the displaced method is put back')

  await fiber.dispose()
})

test('a session whose append cannot be shadowed is left alone, not broken', async () => {
  const ctx = new Context()
  const fiber = await ctx.plugin(plugin, { report: false })
  const sealed = Object.freeze(fakeSession('session-sealed'))

  assert.doesNotThrow(() => ctx.emit('session/created', sealed))
  const service = ctx.get(SERVICE_NAME)
  assert.equal(service.snapshot().sessionsGuarded, 0, 'a session it cannot guard is simply not guarded')

  const works = sealed.append('user/message', user, { surfaceOp: 'append' })
  assert.equal(works.seq, 0, 'the session still works exactly as it did before the row mounted')

  await fiber.dispose()
})

test('unloading the row restores every session it guarded', async () => {
  const ctx = new Context()
  const fiber = await ctx.plugin(plugin, { report: false })
  const session = fakeSession('session-b')
  const original = session.append
  ctx.emit('session/created', session)
  assert.notEqual(session.append, original, 'the announced session is shadowed')

  await fiber.dispose()
  assert.equal(session.append, original, 'the displaced method is back, by identity')
  const event = session.append('user/message', user, { surfaceOp: 'append' })
  assert.equal(event.seq, 0, 'and it writes directly again')
})

test('a configuration the guard cannot honour never reaches a session', async () => {
  const ctx = new Context()
  await assert.rejects(
    async () => { await ctx.plugin(plugin, { mode: 'sometimes' }) },
    /mode must be one of/,
    'a typo fails at mount rather than on the first write',
  )
  assert.equal(ctx.get(SERVICE_NAME), undefined)
})
