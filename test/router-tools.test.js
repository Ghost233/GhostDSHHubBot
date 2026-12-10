/**
 * L1 router tools (#74 P1-B): reply_source's execute returns router.replySource's full shape —
 * { outboxId, state, truncated } (router.js) — but the tool output schema declared only { outboxId, state }
 * with additionalProperties:false, so every call failed runtime output validation model-side ("value.truncated
 * is not a declared property") even though the reply WAS recorded. The model then misreported the reply as
 * undelivered (live: chief seq1559-1576). The schema must declare everything execute can return. RED first.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, readTurnInputs } from '../src/router-tools.js'

function fixture() {
  const registered = new Map()
  const restrictions = [], guards = [], events = new Map(), effects = []
  let personaText
  const hub = {
    config: { homeRepo: '/tmp/home-repo' },
    github: { precheckAll: async ({ repo }) => ({ reports: [{ repo }] }) },
    registry: {
      list: () => [],
      get: id => ({ id, kind: id === 'repo-a' ? 'repo' : 'workspace' }),
      findByCurrentSession: id => id === 'chief-fixture' ? { id: 'chief' } : undefined,
    },
    router: {
      routeToOwner: async () => ({ ownerId: 'chief' }),
      queryTasks: () => [],
      // router.js replySource shape: outboxId + state + truncated (truncation flag is ALWAYS present).
      replySource: async ({ text }) => ({ outboxId: 'out-stub', state: 'recorded', truncated: text.length > 100 }),
    },
  }
  const ctx = {
    reflect: { get: () => hub },
    tools: { register: tool => registered.set(tool.name, tool), restrict: filter => { restrictions.push(filter); return () => {} },
      guard: guard => { guards.push(guard); return () => {} } },
    systemPrompt: { section(section) { personaText = section.text } },
    on: (name, fn) => events.set(name, fn),
    effect: fn => effects.push(fn()),
  }
  apply(ctx)
  return { ctx, registered, hub, personaText, restrictions, guards, events, effects }
}

test('an existing L1 tool resolves the current Hub after its root plugin is replaced', async () => {
  const { ctx, registered, hub } = fixture()
  const replacement = { ...hub, registry: { ...hub.registry, list: () => [{ id: 'workspace-new', kind: 'workspace' }] } }
  hub.registry = { findByCurrentSession() { throw new Error('old database is closed') } }
  ctx.reflect.get = () => replacement
  const result = await registered.get('list_owners').execute({}, { agent: { id: 'chief-fixture' } })
  assert.deepEqual(result.owners.map(owner => owner.id), ['workspace-new'])
})

test('a native retry inherits an external turn while a fresh user instruction has its own scope', async () => {
  const message = (seq, kind, rpcId) => ({ seq, type: 'user/message', data: { source: { kind, rpcId } } })
  const events = [{ type: 'turn/start' }, message(2, 'user', 'hub-bot-workspace-update-fixture'), { type: 'turn/end' },
    { type: 'turn/start' }, message(5, 'retry', 'native-retry') ]
  const exec = { agent: { session: { seq: 5, readEvents: async () => events } } }
  assert.deepEqual((await readTurnInputs(exec, { inheritRetryOrigin: true })).map(input => input.source.rpcId),
    ['hub-bot-workspace-update-fixture', 'native-retry'])
  events.push({ type: 'turn/end' }, { type: 'turn/start' }, message(8, 'user', 'native-new-instruction'))
  exec.agent.session.seq = 8
  assert.deepEqual((await readTurnInputs(exec, { inheritRetryOrigin: true })).map(input => input.source.rpcId), ['native-new-instruction'])
})

test('native retry reads its own durable input before the restored lifecycle but never a fork ancestor', async () => {
  const user = (seq, rpcId) => ({ seq, type: 'user/message', data: { source: { kind: 'user', rpcId } } })
  const events = [user(4, 'inherited-user'), { seq: 6, type: 'turn/start' }, user(7, 'hub-bot-approved-original'),
    user(8, 'another-input-in-same-turn'),
    { seq: 9990, type: 'turn/start' }, { seq: 9991, type: 'user/message', data: { source: { kind: 'retry', rpcId: 'current-retry' } } }]
  const session = { seq: 9992, firstLifecycleSeq: 9989, inheritedEventCount: 5,
    readEvents: async (from, to) => events.filter(event => event.seq >= from && event.seq < to) }
  const exec = { agent: { session } }
  assert.deepEqual((await readTurnInputs(exec, { inheritRetryOrigin: true })).map(input => input.source.rpcId),
    ['hub-bot-approved-original', 'another-input-in-same-turn', 'current-retry'])
  assert.deepEqual((await readTurnInputs(exec)).map(input => input.source.rpcId), ['current-retry'])
  events.splice(2, 2)
  assert.deepEqual((await readTurnInputs(exec, { inheritRetryOrigin: true })).map(input => input.source.rpcId), ['current-retry'])
})

test('#74 P1-B: reply_source output schema declares every property execute returns (truncated included)', async () => {
  const { registered } = fixture()
  const tool = registered.get('reply_source')
  assert.ok(tool, 'reply_source is registered')
  await assert.rejects(tool.execute({ text: 'fixture' }, { agent: { id: 'unbound-replacement' } }), /current chief/)
  const declared = new Set(Object.keys(tool.output.schema.properties))
  assert.ok(declared.has('truncated'), 'router.replySource returns truncated — the output schema must declare it')

  for (const text of ['短答复', '长'.repeat(200)]) {
    const value = await tool.execute({ text }, { agent: { id: 'chief-fixture', session: { seq: 2,
      readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user' } } }] } } })
    for (const key of Object.keys(value)) {
      assert.ok(declared.has(key),
        'execute returns "' + key + '" but the output schema does not declare it (additionalProperties:false → every call errors model-side)')
    }
    for (const req of tool.output.schema.required ?? []) {
      assert.ok(req in value, 'required output property ' + req + ' present')
    }
  }
})

test('chief exposes routing for preconfigured owners, but no owner creation tool or instruction', () => {
  const { registered, personaText, restrictions, guards, events, effects } = fixture()
  assert.deepEqual([...registered.keys()].sort(), ['list_owners', 'query_tasks', 'reply_source', 'route_to_owner'])
  assert.ok(restrictions[0].deny.includes('im_send'), 'inherited IM tools are hidden from L1')
  assert.equal(guards[0]({ name: 'route_to_owner' }), undefined)
  assert.match(guards[0]({ name: 'unknown_future_tool' }), /only route/i)
  const agentRestrictions = []
  let lifted = false
  events.get('agent/created')({ agent: { ctx: { tools: { restrict: filter => { agentRestrictions.push(filter); return () => { lifted = true } } } } } })
  assert.deepEqual(agentRestrictions, [{ allow: ['list_owners', 'query_tasks', 'reply_source', 'route_to_owner'] }])
  effects[0]()
  assert.equal(lifted, true, 'the agent restriction is lifted when the router preset is disposed')
  assert.match(personaText, /手动.*配置/u)
})

test('an L1 Feishu turn cannot invent or borrow a trigger for a route or follow-up', async () => {
  const { registered, hub } = fixture()
  const current = { id: 'feishu-current', kind: 'feishu', source: { chatId: 'chat-a', openId: 'user-a' },
    authorization: { actor: 'user-a', source: 'feishu' }, intakeAttemptSessionId: 'chief-fixture', policy: { msgType: 'text' } }
  const older = { ...current, id: 'feishu-older' }
  hub.router.getTrigger = id => ({ [current.id]: current, [older.id]: older })[id]
  hub.router.getTicket = id => id === 'tsk-other' ? { id, triggerId: 'feishu-other', authorization: { actor: 'user-b', source: 'feishu' } } : undefined
  const tool = registered.get('route_to_owner')
  const exec = { agent: { id: 'chief-fixture', session: { seq: 2, firstLifecycleSeq: 0,
    readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'hub-bot-feishu-current' } } }] } } }
  await assert.rejects(tool.execute({ ownerId: 'workspace-a', message: 'work' }, exec), /trigger/i)
  await assert.rejects(tool.execute({ ownerId: 'workspace-a', message: 'work', triggerRef: 'feishu-older' }, exec), /trigger/i)
  await assert.rejects(tool.execute({ ownerId: 'workspace-a', message: 'continue', triggerRef: current.id, ticketId: 'tsk-other' }, exec), /authoriz|source/i)
  await assert.rejects(registered.get('reply_source').execute({ text: 'reply', triggerRef: older.id }, exec), /trigger/i)
  current.policy.msgType = 'forward'
  await assert.rejects(tool.execute({ ownerId: 'workspace-a', message: 'work', triggerRef: current.id }, exec), /external|forward/i)
  current.policy.msgType = 'text'
  assert.deepEqual(await tool.execute({ ownerId: 'workspace-a', message: 'work', triggerRef: current.id }, exec), { ownerId: 'chief' })
  await assert.rejects(tool.execute({ ownerId: 'repo-a', message: 'new work', triggerRef: current.id }, exec), /workspace|工作区/i)
  const native = { agent: { id: 'chief-fixture', session: { seq: 2, firstLifecycleSeq: 0,
    readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'native-user' } } }] } } }
  assert.deepEqual(await tool.execute({ ownerId: 'workspace-a', message: 'local work' }, native), { ownerId: 'chief' })
})

test('a cancelled or displaced chief cannot mutate after its turn log read completes', async () => {
  const { registered, hub } = fixture()
  const gate = Promise.withResolvers()
  const controller = new AbortController()
  const exec = { signal: controller.signal, agent: { id: 'chief-fixture', session: { seq: 2,
    readEvents: async () => { await gate.promise; return [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user' } } }] } } } }
  const creating = registered.get('route_to_owner').execute({ ownerId: 'repo-a', message: 'work' }, exec)
  controller.abort()
  gate.resolve()
  await assert.rejects(creating, /abort/i)

  const next = Promise.withResolvers()
  const displaced = { agent: { id: 'chief-fixture', session: { seq: 2,
    readEvents: async () => { await next.promise; return [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user' } } }] } } } }
  const pending = registered.get('route_to_owner').execute({ ownerId: 'repo-a', message: 'work' }, displaced)
  hub.registry.findByCurrentSession = () => undefined
  next.resolve()
  await assert.rejects(pending, /current chief/i)
})
