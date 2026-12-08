import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { Context as PackageContext } from '@deepseek-ai/cordis'
import { runtimeRequire } from '../scripts/test-runtime.mjs'
import * as plugin from '../src/index.js'
import { GitHubSource, realGit } from '../src/github.js'
import { handleOfficialImMessage, deliverOfficialImReplies } from '../src/official-im.js'
import { installNativeSteer } from '../src/native-steer.js'
import { retryOutboxRows } from '../src/outbox.js'

const contexts = [['package Cordis', PackageContext]]
if (process.env.DSH_TEST_RUNTIME_ROOT) {
  const { Context } = await import(runtimeRequire.resolve('@deepseek-ai/cordis'))
  contexts.push(['installed DSH Cordis', Context])
}

test('the actual Cordis schema preserves omitted versus explicitly empty Feishu workspace bindings', () => {
  const profile = { stateDir: '/tmp/hub-fixture', homeRepo: '/tmp/scratch', feishu: { enabled: true, imSourceId: 'official-fixture' } }
  assert.equal(Object.hasOwn(plugin.Config(profile).feishu, 'workspaceBindings'), false)
  assert.deepEqual(plugin.Config({ ...profile, feishu: { ...profile.feishu, workspaceBindings: [] } }).feishu.workspaceBindings, [])
})

for (const [label, Context] of contexts) {
  for (const managementEnabled of [true, false]) {
    test(label + ': Hub Bot mounts and releases its services (management API ' + (managementEnabled ? 'on' : 'off') + ')', async t => {
      const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-startup-'))
      const root = new Context()
      let routeRegistered = false
      // S06 显式停止: record what the Sessions port forwards to sessionController.cancel.
      const cancelRequests = [], promptRequests = []
      root.provide('sessionController', {
        cancel: async request => { cancelRequests.push(request); return { sessionId: request.sessionId } },
        prompt: async request => { promptRequests.push(request); return { accepted: true } },
      })
      root.provide('sessionPersistence', { flush: async () => {} })
      root.provide('webServer', {
        host: '127.0.0.1',
        port: 3199,
        register() {
          routeRegistered = true
          return () => { routeRegistered = false }
        },
      })

      const mounted = root.plugin(plugin, {
        homeRepo,
        stateDir: join(homeRepo, 'state'),
        workspaces: { enabled: false },
        ...(managementEnabled && { devApi: { token: 'startup-test-token' } }),
      })
      t.after(async () => {
        await mounted.dispose()
        await rm(homeRepo, { recursive: true, force: true })
      })

      await mounted
      const hub = root.reflect.get('hubBot', false)
      const settings = root.reflect.get('hubBotSettings', false)
      assert.equal(hub?.registry.get('chief')?.role, 'chief')
      assert.equal((await settings.overview()).owners[0]?.id, 'chief')
      assert.equal(routeRegistered, managementEnabled)
      // S06 显式停止: the Sessions port exposes cancel and forwards the installed DSH shape { sessionId }
      // unchanged (no invented fields, no widening — authorization stays in the router).
      assert.equal(typeof hub.sessions.cancel, 'function', 'the Sessions port carries cancel for explicit stops')
      await hub.sessions.cancel({ sessionId: 'session-s06-cancel' })
      assert.deepEqual(cancelRequests, [{ sessionId: 'session-s06-cancel' }], 'cancel 原样透传 { sessionId }，不发明字段')
      await hub.sessions.prompt({ sessionId: 'session-worker', requestId: 'steer-fixture', mode: 'steer', text: '继续' })
      assert.equal(promptRequests[0].mode, 'steer')

      await mounted.dispose()
      assert.ok(!root.reflect.get('hubBot', false), 'the root service must be withdrawn')
      assert.equal(hub.store.closed, true)
      assert.equal(routeRegistered, false)
    })
  }
}

test('official IM mode does not read or connect the legacy Feishu binding', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-official-startup-'))
  const root = new PackageContext()
  let credentialReads = 0
  root.provide('sessionController', {})
  root.provide('sessionPersistence', {})
  root.provide('credentials', { async readRecord() { credentialReads++; return undefined } })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false },
    feishu: { enabled: true, imSourceId: 'im-connector:fixture' } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await setImmediate()
  assert.equal(credentialReads, 0)
  const settings = root.reflect.get('hubBotSettings', false)
  const status = (await settings.read()).feishu.status
  assert.equal(status.transport, 'dsh-im')
  assert.equal(status.credentialState, 'missing')
  await assert.rejects(settings.startFeishuRegister(), /官方 IM.*Bots/)
  assert.equal(credentialReads, 0)
})

test('native workspace Stop fences the public open turn and reads only its durable ending', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-native-stop-'))
  const root = new PackageContext()
  const sessionId = 'session-a', workRequestId = 'fixture-work', startedAt = 1740000000000
  const events = [
    { seq: 0, time: startedAt, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user', rpcId: 'queued' } }] } },
    { seq: 2, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 3, type: 'user/message', data: { source: { kind: 'user', rpcId: workRequestId } } },
  ]
  let boundary = { openTurnStartSeq: 0, lastTurn: 1 }
  const session = { id: sessionId, inheritedEventCount: 0, get seq() { return events.length },
    readEvents: async (offset, end) => events.slice(offset, end) }
  const agent = { session, status: 'running' }, cancels = []
  root.provide('agents', { get: id => id === sessionId ? agent : undefined, turnBoundaryOf: () => boundary })
  root.provide('sessionController', { cancel: request => { cancels.push(request); return { accepted: true } } })
  root.provide('sessionPersistence', {
    async flush() {},
    async open(id) {
      assert.equal(id, sessionId)
      return { id, inheritedEventCount: 0, async read(offset, count) { return { events: events.slice(offset, offset + count) } },
        async close() {} }
    },
  })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  const { sessions } = root.reflect.get('hubBot', false)
  const request = { sessionId, workRequestId, requestedAt: startedAt + 1 }
  assert.equal(await sessions.captureActiveTurn({ ...request, workRequestId: 'queued' }), undefined)
  assert.equal(await sessions.captureActiveTurn({ ...request, requestedAt: startedAt - 1 }), undefined)
  const target = { ...request, ...await sessions.captureActiveTurn(request) }
  assert.deepEqual({ startSeq: target.startSeq, turn: target.turn, startedAt: target.startedAt }, { startSeq: 0, turn: 1, startedAt })
  assert.equal(await sessions.readActiveTurnEnd(target), undefined)
  events.push({ seq: 4, type: 'step/end', data: { turn: 1, step: 1 } })
  assert.deepEqual(sessions.cancelActiveTurn({ ...target, isCurrent: () => true }), { accepted: true })
  events.push({ seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    { seq: 6, type: 'turn/start', data: { turn: 2 } })
  boundary = { openTurnStartSeq: 6, lastTurn: 2 }
  assert.deepEqual(sessions.cancelActiveTurn({ ...target, isCurrent: () => true }), { accepted: false })
  assert.deepEqual(cancels, [{ sessionId }])
  assert.deepEqual(await sessions.readActiveTurnEnd(target), { seq: 5, reason: 'aborted', cause: 'user' })
  const steer = { ...target, requestId: 'distinct-steer', step: 2, text: '原指令' }
  assert.deepEqual(await sessions.readActiveSteer(steer), { seq: 5, status: 'missed', step: 2 })
  const source = { kind: 'im', form: 'relay' }
  const payload = { id: steer.requestId, role: 'user', source, content: [{ type: 'text', text: steer.text }] }
  events.splice(5, 2, { seq: 5, type: 'step/start', data: { turn: 1, step: 2 } },
    { seq: 6, type: 'user/message', data: payload }, { seq: 7, type: 'assistant/attempt', data: { turn: 1, step: 2 } })
  assert.equal(await sessions.readActiveSteer(steer), undefined, 'durable input and an attempted call are not consumption evidence')
  events.push({ seq: 8, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } },
    { seq: 9, type: 'turn/start', data: { turn: 2 } }, { seq: 10, type: 'assistant/message', data: { turn: 2, step: 2 } })
  assert.deepEqual(await sessions.readActiveSteer(steer), { seq: 8, status: 'unconfirmed', step: 2 })
  events[7] = { seq: 7, type: 'assistant/message', data: { turn: 1, step: 2, stream: [] } }
  assert.deepEqual(await sessions.readActiveSteer(steer), { seq: 8, status: 'unconfirmed', step: 2 })
  events[7].data.stream = [{ type: 'text-chunks', time0: startedAt + 10, index: 0, dt: [], texts: ['原生回复'] }]
  assert.deepEqual(await sessions.readActiveSteer(steer), { seq: 7, status: 'consumed', step: 2 })
})

test('the native Steer hook binds raw text to one proposal, requires a response, and drops replacement or retry input', async () => {
  const root = new PackageContext()
  const makeAgent = id => {
    const nextStep = [], nextTurn = [{ id: 'ordinary-' + id, role: 'user', source: { kind: 'user' }, content: [] }]
    const remove = id => {
      for (const queue of [nextStep, nextTurn]) {
        const index = queue.findIndex(message => message.id === id)
        if (index !== -1) return Boolean(queue.splice(index, 1).length)
      }
      return false
    }
    return { session: { id }, inbox: { nextStep, nextTurn, remove }, inject(message) { nextStep.push(message) } }
  }
  const a = makeAgent('native-a'), b = makeAgent('native-b')
  const live = new Map([[a.session.id, { agent: a, startSeq: 9, turn: 2 }], [b.session.id, { agent: b, startSeq: 3, turn: 1 }]])
  const port = installNativeSteer(root, { agents: { get: id => live.get(id)?.agent }, activeTurnOf: id => live.get(id) })
  const signalA = new AbortController().signal, signalB = new AbortController().signal
  const propose = async (agent, turn, step, signal) => root.waterfall('agent/pre-step', { agent, turn, step, signal },
    async () => ({ kind: 'enter', messages: agent.inbox.nextStep.splice(0) }))
  const stream = (agent, signal, messages) => root.waterfall('llm/stream', { sessionId: agent.session.id, signal, messages },
    async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'fixture response' }
    })
  await propose(a, 2, 1, signalA)
  const first = stream(a, signalA, [])
  assert.equal((await first.next()).value.type, 'block-start')
  const evidence = [], text = '\t原指令\r\n  '
  const send = (requestId, step) => port.steerActiveTurn({ ...live.get(a.session.id), sessionId: a.session.id, requestId,
    step, text, isCurrent: () => true, recordConsumption: value => evidence.push(value) })
  assert.deepEqual(send('exact-steer', 2), { accepted: true })
  assert.deepEqual(a.inbox.nextStep.map(message => [message.source.kind, message.content]), [['runtime-context', []]])
  assert.deepEqual((await propose(b, 1, 2, signalB)).messages, [])
  const target = await propose(a, 2, 2, signalA)
  assert.deepEqual(target.messages, [{ id: 'exact-steer', role: 'user', source: { kind: 'im', form: 'relay' }, content: [{ type: 'text', text }] }])
  assert.deepEqual(send('late-during-preparation', 2), { accepted: false })
  const actual = stream(a, signalA, target.messages)
  assert.equal((await actual.next()).value.type, 'block-start')
  assert.deepEqual(evidence, [])
  assert.equal((await actual.next()).value.type, 'text-delta')
  assert.deepEqual(evidence, [{ status: 'consumed', step: 2 }])
  assert.deepEqual(a.inbox.nextTurn.map(message => message.id), ['ordinary-native-a'])
  assert.deepEqual(send('blocked-by-retry', 3), { accepted: true })
  await stream(a, signalA, target.messages).next()
  assert.deepEqual((await propose(a, 2, 3, signalA)).messages, [])
  await stream(a, signalA, []).next()
  assert.deepEqual(send('end-before-proposal', 4), { accepted: true })
  // An interrupted claim returned by DSH can temporarily be in its next-turn list.
  a.inbox.nextTurn.unshift(a.inbox.nextStep.shift())
  root.emit('session/event', a.session, { type: 'turn/end', data: { turn: 2 } })
  live.set(a.session.id, { agent: a, startSeq: 19, turn: 3 })
  await setImmediate()
  assert.deepEqual(a.inbox.nextTurn.map(message => message.id), ['ordinary-native-a'])
  assert.deepEqual((await propose(a, 3, 1, new AbortController().signal)).messages, [])
  assert.deepEqual(evidence, [{ status: 'consumed', step: 2 }])
})

test('authenticated settings bind a DSH workspace only to selected Home Repo repositories', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-workspace-settings-'))
  await writeFile(join(homeRepo, 'AGENTS.md'), '# Home Repo\n\n## 仓库地图\n\n| 仓库 | 路径 | 说明 |\n| --- | --- | --- |\n| Alpha | ./Alpha | test |\n| Beta | ./Beta | test |\n\n## 规范\n')
  const root = new PackageContext()
  const creates = []
  const nativeSessions = new Map()
  root.provide('sessionController', {
    async create(request) {
      creates.push(request)
      nativeSessions.set(request.sessionId, { header: { cwd: join(homeRepo, 'workspace-a'), agentPreset: request.agentPreset } })
      return { sessionId: request.sessionId, agentPreset: request.agentPreset }
    },
  })
  root.provide('sessionPersistence', { async flush() {}, async stat(id) { return nativeSessions.get(id) ?? null } })
  root.provide('workspaceRegistry', { list: () => [
    { id: 'ws-a', title: 'Workspace A', path: join(homeRepo, 'workspace-a'), sessionIds: [...nativeSessions.keys()] },
    { id: 'ws-b', title: 'Workspace B', path: join(homeRepo, 'workspace-b'), sessionIds: [] },
    { id: 'ws-chief', title: 'Chief', path: join(homeRepo, '.hub-bot/chief'), sessionIds: [] },
  ] })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  const settings = root.reflect.get('hubBotSettings', false)
  const catalog = await settings.workspaceCatalog()
  assert.deepEqual(catalog.repositories.map(item => item.name), ['Alpha', 'Beta'])
  assert.ok(!catalog.workspaces.some(item => item.workspaceId === 'ws-chief'))
  const owner = await settings.configureWorkspace({ workspaceId: 'ws-a', repositories: ['Alpha', 'Beta'] })
  assert.equal(owner.workspaceId, 'ws-a')
  assert.equal(owner.status, 'created')
  assert.ok(owner.sessionId)
  assert.deepEqual(creates, [{ workspaceId: 'ws-a', sessionId: owner.sessionId, agentPreset: 'hub-bot-owner' }])
  assert.equal((await settings.configureWorkspace({ workspaceId: 'ws-a', repositories: ['Alpha', 'Beta'] })).sessionId, owner.sessionId)
  assert.equal(creates.length, 1)
  assert.equal((await settings.listOwners()).find(item => item.id === 'chief').sessionId, null)
  assert.deepEqual(owner.repositories.map(item => item.cwd), [join(homeRepo, 'Alpha'), join(homeRepo, 'Beta')])
  assert.ok((await settings.listOwners()).some(item => item.id === owner.id && item.repositories.length === 2))
  await assert.rejects(settings.configureWorkspace({ workspaceId: 'ws-a', repositories: ['../outside'] }), /repository|仓库/i)
  await assert.rejects(settings.configureWorkspace({ workspaceId: 'ws-missing', repositories: ['Alpha'] }), /workspace|工作区/i)
  await assert.rejects(settings.configureWorkspace({ workspaceId: 'ws-b', repositories: ['Beta'] }), /workspace|工作区/i)
  await assert.rejects(settings.configureWorkspace({ workspaceId: 'ws-chief', repositories: [] }), /workspace|工作区/i)
  await assert.rejects(settings.update({ workspaces: { chiefWorkspaceId: 'ws-a' } }), /工作区/)
})

test('official IM refuses a chief bound to an L2 preset and retries only after explicit correction', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-chief-preset-'))
  const root = new PackageContext()
  const prompts = [], creates = [], cancels = []
  let projectionReady = false
  let projectionGate, projectionEntered
  const source = { id: 'fixture-chief-source', bot: 'lark:chief-fixture', users: ['ou-owner'], chats: ['oc-chief'] }
  const im = { sources: { get: id => id === source.id ? source : undefined }, status: () => ({ bots: [] }) }
  root.provide('im', im)
  root.provide('sessionController', {
    async projections({ sessionId }) {
      if (sessionId === 'unknown-chief' && !projectionReady) return { kind: 'migration-required' }
      if (sessionId === 'race-chief' && projectionGate) { projectionEntered.resolve(); await projectionGate.promise }
      return { kind: 'sequenced', values: { agentPreset: sessionId === 'wrong-chief' ? 'hub-bot-owner' : 'hub-bot-router' } }
    },
    async prompt(request) { prompts.push(request); return { accepted: true } },
    async cancel(request) { cancels.push(request); return { accepted: true } },
    async create(request) { creates.push(request); return { sessionId: 'unexpected-created' } },
  })
  root.provide('sessionPersistence', { async flush() {} })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const config = { enabled: true, imSourceId: source.id }
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false }, feishu: config })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await setImmediate()
  const hub = root.reflect.get('hubBot', false)
  hub.registry.bindSession('chief', 'wrong-chief')
  const message = { key: source.bot + '|om-chief-role', chat: { key: source.bot + '|oc-chief', ref: { id: 'oc-chief', type: 'direct' } },
    sender: { id: 'ou-owner' }, addressed: true, text: '独立测试',
    content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: '独立测试' }, children: [] }] } }
  await handleOfficialImMessage({ event: { source, message, bot: { id: source.bot } }, config, im, router: hub.router,
    next: async () => ({ kind: 'ignored' }) })
  await hub.router.tick()
  const trigger = hub.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
    .find(row => row.source?.imMessageKey === message.key)
  const inbox = hub.router.listOutbox().find(row => row.kind === 'inbox' && row.triggerId === trigger.id)
  assert.deepEqual(prompts, [], 'the L2 session must never be prompted as L1')
  assert.deepEqual(creates, [], 'a wrong preset must not silently create or rebind a session')
  assert.equal(hub.registry.get('chief').sessionId, 'wrong-chief')
  assert.equal(trigger.injectedAt, null)
  assert.equal(trigger.intakeAttemptSessionId, undefined, 'a preset check happens before host admission')
  assert.equal(inbox.state, 'failed')
  assert.match(inbox.lastError, /preset|角色/i)
  assert.ok(hub.router.listOutbox().some(row => row.kind === 'system-problem'))
  assert.ok(hub.router.listOutbox().some(row => row.kind === 'reply' && row.triggerId === trigger.id && /负责人|会话/.test(row.body)))
  const stopMessage = { ...message, key: source.bot + '|om-chief-stop-wrong', text: '停止',
    content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: '停止' }, children: [] }] } }
  await handleOfficialImMessage({ event: { source, message: stopMessage, bot: { id: source.bot } }, config, im, router: hub.router,
    next: async () => ({ kind: 'ignored' }) })
  assert.deepEqual(cancels, [], 'a chief stop must not cancel an L2 session')
  const stopTrigger = hub.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
    .find(row => row.source?.imMessageKey === stopMessage.key)
  assert.ok(hub.router.listOutbox().some(row => row.kind === 'reply' && row.triggerId === stopTrigger.id && /未停止/.test(row.body)))
  hub.registry.bindSession('chief', 'correct-chief')
  assert.equal(retryOutboxRows(hub.store, [inbox.id]), 1)
  await hub.router.tick()
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 'correct-chief')
  assert.equal(prompts[0].requestId, inbox.requestId)
  assert.equal(hub.router.getTrigger(trigger.id).injectedSessionId, 'correct-chief')
  const correctStop = { ...stopMessage, key: source.bot + '|om-chief-stop-correct' }
  await handleOfficialImMessage({ event: { source, message: correctStop, bot: { id: source.bot } }, config, im, router: hub.router,
    next: async () => ({ kind: 'ignored' }) })
  assert.deepEqual(cancels, [{ sessionId: 'correct-chief' }])

  projectionGate = Promise.withResolvers()
  projectionEntered = Promise.withResolvers()
  hub.registry.bindSession('chief', 'race-chief')
  const raceStop = { ...stopMessage, key: source.bot + '|om-chief-stop-race' }
  const pendingStop = handleOfficialImMessage({ event: { source, message: raceStop, bot: { id: source.bot } }, config, im, router: hub.router,
    next: async () => ({ kind: 'ignored' }) })
  await projectionEntered.promise
  hub.registry.bindSession('chief', 'correct-chief')
  projectionGate.resolve()
  await pendingStop
  assert.deepEqual(cancels, [{ sessionId: 'correct-chief' }], 'a binding changed during verification must not be stopped')

  hub.registry.bindSession('chief', 'unknown-chief')
  const unknownMessage = { ...message, key: source.bot + '|om-chief-unknown' }
  await handleOfficialImMessage({ event: { source, message: unknownMessage, bot: { id: source.bot } }, config, im, router: hub.router,
    next: async () => ({ kind: 'ignored' }) })
  await hub.router.tick()
  const unknownTrigger = hub.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
    .find(row => row.source?.imMessageKey === unknownMessage.key)
  const unknownInbox = hub.router.listOutbox().find(row => row.kind === 'inbox' && row.triggerId === unknownTrigger.id)
  assert.equal(prompts.length, 1, 'an unverifiable current projection must fail closed')
  assert.equal(unknownInbox.state, 'failed')
  assert.equal(unknownTrigger.intakeAttemptSessionId, undefined)
  const unknownStop = { ...stopMessage, key: source.bot + '|om-chief-stop-unknown' }
  await handleOfficialImMessage({ event: { source, message: unknownStop, bot: { id: source.bot } }, config, im, router: hub.router,
    next: async () => ({ kind: 'ignored' }) })
  assert.deepEqual(cancels, [{ sessionId: 'correct-chief' }], 'an unverifiable preset must not be stopped')
  projectionReady = true
  assert.equal(retryOutboxRows(hub.store, [unknownInbox.id]), 1)
  await hub.router.tick()
  assert.equal(prompts.length, 2)
  assert.equal(prompts[1].sessionId, 'unknown-chief')
  assert.equal(prompts[1].requestId, unknownInbox.requestId)
})

test('enabled GitHub schedules read-only checks without automatic comments or work', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-github-startup-'))
  const root = new PackageContext()
  const checked = Promise.withResolvers()
  let activePolls = 0, sends = 0
  t.mock.method(GitHubSource.prototype, 'watchedRepos', async () => [{ repo: 'fixture/repo' }])
  t.mock.method(GitHubSource.prototype, 'precheckRepo', async () => { checked.resolve(); return {} })
  t.mock.method(GitHubSource.prototype, 'pollRepo', async () => { activePolls++; return {} })
  t.mock.method(GitHubSource.prototype, 'deliverReplies', async () => { sends++; return {} })
  root.provide('sessionController', {})
  root.provide('sessionPersistence', {})
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false },
    github: { enabled: true } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await checked.promise
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(activePolls, 0)
  assert.equal(sends, 0)
})

test('GitHub prechecks and explicitly enabled guarded intake are scheduled separately', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-github-split-'))
  const root = new PackageContext()
  const intake = Promise.withResolvers()
  let checks = 0, polls = 0, sends = 0
  t.mock.method(GitHubSource.prototype, 'watchedRepos', async () => [{ repo: 'fixture/repo' }])
  t.mock.method(GitHubSource.prototype, 'precheckRepo', async () => { checks++; return {} })
  t.mock.method(GitHubSource.prototype, 'pollRepo', async function () {
    assert.equal(this.guarded, true)
    polls++; intake.resolve(); return { triggered: 0 }
  })
  t.mock.method(GitHubSource.prototype, 'deliverReplies', async () => { sends++; return {} })
  root.provide('sessionController', {})
  root.provide('sessionPersistence', {})
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false },
    github: { enabled: true, intakeEnabled: true } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await intake.promise
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(checks, 1)
  assert.equal(polls, 1)
  assert.equal(sends, 0)
})

test('one stalled repository does not stop another repository scheduled cycle', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-github-independent-'))
  const root = new PackageContext(), gate = Promise.withResolvers(), first = Promise.withResolvers()
  const counts = { Alpha: 0, Beta: 0 }
  t.mock.method(GitHubSource.prototype, 'watchedRepos', async () => [{ repo: 'fixture/Alpha' }, { repo: 'fixture/Beta' }])
  t.mock.method(GitHubSource.prototype, 'precheckRepo', async ({ repo }) => {
    const name = repo.split('/')[1]
    counts[name]++
    if (name === 'Alpha') await gate.promise
    else if (counts.Beta === 1) first.resolve()
    return {}
  })
  t.mock.method(GitHubSource.prototype, 'pollRepo', async () => ({}))
  root.provide('sessionController', {})
  root.provide('sessionPersistence', {})
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false },
    github: { enabled: true, intakeEnabled: true, intervalMs: 30000 } })
  t.after(async () => { gate.resolve(); await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await first.promise
  await setImmediate()
  t.mock.timers.tick(30000)
  await setImmediate()
  assert.equal(counts.Alpha, 1)
  assert.equal(counts.Beta, 2)
})

test('a GitHub discovery finishing during plugin disposal cannot start new repository jobs', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-github-dispose-'))
  const root = new PackageContext(), started = Promise.withResolvers(), discovery = Promise.withResolvers(), disposing = Promise.withResolvers()
  let discoveries = 0, checks = 0
  t.mock.method(GitHubSource.prototype, 'watchedRepos', async () => {
    if (++discoveries === 1) { started.resolve(); await discovery.promise }
    return [{ repo: 'fixture/repo' }]
  })
  t.mock.method(GitHubSource.prototype, 'precheckRepo', async () => { checks++; return {} })
  root.provide('sessionController', {})
  root.provide('sessionPersistence', {})
  root.provide('webServer', { host: '127.0.0.1', port: 3199, register: () => () => disposing.promise })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false },
    devApi: { token: 'dispose-fixture' }, github: { enabled: true } })
  t.after(async () => { discovery.resolve(); disposing.resolve(); await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await started.promise
  const stopped = mounted.dispose()
  await setImmediate()
  discovery.resolve()
  await setImmediate()
  await setImmediate()
  disposing.resolve()
  await stopped
  assert.equal(checks, 0)
})

test('manual GitHub precheck and intake use distinct authenticated routes', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-github-routes-'))
  const root = new PackageContext()
  let route, checks = 0, polls = 0
  t.mock.method(GitHubSource.prototype, 'precheckAll', async ({ repo } = {}) => { checks++; return { reports: [{ repo }] } })
  t.mock.method(GitHubSource.prototype, 'pollWatchedRepo', async function (repo) {
    assert.equal(this.guarded, true)
    polls++; return repo === 'fixture/repo' ? { triggered: 1 } : null
  })
  t.mock.method(GitHubSource.prototype, 'pollAll', async () => ({ triggered: 0 }))
  root.provide('sessionController', {})
  root.provide('sessionPersistence', {})
  root.provide('webServer', { host: '127.0.0.1', port: 3199, register(entry) { route = entry.handler; return () => {} } })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false },
    github: { enabled: true, intakeEnabled: true }, devApi: { token: 'fixture-github-token' } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await setImmediate()
  checks = 0
  async function request(path, body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    Object.assign(req, { url: '/hub-bot/api/github/' + path, method: 'POST',
      headers: { host: '127.0.0.1:3199', 'x-hub-bot-token': 'fixture-github-token' } })
    let status, value
    await route(req, { writeHead(code) { status = code }, end(payload) { value = JSON.parse(payload) } })
    return { status, value }
  }
  assert.deepEqual((await request('precheck', { repo: 'fixture/repo' })).value, { reports: [{ repo: 'fixture/repo' }] })
  assert.equal(checks, 1)
  assert.equal(polls, 0)
  assert.deepEqual((await request('poll', { repo: 'fixture/repo' })).value, { triggered: 1 })
  assert.equal(checks, 1)
  assert.equal(polls, 1)
  assert.equal((await request('poll', { repo: 'fixture/missing' })).status, 404)
})

test('Feishu registration acknowledgement and asynchronous write failure are separately observable', { timeout: 3000 }, async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-registration-'))
  const controller = new PackageContext()
  const writing = Promise.withResolvers()
  const releaseWrite = Promise.withResolvers()
  const fixtureSecret = 'synthetic-only-s04-sdk-secret'
  const source = new URL('../src/feishu.js', import.meta.url).href
  const sdk = 'data:text/javascript,' + encodeURIComponent('export const registerApp = async () => (' + JSON.stringify({ client_id: 'fixture-bot', client_secret: fixtureSecret }) + ')')
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === '@larksuiteoapi/node-sdk' && context.parentURL === source) return { url: sdk, shortCircuit: true }
    return nextResolve(specifier, context)
  } })
  let route
  let installed
  t.after(async () => {
    releaseWrite.resolve()
    await installed?.dispose()
    hooks.deregister()
    await rm(homeRepo, { recursive: true, force: true })
  })
  controller.provide('sessionController', {})
  controller.provide('sessionPersistence', {})
  controller.provide('credentials', {
    async readRecord() { return undefined },
    async modifyRecord(key) {
      assert.equal(key, 'hub-bot/feishu')
      writing.resolve()
      await releaseWrite.promise
      throw new Error('mock provider rejected ' + fixtureSecret)
    },
  })
  controller.provide('webServer', { host: '127.0.0.1', port: 3199, register(entry) {
    route = entry.handler
    return () => { route = undefined }
  } })
  installed = controller.plugin(plugin, {
    homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false },
    feishu: { enabled: true }, devApi: { token: 'fixture-registration-token' },
  })
  await installed
  const settings = controller.reflect.get('hubBotSettings', false)
  async function request(path, method) {
    let code, body
    await route({ url: '/hub-bot/api/feishu/' + path, method, headers: { host: '127.0.0.1:3199', 'x-hub-bot-token': 'fixture-registration-token' } }, {
      writeHead(status) { code = status },
      end(value) { body = JSON.parse(value) },
    })
    return { code, body }
  }
  const acknowledgement = await request('register', 'POST')
  assert.equal(acknowledgement.code, 202)
  assert.equal(acknowledgement.body.registration, 'pending')
  await writing.promise
  const pending = (await request('status', 'GET')).body
  assert.equal(pending.registration, 'pending')
  assert.equal(pending.credentialState, 'missing')
  releaseWrite.resolve()
  await setImmediate()
  const failed = (await request('status', 'GET')).body
  assert.equal(failed.registration, 'failed')
  assert.equal(failed.credentialState, 'missing')
  assert.equal(failed.bot, undefined)
  assert.match(failed.registrationError, /无法保存宿主凭据记录/)
  assert.doesNotMatch(JSON.stringify(failed), new RegExp(fixtureSecret))
  assert.deepEqual(JSON.parse(JSON.stringify((await settings.read()).feishu.status)), failed)
})

test('only a complete own-session history can rule out an in-flight prompt receipt', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-prompt-receipts-'))
  const Context = contexts.at(-1)[1]
  const root = new Context()
  const sessionId = 'session-receipt-fixture'
  const release = Promise.withResolvers()
  const message = request => ({ source: { kind: 'user', rpcId: request } })
  const events = [
    { seq: 0, type: 'user/message', data: message('inherited') },
    { seq: 1, type: 'agent/inbox/spliced', data: { inserted: [message('admitted')] } },
    { seq: 2, type: 'user/message', data: { ...message('continued'), source: { kind: 'retry', rpcId: 'continued' } } },
  ]
  const reads = []
  let reportCount = events.length
  let closes = 0
  let flushError = false
  root.provide('sessionController', { async prompt() { return release.promise } })
  root.provide('sessionPersistence', {
    async flush() { if (flushError) throw new Error('Fixture persistence failure') },
    async stat() { return { eventCount: reportCount } },
    async open(id, access) {
      assert.equal(id, sessionId)
      assert.equal(access, 'read')
      return { id, inheritedEventCount: 1,
        async read(offset, count) { reads.push(offset); return { events: events.slice(offset, offset + count) } },
        async close() { closes++ },
      }
    },
  })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false } })
  t.after(async () => { release.resolve({ accepted: true }); await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  const hub = root.reflect.get('hubBot', false)
  const receipt = requestId => hub.sessions.hasPromptReceipt({ sessionId, requestId })
  assert.equal(await receipt('admitted'), true)
  assert.equal(await receipt('continued'), true)
  assert.equal(await receipt('inherited'), false)
  assert.deepEqual(reads, [1, 1, 1])
  assert.equal(closes, 3)
  reportCount += 100
  assert.equal(await receipt('incomplete'), undefined)
  reportCount = events.length
  const pending = hub.sessions.prompt({ sessionId, requestId: 'still-in-flight', text: 'fixture' })
  assert.equal(await receipt('still-in-flight'), undefined)
  assert.equal(reads.length, 4)
  release.resolve({ accepted: true })
  await pending
  assert.equal(await receipt('still-in-flight'), false)
  flushError = true
  assert.equal(await receipt('unflushed'), undefined)
  assert.equal(reads.length, 5)
})

test('a steer is consumed only after its user message appears inside a model step', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-steer-step-'))
  const Context = contexts.at(-1)[1], root = new Context(), sessionId = 'session-steer-fixture'
  const input = rpcId => ({ source: { kind: 'user', rpcId } })
  const events = [
    { seq: 0, type: 'turn/start' },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [input('steer-1')] } },
  ]
  let reported = events.length
  root.provide('sessionController', {})
  root.provide('sessionPersistence', {
    async flush() {},
    async stat() { return { eventCount: reported } },
    async open(id) { return { id, inheritedEventCount: 0,
      async read(offset, count) { return { events: events.slice(offset, offset + count) } }, async close() {} } },
  })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  const { sessions } = root.reflect.get('hubBot', false)
  const consumed = requestId => sessions.hasSteerConsumed({ sessionId, requestId })
  assert.equal(await consumed('steer-1'), false, 'an inbox splice proves admission, not model-step consumption')
  events.push({ seq: 3, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 4, type: 'step/start', data: { turn: 1, step: 2 } },
    { seq: 5, type: 'user/message', data: input('steer-1') })
  reported = events.length
  assert.equal(await consumed('steer-1'), true)
  assert.equal(await consumed('other-steer'), false)
  reported += 5
  assert.equal(await consumed('missing'), undefined, 'an incomplete history cannot prove absence')
})

test('GitHub stop removes only its queued IDs or stops its still-current turn', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-exact-stop-host-'))
  const Context = contexts.at(-1)[1]
  const root = new Context()
  const sessionId = 'exact-background-worker'
  const managed = 'hub-bot-fixture-request'
  const removals = [], cancelled = []
  const queue = [{ id: 'original-queue-item', rpcId: managed }, { id: 'unrelated-queue-item', rpcId: 'unrelated' }]
  let events = []
  let running = false, stale = false
  let reads = 0
  root.provide('sessionController', {
    async state(address) {
      assert.deepEqual(address, { sessionId })
      const cursor = (events.at(-1)?.seq ?? -1) + (stale && reads++ % 3 === 2 ? 1 : 0)
      return { running, queue: [...queue], cursor }
    },
    async updateQueue(request) {
      removals.push(request)
      queue.splice(queue.findIndex(item => item.id === request.itemId), 1)
      return { accepted: true }
    },
    async cancel(request) { cancelled.push(request); return { accepted: true } },
  })
  root.provide('sessionPersistence', {
    async flush() {},
    async open(id, access) {
      assert.equal(access, 'read')
      return { id, inheritedEventCount: 0, async close() {}, async read(offset, count) { return { events: events.slice(offset, offset + count) } } }
    },
  })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  const { sessions } = root.reflect.get('hubBot', false)
  const stop = (isCurrent = () => true) => sessions.stopBackgroundWork({ sessionId, requestIds: [managed], isCurrent })
  const active = () => sessions.hasActiveBackgroundWork({ sessionId, requestIds: [managed] })
  assert.equal(await active(), true, 'a queued task input is still outstanding')
  assert.deepEqual(await stop(), { status: 'cancelled' })
  assert.deepEqual(removals, [{ sessionId, itemId: 'original-queue-item', action: { kind: 'remove' } }])
  assert.deepEqual(queue.map(item => item.id), ['unrelated-queue-item'])
  assert.deepEqual(cancelled, [])
  assert.equal(await active(), false, 'an unrelated queue item does not keep this task running')
  running = true
  const input = rpcId => ({ seq: 1, type: 'user/message', data: { source: { kind: 'user', rpcId } } })
  events = [{ seq: 0, type: 'turn/start' }, input('unrelated')]
  assert.equal(await active(), false, 'an unrelated running turn does not keep this task running')
  assert.deepEqual(await stop(), { status: 'skipped' })
  assert.deepEqual(cancelled, [])
  events = [{ seq: 0, type: 'turn/start' }, input(managed)]
  assert.equal(await active(), true, 'the managed turn is still running')
  assert.deepEqual(await stop(() => false), { status: 'skipped' })
  stale = true
  assert.deepEqual(await stop(), { status: 'skipped' })
  assert.deepEqual(cancelled, [])
  stale = false
  assert.deepEqual(await stop(), { status: 'cancelled' })
  assert.deepEqual(cancelled, [{ sessionId }])
  events.push(...Array.from({ length: 1024 }, (_, index) => ({ seq: index + 2, type: 'step/start' })))
  assert.deepEqual(await stop(), { status: 'cancelled' })
  assert.deepEqual(cancelled, [{ sessionId }, { sessionId }])
  events[1] = input('unrelated')
  events.push({ ...input(managed), seq: events.length })
  assert.equal(await active(), true, 'a mixed turn still contains the managed task')
  assert.deepEqual(await stop(), { status: 'skipped' })
  assert.deepEqual(cancelled, [{ sessionId }, { sessionId }])
  events = [{ seq: 0, type: 'turn/start' }, { ...input(managed), seq: 2 }]
  assert.equal(await active(), undefined, 'an incomplete event history cannot establish completion')
})

test('a stop waits for an in-flight worker admission before removing its exact input', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-stop-admission-'))
  const Context = contexts.at(-1)[1], root = new Context()
  const started = Promise.withResolvers(), release = Promise.withResolvers(), queue = []
  root.provide('sessionController', {
    async prompt({ requestId }) { started.resolve(); await release.promise; queue.push({ id: 'pending-worker', rpcId: requestId }); return { accepted: true } },
    async state() { return { running: false, queue: [...queue], cursor: 0 } },
    async updateQueue({ itemId }) { queue.splice(queue.findIndex(item => item.id === itemId), 1); return { accepted: true } },
  })
  root.provide('sessionPersistence', { async flush() {} })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false } })
  t.after(async () => { release.resolve(); await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  const { sessions } = root.reflect.get('hubBot', false)
  const prompt = sessions.prompt({ sessionId: 'worker', requestId: 'worker-request', text: 'continue', mode: 'steer' })
  await started.promise
  let settled = false
  const stop = sessions.stopBackgroundWork({ sessionId: 'worker', requestIds: ['worker-request'], isCurrent: () => true })
    .then(result => { settled = true; return result })
  await setImmediate()
  assert.equal(settled, false, 'stop must wait for the same in-flight admission')
  release.resolve()
  await prompt
  assert.deepEqual(await stop, { status: 'cancelled' })
  assert.deepEqual(queue, [])
})

test('an old mount can flush a Host answer accepted during reload', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-reload-prompt-'))
  const Context = contexts.at(-1)[1]
  const sessionId = 'session-reload-fixture'
  const requestId = 'hub-bot-answer-reload-fixture'
  const waiting = Promise.withResolvers()
  const visible = []
  const buffered = []
  const persistence = {
    async flush() { visible.push(...buffered.splice(0)) },
    async stat() { return { eventCount: visible.length } },
    async open(id, access) {
      assert.equal(access, 'read')
      return { id, inheritedEventCount: 0, async close() {},
        async read(offset, limit) { return { events: visible.slice(offset, offset + limit) } } }
    },
  }
  let mounted
  t.after(async () => { waiting.resolve(); await mounted?.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  async function boot() {
    const root = new Context()
    root.provide('sessionController', { async prompt() {
      await waiting.promise
      buffered.push({ seq: 0, type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user', rpcId: requestId } }] } })
      return { accepted: true }
    } })
    root.provide('sessionPersistence', persistence)
    root.provide('webServer', { host: '127.0.0.1', port: 3199 })
    mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false } })
    await mounted
    return root.reflect.get('hubBot', false)
  }
  const former = await boot()
  const input = { sessionId, requestId, text: 'fixture' }
  const prompt = former.sessions.prompt(input).catch(error => error)
  await mounted.dispose()
  const current = await boot()
  assert.equal(await current.sessions.hasPromptReceipt(input), undefined)
  waiting.resolve()
  assert.deepEqual(await prompt, { accepted: true })
  assert.equal(visible.length, 1)
  assert.equal(await current.sessions.hasPromptReceipt(input), true)
})

test('authenticated handoff summary previews the exact source and carries only the confirmed edit', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-handoff-summary-host-'))
  const Context = contexts.at(-1)[1]
  const root = new Context()
  const token = 'fixture-handoff-token'
  const oldSession = 'fixture-old-summary-owner'
  const feishuId = 'om_summary_real_source_fixture'
  const companionId = 'om_summary_batch_companion_fixture'
  const creations = [], pages = [], prompts = []
  let handle
  root.provide('sessionController', {
    async projections() { return { kind: 'sequenced', values: { agentPreset: 'hub-bot-router' } } },
    async state({ sessionId }) {
      if (sessionId === oldSession || creations.some(row => row.sessionId === sessionId)) return { running: false, queue: [], pendingInput: [] }
      throw Object.assign(Error('Fixture session unavailable'), { code: 'session/not-found' })
    },
    async page(request) {
      pages.push(request)
      return { hasMore: true, records: [
        { event: { type: 'user/message', seq: 33, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '旧讨论：选择验收范围' }] } } },
        { event: { type: 'user/message', seq: 34, data: { source: { kind: 'skill-invocation', name: 'fixture', form: 'instructions' },
          content: [{ type: 'text', text: '不应出现在草稿的内部技能文本' }] } } },
        { event: { type: 'user/message', seq: 31, data: { source: { kind: 'user', rpcId: 'hub-bot-switch-fixture' },
          content: [{ type: 'text', text: '不应出现在草稿的切换初始化事实' }] } } },
        { event: { type: 'user/message', seq: 30, data: { source: { kind: 'user', rpcId: 'hub-bot-resume-fixture' },
          content: [{ type: 'text', text: '不应出现在草稿的重启恢复提示' }] } } },
        { event: { type: 'user/message', seq: 36, data: { source: { kind: 'user', rpcId: 'hub-bot-feishu-' + feishuId },
          content: [{ type: 'text', text: '不应出现在草稿的飞书路由包装' }] } } },
        { event: { type: 'system/message', seq: 32, data: { message: { content: [{ type: 'text', text: '不应出现在草稿的系统文本' }] } } } },
        { event: { type: 'assistant/message', seq: 35, data: { message: { content: [{ type: 'text', text: '此前讨论了两个方案' }, { type: 'tool-call', arguments: '不应出现在草稿的工具参数' }] } } } },
      ] }
    },
    async create(request) { creations.push(request); return request },
    async prompt(input) { prompts.push(input); return { accepted: true } },
  })
  root.provide('sessionPersistence', { async flush() {} })
  root.provide('webServer', { host: '127.0.0.1', port: 3199, register(entry) {
    handle = entry.handler
    return () => { handle = undefined }
  } })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false }, devApi: { token } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await setImmediate()
  const hub = root.reflect.get('hubBot', false)
  const settings = root.reflect.get('hubBotSettings', false)
  const owner = hub.registry.get('chief')
  hub.registry.bindSession(owner.id, oldSession)
  const source = { ownerId: owner.id, expectedSessionId: oldSession }
  async function request(path, body, authenticated = true) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    Object.assign(req, { url: '/hub-bot/api/' + path, method: 'POST',
      headers: { host: '127.0.0.1:3199', ...(authenticated && { 'x-hub-bot-token': token }) } })
    let status, value
    await handle(req, { writeHead(code) { status = code }, end(payload) { value = JSON.parse(payload) } })
    return { status, value }
  }
  const generate = { ...source, action: 'generate' }
  assert.equal((await request('owners/handoff-summary', generate, false)).status, 401)
  assert.equal((await request('owners/handoff-summary', { ...generate, expectedSessionId: 'other-fixture' })).status, 400)
  assert.equal(pages.length, 0)
  async function receive(messageId, text) {
    return request('feishu/simulate', {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_fixture' } },
      message: { message_id: messageId, chat_id: 'oc_fixture', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }) },
    })
  }
  assert.equal((await receive(feishuId, '用户的飞书原始讨论')).status, 200)
  assert.equal((await receive(companionId, '同一合并批次的后续原文')).status, 200)
  assert.equal((await request('deliver', {})).status, 200)
  assert.equal(prompts.find(row => row.requestId === 'hub-bot-feishu-' + feishuId)?.sessionId, oldSession)
  const unrelated = hub.registry.create({ kind: 'dir', cwd: homeRepo })
  hub.registry.bindSession(unrelated.id, 'unrelated-summary-session')
  const unrelatedDraft = await settings.handoffSummaryAction({ action: 'generate', ownerId: unrelated.id, expectedSessionId: 'unrelated-summary-session' })
  assert.doesNotMatch(unrelatedDraft.text, /用户的飞书原始讨论|同一合并批次的后续原文/)
  const draft = (await request('owners/handoff-summary', generate)).value
  assert.equal(draft.status, 'draft')
  assert.equal(draft.sourceSessionId, oldSession)
  assert.equal(draft.sourceThroughSeq, 36)
  assert.match(draft.text, /#33.*选择验收范围/)
  assert.match(draft.text, /#35.*此前讨论了两个方案/)
  assert.match(draft.text, /#36.*用户的飞书原始讨论/)
  assert.match(draft.text, /#36.*同一合并批次的后续原文/)
  assert.doesNotMatch(draft.text, /系统文本|工具参数|内部技能文本|切换初始化事实|重启恢复提示|飞书路由包装/)
  assert.deepEqual(pages, ['unrelated-summary-session', oldSession].map(sessionId => ({ address: { kind: 'session', sessionId }, maxMessages: 16 })))
  const reference = value => ({ draftId: value.draftId, revision: value.revision })
  const replace = { action: 'request', mode: 'wait', ...source }
  assert.equal((await request('owners/switch', { ...replace, summary: reference(draft) })).status, 400)
  const text = '用户确认携带的编辑摘要'
  const edited = await settings.handoffSummaryAction({ ...source, ...reference(draft), action: 'edit', text })
  const confirmed = await settings.handoffSummaryAction({ ...source, ...reference(edited), action: 'confirm' })
  const accepted = await request('owners/switch', { ...replace, summary: reference(confirmed) })
  assert.equal(accepted.status, 200)
  await hub.router.ownerSwitch.tick()
  const bootstrap = prompts.find(row => row.requestId === accepted.value.initializationRequestId)
  assert.ok(bootstrap)
  assert.equal(bootstrap.sessionId, accepted.value.newSessionId)
  assert.match(bootstrap.content[0].text, /负责人事实/)
  assert.ok(bootstrap.content[0].text.includes(text))
  assert.doesNotMatch(bootstrap.content[0].text, /此前讨论了两个方案/)
  assert.equal(hub.registry.get(owner.id).sessionId, bootstrap.sessionId)
  assert.equal(pages.length, 2)
})

test('Feishu private-chat summary is idempotent, editable and usable only by its originating actor', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-feishu-handoff-'))
  const Context = contexts.at(-1)[1]
  const root = new Context()
  const token = 'fixture-feishu-handoff-token'
  const oldSession = 'session-feishu-handoff-old'
  const chatId = 'oc_original_summary_fixture'
  const actor = 'ou_original_summary_fixture'
  const calls = { read: [], prompts: [], creates: [], cancels: [] }
  let handler
  let oldBusy = true
  root.provide('sessionController', {
    async state({ sessionId }) {
      if (sessionId === oldSession || calls.creates.some(entry => entry.sessionId === sessionId)) {
        return { running: sessionId === oldSession && oldBusy, queue: [], pendingInput: [] }
      }
      throw Object.assign(Error('Fixture session missing'), { code: 'session/not-found' })
    },
    async create(request) { calls.creates.push(request); return request },
    async prompt(request) { calls.prompts.push(request); return { accepted: true } },
    async cancel(request) { calls.cancels.push(request); oldBusy = false; return { accepted: true } },
    async page(input) {
      calls.read.push(input.address.sessionId)
      return { hasMore: false, records: [{ event: { type: 'user/message', seq: 22,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '原私聊摘要来源' + '续'.repeat(75) }] } } }] }
    },
  })
  root.provide('sessionPersistence', { async flush() {} })
  root.provide('webServer', { host: '127.0.0.1', port: 3199, register(entry) {
    handler = entry.handler
    return () => { handler = undefined }
  } })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false },
    devApi: { token }, feishu: { enabled: false }, github: { enabled: false } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  const hub = root.reflect.get('hubBot', false)
  const settings = root.reflect.get('hubBotSettings', false)
  const owner = hub.registry.create({ kind: 'dir', cwd: homeRepo })
  hub.registry.bindSession(owner.id, oldSession)
  async function post(path, body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    Object.assign(req, { url: '/hub-bot/api/' + path, method: 'POST', headers: { host: '127.0.0.1:3199', 'x-hub-bot-token': token } })
    let status, payload
    await handler(req, { writeHead(code) { status = code }, end(value) { payload = JSON.parse(value) } })
    assert.equal(status, 200, path)
    return payload
  }
  async function receive(messageId, text, { sender = actor, chat = chatId, chatType = 'p2p' } = {}) {
    const result = await post('feishu/simulate', {
      sender: { sender_type: 'user', sender_id: { open_id: sender } },
      message: { message_id: messageId, chat_id: chat, chat_type: chatType, message_type: 'text', content: JSON.stringify({ text }) },
    })
    await post('deliver', {})
    const receipt = hub.router.listOutbox().find(row => row.id === 'out-owner-switch-control-feishu-' + messageId)
    assert.equal(receipt?.to, 'feishu:chat:' + chat)
    assert.equal(receipt.state, 'recorded')
    return { result, body: receipt.body }
  }
  const generate = '/hub-switch summary ' + owner.id
  const unknownChat = await receive('om_fixture_summary_chat_type', generate, { chatType: 'unknown' })
  assert.match(unknownChat.body, /私聊/)
  assert.equal(calls.read.length, 0)
  const initial = await receive('om_fixture_summary_generate', generate)
  const draftId = initial.body.match(/summary-[a-f0-9-]+/)?.[0]
  assert.ok(draftId && initial.body.includes('原私聊摘要来源') && initial.body.includes('1/2'))
  assert.match((await receive('om_fixture_summary_page', '/hub-switch preview ' + draftId + ' 2')).body, /2[/]2/)
  assert.equal((await receive('om_fixture_summary_generate', generate)).result.deduped, true)
  assert.deepEqual(calls.read, [oldSession])
  for (const [id, override] of [['actor', { sender: 'ou_other_fixture' }], ['chat', { chat: 'oc_other_fixture' }]]) {
    const denied = await receive('om_fixture_summary_wrong_' + id, '/hub-switch preview ' + draftId + ' 1', override)
    assert.match(denied.body, /摘要.*未受理/)
    assert.doesNotMatch(denied.body, /原私聊摘要来源/)
  }
  const draft = await settings.handoffSummaryAction({ action: 'get', ownerId: owner.id, expectedSessionId: oldSession, draftId })
  assert.ok(!Object.hasOwn(draft, 'origin'))
  const premature = await receive('om_fixture_summary_early', '/hub-switch wait-summary ' + draftId + ' 1')
  assert.match(premature.body, /摘要.*未受理/)
  assert.equal(hub.router.ownerSwitch.list({ ownerId: owner.id }).length, 0)
  const edited = await receive('om_fixture_summary_edit', '/hub-switch edit-summary ' + draftId + ' 1 已审阅的飞书背景')
  assert.match(edited.body, /v2.*待确认/)
  assert.match((await receive('om_fixture_summary_confirm', '/hub-switch confirm-summary ' + draftId + ' 2')).body, /v3/)
  const control = await receive('om_fixture_summary_switch', '/hub-switch stop-summary ' + draftId + ' 3')
  assert.match(control.body, /等待旧会话空闲/)
  await hub.router.ownerSwitch.tick()
  await hub.router.ownerSwitch.tick()
  const operation = hub.router.ownerSwitch.list({ ownerId: owner.id })[0]
  assert.deepEqual(operation.summary, { draftId, revision: 3 })
  assert.equal(operation.mode, 'stop')
  assert.deepEqual(calls.cancels, [{ sessionId: oldSession }])
  const initialized = calls.prompts.find(entry => entry.requestId === operation.initializationRequestId)
  assert.equal(initialized.sessionId, operation.newSessionId)
  assert.match(initialized.content[0].text, /已审阅的飞书背景/)
  assert.doesNotMatch(initialized.content[0].text, /原私聊摘要来源/)
  assert.deepEqual(calls.read, [oldSession])
  assert.ok(hub.router.listOutbox().some(row => row.id === 'out-owner-switch-' + operation.operationId + '-committed'
    && row.to === 'feishu:chat:' + chatId && row.state === 'recorded'))
})

test('Feishu explicit switch and the management panel share a durable owner operation', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-owner-switch-host-'))
  const Context = contexts.at(-1)[1]
  const root = new Context()
  const token = 'fixture-switch-token'
  const oldSession = 'fixture-original-owner'
  const activity = { running: true, queue: [], pendingInput: [] }
  const prompts = [], creations = [], archived = [], cancellations = []
  let handle, hub, owner
  root.provide('sessionController', {
    async state({ sessionId }) {
      if (sessionId === oldSession) return activity
      if (!creations.some(row => row.sessionId === sessionId)) throw Object.assign(new Error('Fixture session unavailable'), { code: 'session/not-found' })
      return { running: false, queue: [], pendingInput: [] }
    },
    async create(request) { creations.push(request); return request },
    async prompt(input) {
      prompts.push(input)
      if (input.requestId.startsWith('hub-bot-switch-')) assert.equal(hub.registry.get(owner.id).sessionId, oldSession)
      return { accepted: true }
    },
    async cancel({ sessionId }) { cancellations.push(sessionId); return { accepted: true } },
  })
  root.provide('sessionPersistence', { async flush() {} })
  root.provide('workspaceController', {
    async archiveSession(request) { archived.push(request); return { archivedSessionIds: [request.sessionId] } },
  })
  root.provide('webServer', { host: '127.0.0.1', port: 3199, register(entry) {
    handle = entry.handler
    return () => { handle = undefined }
  } })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'),
    workspaces: { enabled: false }, devApi: { token } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await setImmediate()
  hub = root.reflect.get('hubBot', false)
  owner = hub.registry.create({ kind: 'repo', workspace: 'Switch fixture 仓库', cwd: homeRepo })
  hub.registry.bindSession(owner.id, oldSession)

  async function request(path, data, authenticated = true) {
    const req = Readable.from(data === undefined ? [] : [Buffer.from(JSON.stringify(data))])
    Object.assign(req, { url: '/hub-bot/api/' + path, method: data === undefined ? 'GET' : 'POST',
      headers: { host: '127.0.0.1:3199', ...(authenticated && { 'x-hub-bot-token': token }) } })
    let status, body
    await handle(req, { writeHead(code) { status = code }, end(value) { body = value && JSON.parse(value) } })
    return { status, body }
  }

  const input = { action: 'request', ownerId: owner.id, expectedSessionId: oldSession }
  assert.equal((await request('owners/switch', input, false)).status, 401)
  assert.equal((await request('owners/switch', { ...input, expectedSessionId: 'unrelated-session' })).status, 400)
  const simulate = (command, messageId = 'om_fixture_switch_wait', actor = 'fixture-feishu-actor') => request('feishu/simulate', {
    sender: { sender_type: 'user', sender_id: { open_id: actor } },
    message: { message_id: messageId, chat_id: 'oc_fixture_switch', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: command }) },
  })
  assert.equal((await simulate('/hub-switch wait ' + owner.id)).status, 200)
  await request('deliver', {})
  assert.equal((await simulate('/hub-switch wait ' + owner.id)).body.deduped, true)
  await hub.router.ownerSwitch.tick()
  const current = (await request('overview')).body.ownerSwitches.find(row => row.ownerId === owner.id)
  assert.equal(current.status, 'waiting')
  assert.equal(creations.length, 0)
  assert.ok(hub.router.listOutbox().some(row => row.to === 'feishu:chat:oc_fixture_switch' && row.body.includes(current.operationId)))
  await simulate('/hub-switch cancel ' + current.operationId + ' ' + owner.id, 'om_fixture_switch_denied', 'fixture-other-actor')
  await request('deliver', {})
  assert.equal(hub.router.ownerSwitch.get({ ownerId: owner.id, operationId: current.operationId }).status, 'waiting')
  assert.ok(hub.router.listOutbox().some(row => row.triggerId === 'feishu-om_fixture_switch_denied' && row.body.includes('请从发起更换的飞书账号')))
  activity.running = false
  activity.queue.push({ id: 'fixture-context', placement: 'context', content: [] })
  await hub.router.ownerSwitch.tick()
  const accepted = hub.registry.get(owner.id).sessionId
  assert.notEqual(accepted, oldSession)
  assert.equal(creations[0].agentPreset, 'hub-bot-owner')
  assert.equal(creations[0].sessionId, accepted)
  assert.match(prompts[0].content[0].text, /负责人事实/)
  assert.equal(archived.length, 0)
  await hub.router.ownerSwitch.tick()
  assert.deepEqual(archived, [{ sessionId: oldSession, stopActivity: false }])
  const settings = root.reflect.get('hubBotSettings', false)
  const final = await settings.ownerSwitchAction({ action: 'status', ownerId: owner.id, operationId: current.operationId })
  assert.equal(final.status, 'completed')
  assert.equal(final.newSessionId, accepted)
  assert.equal(cancellations.length, 0)
})

test('both workspace endpoints keep the same owner facts after replacement and restrict unknown IDs', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-owner-workspace-host-'))
  const Context = contexts.at(-1)[1]
  const root = new Context()
  const token = 'fixture-owner-workspace-token'
  const oldSession = 'session-workspace-original'
  const otherSession = 'session-workspace-other'
  const sessions = new Set([oldSession, otherSession])
  const archived = []
  let refuseFirstArchive = true
  const registered = new Map()
  let handler
  root.provide('tools', { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } })
  root.provide('sessionController', {
    async projections({ sessionId }) { return sessions.has(sessionId) ? { kind: 'sequenced', values: { agentPreset: 'hub-bot-owner' } } : null },
    async state({ sessionId }) {
      if (!sessions.has(sessionId)) throw Object.assign(Error('Fixture session missing'), { code: 'session/not-found' })
      return { running: false, queue: [], pendingInput: [] }
    },
    async create(request) { sessions.add(request.sessionId); return request },
    async prompt(request) { assert.ok(sessions.has(request.sessionId)); return { accepted: true } },
  })
  root.provide('sessionPersistence', { async flush() {} })
  root.provide('workspaceController', { async archiveSession({ sessionId }) {
    if (sessionId === oldSession && refuseFirstArchive) throw new Error('Fixture first archive refusal')
    archived.push(sessionId)
    return { archivedSessionIds: [sessionId] }
  } })
  root.provide('webServer', { host: '127.0.0.1', port: 3199, register(entry) {
    handler = entry.handler
    return () => { handler = undefined }
  } })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false }, devApi: { token } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await setImmediate()
  const hub = root.reflect.get('hubBot', false)
  const settings = root.reflect.get('hubBotSettings', false)
  const owner = hub.registry.create({ kind: 'repo', workspace: 'Scoped workspace', cwd: homeRepo })
  const other = hub.registry.create({ kind: 'repo', workspace: 'Other workspace', cwd: join(homeRepo, 'other') })
  hub.registry.bindSession(owner.id, oldSession)
  hub.registry.bindSession(other.id, otherSession)
  const task = await hub.router.routeToOwner({ ownerId: owner.id, message: 'visible pending task' })
  const pending = hub.router.openQuestion({ ticketId: task.ticketId, question: 'Keep this request ID?' })
  const outside = await hub.router.routeToOwner({ ownerId: other.id, message: 'not in selected workspace' })
  await hub.router.routeBackground({ ownerId: owner.id, message: 'owner run', triggerRef: 'github:fixture/workspace:issue:1',
    authorization: { actor: 'fixture', source: 'github', at: hub.router.now() },
    source: { kind: 'github', repo: 'fixture/workspace', event: 'issue', issueNumber: 1 } })
  await hub.router.routeBackground({ ownerId: other.id, message: 'other run', triggerRef: 'github:fixture/workspace:issue:2',
    authorization: { actor: 'fixture', source: 'github', at: hub.router.now() },
    source: { kind: 'github', repo: 'fixture/workspace', event: 'issue', issueNumber: 2 } })
  const timer = (await registered.get('timer_create').execute({ ownerId: owner.id, message: 'owned reminder',
    fireAt: new Date(Date.now() + 60000).toISOString() }, { agent: { id: oldSession } })).timer
  async function request(ownerId, authenticated = true) {
    const req = Readable.from([Buffer.from(JSON.stringify({ ownerId }))])
    Object.assign(req, { url: '/hub-bot/api/owners/workspace', method: 'POST',
      headers: { host: '127.0.0.1:3199', ...(authenticated && { 'x-hub-bot-token': token }) } })
    let status, body
    await handler(req, { writeHead(code) { status = code }, end(value) { body = JSON.parse(value) } })
    return { status, body }
  }
  assert.equal((await request(owner.id, false)).status, 401)
  assert.equal((await request('unknown-owner-fixture')).status, 404)
  await assert.rejects(settings.ownerWorkspace({ ownerId: 'unknown-owner-fixture' }), { code: 'owner-workspace/not-found' })
  const before = (await request(owner.id)).body
  assert.equal(before.owner.id, owner.id)
  assert.equal(before.owner.sessionId, oldSession)
  assert.ok(before.tickets.every(row => row.owner === owner.id && row.id !== outside.ticketId))
  assert.equal(before.tickets.find(row => row.id === task.ticketId).deferred.requestId, pending.deferred.requestId)
  assert.deepEqual(before.timers.map(row => row.id), [timer.id])
  assert.deepEqual(before.runs.map(row => row.ownerId), [owner.id])
  const swap = await settings.ownerSwitchAction({ action: 'request', mode: 'wait', ownerId: owner.id, expectedSessionId: oldSession })
  await hub.router.ownerSwitch.tick()
  await hub.router.ownerSwitch.tick()
  const firstArchive = await settings.ownerWorkspace({ ownerId: owner.id })
  assert.equal(firstArchive.owner.sessionId, swap.newSessionId)
  assert.equal(firstArchive.switchOperation.oldSessionId, oldSession)
  assert.equal(firstArchive.switchOperation.status, 'archive-failed')
  assert.deepEqual(firstArchive.archiveFailures, [])
  const next = await settings.ownerSwitchAction({ action: 'request', mode: 'wait', ownerId: owner.id, expectedSessionId: swap.newSessionId })
  await hub.router.ownerSwitch.tick()
  await hub.router.ownerSwitch.tick()
  const after = await settings.ownerWorkspace({ ownerId: owner.id })
  assert.equal(after.owner.sessionId, next.newSessionId)
  assert.equal(after.switchOperation.oldSessionId, swap.newSessionId)
  assert.equal(after.switchOperation.status, 'completed')
  assert.deepEqual(after.archiveFailures.map(row => row.operationId), [swap.operationId])
  assert.equal(after.archiveFailures[0].oldSessionId, oldSession)
  assert.deepEqual((await request(other.id)).body.archiveFailures, [])
  refuseFirstArchive = false
  await settings.ownerSwitchAction({ action: 'retry-archive', ownerId: owner.id, operationId: swap.operationId })
  await hub.router.ownerSwitch.tick()
  assert.deepEqual(archived, [swap.newSessionId, oldSession])
  const retried = await settings.ownerWorkspace({ ownerId: owner.id })
  assert.equal(retried.owner.sessionId, next.newSessionId)
  assert.deepEqual(retried.archiveFailures, [])
  for (const workspace of ['长'.repeat(509), 'release\tqa']) {
    const registered = hub.registry.create({ kind: 'repo', workspace, cwd: homeRepo })
    const opened = await request(registered.id)
    assert.equal(opened.status, 200)
    assert.equal(opened.body.owner.id, registered.id)
  }
  const scratch = hub.registry.create({ kind: 'scratch' })
  hub.registry.bindSession(scratch.id, 'session-workspace-history-only')
  hub.registry.markRecycled(scratch.id)
  const historical = await settings.ownerWorkspace({ ownerId: scratch.id })
  assert.equal(historical.owner.recycled, true)
  assert.equal(historical.owner.sessionId, 'session-workspace-history-only')
  assert.equal(hub.registry.findByCurrentSession('session-workspace-history-only'), undefined)
  assert.deepEqual(after.tickets.map(row => row.id), before.tickets.map(row => row.id))
  assert.deepEqual(after.runs.map(row => row.id), before.runs.map(row => row.id))
  assert.equal(after.tickets.find(row => row.id === task.ticketId).deferred.requestId, pending.deferred.requestId)
  assert.deepEqual(after.timers.map(row => row.id), [timer.id])
})

test('both authenticated run timeline endpoints expose the same exact persisted result', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-run-host-'))
  const Context = contexts.at(-1)[1]
  const root = new Context()
  let handle
  const prompts = []
  root.provide('sessionController', {
    async create({ sessionId }) { return { sessionId } },
    async prompt(request) { prompts.push(request); return { accepted: true } },
  })
  root.provide('sessionPersistence', { async flush() {} })
  root.provide('webServer', { host: '127.0.0.1', port: 3199, register(entry) {
    handle = entry.handler
    return () => { handle = undefined }
  } })
  const token = 'fixture-run-host-token'
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'),
    workspaces: { enabled: false }, devApi: { token } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await setImmediate()
  const hub = root.reflect.get('hubBot', false)
  const manager = hub.registry.create({ kind: 'repo', workspace: 'Run fixture 仓库', cwd: homeRepo })
  hub.registry.bindSession(manager.id, 'owner-run-fixture')
  const settings = root.reflect.get('hubBotSettings', false)
  const source = { kind: 'github', repo: 'fixture/example', issueNumber: 16, event: 'issue' }
  const authorization = { actor: 'fixture', source: 'github', at: hub.router.now() }
  const launch = await hub.router.routeBackground({ ownerId: manager.id, message: 'inspect test data', triggerRef: 'github:fixture/example:issue:16', source, authorization })
  await hub.router.reportBackground({ ticketId: launch.ticketId, sessionId: launch.workerSession.sessionId, summary: 'Fixture run finished.' })
  const id = 'run-' + launch.ticketId
  async function request(route, authenticated = true) {
    const req = Readable.from([])
    Object.assign(req, { url: '/hub-bot/api/' + route, method: 'GET',
      headers: { host: '127.0.0.1:3199', ...(authenticated && { 'x-hub-bot-token': token }) } })
    let status, body
    await handle(req, { writeHead(code) { status = code }, end(value) { body = JSON.parse(value) } })
    return { status, body }
  }
  assert.equal((await request('runs', false)).status, 401)
  assert.equal((await request('runs/detail?id=' + id, false)).status, 401)
  assert.equal((await request('runs?status=bogus')).status, 400)
  await assert.rejects(settings.listRuns({ status: 'bogus' }), error => error.code === 'runs/invalid')
  assert.equal((await request('runs/detail?id=run-no-fixture')).status, 404)
  const list = await request('runs?status=waiting&source=github&limit=1')
  assert.equal(list.status, 200)
  assert.equal(list.body.nextOffset, null)
  assert.deepEqual(list.body.runs.map(run => run.id), [id])
  const detail = await request('runs/detail?id=' + id)
  assert.equal(detail.status, 200)
  assert.deepEqual(detail.body, await settings.runDetail({ id }))
  assert.equal(detail.body.workerSession.sessionId, launch.workerSession.sessionId)
  assert.equal(detail.body.result.kind, 'result')
  assert.equal(detail.body.notification.channelAccepted, false)
  assert.equal(detail.body.source.url, 'https://github.com/fixture/example/issues/16')
})

test('authenticated settings can select a model for one confirmed native topic', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-topic-model-'))
  const root = new PackageContext()
  const workspaceId = 'topic-model-workspace'
  const sessions = new Map()
  const selections = new Map()
  const prompts = []
  const catalog = new Set(['fast', 'deep', 'incomplete'])
  let loseSelectionFlush = false
  root.provide('sessionController', {
    list: async () => ({ items: [...sessions.keys()].map(sessionId => ({ sessionId, running: false })) }),
    async create({ sessionId, agentPreset }) {
      sessions.set(sessionId, { header: { cwd: homeRepo, agentPreset } })
      return { sessionId, agentPreset }
    },
    async rename({ title }) { return { title } },
    async resolveAgent(id) {
      return { agent: { id, status: 'idle', model: {
        current: () => selections.get(id),
        select(selection) { selections.set(id, selection) },
      } } }
    },
    async selectModel() { assert.fail('Topic selection must avoid the host global default writer.') },
    async prompt(request) {
      prompts.push({ sessionId: request.sessionId, selection: selections.get(request.sessionId) })
      return { accepted: true }
    },
  })
  root.provide('llm', {
    async isModelInCatalog(provider, model) { return provider === 'fixture' && catalog.has(model) },
    async resolveCallConfig(selection) {
      if (selection.model === 'incomplete') throw new Error('fixture route is unavailable')
      return selection
    },
  })
  root.provide('modelController', { async catalog() {
    return {
      groups: [{ id: 'fixture', name: 'Fixture provider', models: [{ id: 'fast', name: 'Fast' }, { id: 'deep', name: 'Deep' }] }],
      default: { provider: 'fixture', model: 'default' },
      failures: [],
    }
  } })
  root.provide('sessionPersistence', {
    async flush() {
      if (loseSelectionFlush && [...selections.values()].some(selection => selection.model === 'deep')) {
        loseSelectionFlush = false
        throw new Error('fixture selection flush lost')
      }
    },
    stat: async id => sessions.get(id) ?? null,
  })
  root.provide('workspaceRegistry', { list: () => [{ id: workspaceId, path: homeRepo, sessionIds: [...sessions.keys()] }] })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mount = () => root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false } })
  let mounted = mount()
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  let hub = root.reflect.get('hubBot', false)
  let settings = root.reflect.get('hubBotSettings', false)
  const modelCatalog = await settings.modelCatalog()
  assert.deepEqual(modelCatalog.groups.map(({ id, models }) => [id, models.map(({ id }) => id)]), [['fixture', ['fast', 'deep']]])
  assert.deepEqual(modelCatalog.default, { provider: 'fixture', model: 'default' })
  const owner = hub.registry.configureWorkspace({ workspaceId, cwd: homeRepo, repositories: [] })
  hub.registry.bindSession(owner.id, 'topic-model-owner')
  const source = { ownerId: owner.id, originSessionId: 'topic-model-owner', typeKey: 'ci-triage' }
  async function confirmTopic(typeKey, title) {
    const proposal = await hub.router.proposeTopicType({ ...source, typeKey, triggerId: 'topic-model-approve-' + typeKey, title })
    await settings.resolveTicket({ ticketId: proposal.ticketId, requestId: proposal.requestId, resolution: 'confirm' })
    await hub.router.tick()
  }
  await confirmTopic('ci-triage', 'CI triage')
  await confirmTopic('pr-review', 'PR review')
  const readTopic = async typeKey => (await settings.ownerWorkspace({ ownerId: owner.id })).topics.find(topic => topic.typeKey === typeKey)
  const workspaceView = await settings.ownerWorkspace({ ownerId: owner.id })
  const ciTopic = workspaceView.topics.find(topic => topic.typeKey === 'ci-triage')
  const prTopic = workspaceView.topics.find(topic => topic.typeKey === 'pr-review')
  const { sessionId } = ciTopic
  assert.notEqual(prTopic.sessionId, sessionId)
  assert.deepEqual(prTopic.modelSelection, { status: 'unselected' })
  const [provider] = modelCatalog.groups
  const choice = { provider: provider.id, model: provider.models[0].id }
  const ciSelection = { workspaceId: workspaceView.owner.workspaceId, typeKey: ciTopic.typeKey, ...choice }
  const prSelection = { ...ciSelection, typeKey: prTopic.typeKey, model: provider.models[1].id }
  const otherPrincipal = root.extend({ invocation: { peer: { principal: { kind: 'fixture-delegate' } } } }).get('hubBotSettings')
  await assert.rejects(otherPrincipal.configureTopicModel(ciSelection), /只有 DSH 所有者/)
  assert.deepEqual(await settings.configureTopicModel(ciSelection), {
    workspaceId, typeKey: 'ci-triage', sessionId, modelSelection: { status: 'selected', ...choice },
  })
  await assert.rejects(settings.configureTopicModel({ ...ciSelection, workspaceId: 'other' }), /已确认的专题/)
  await assert.rejects(settings.configureTopicModel({ ...ciSelection, typeKey: 'unconfirmed' }), /已确认的专题/)
  await assert.rejects(settings.configureTopicModel({ ...ciSelection, model: 'missing' }), /当前模型目录/)
  await assert.rejects(settings.configureTopicModel({ ...ciSelection, model: 'incomplete' }), /当前模型目录/)
  await assert.rejects(settings.configureTopicModel({ ...ciSelection, model: 'deep' }), /已指定模型/)
  assert.deepEqual((await readTopic('ci-triage')).modelSelection, { status: 'selected', ...choice })

  loseSelectionFlush = true
  await assert.rejects(settings.configureTopicModel(prSelection), /重试同一选择/)
  assert.deepEqual((await readTopic('pr-review')).modelSelection, {
    provider: 'fixture', model: 'deep', status: 'unavailable', reason: 'pending',
  })
  await mounted.dispose()
  selections.delete(prTopic.sessionId)
  mounted = mount()
  await mounted
  hub = root.reflect.get('hubBot', false)
  settings = root.reflect.get('hubBotSettings', false)
  assert.equal((await readTopic('pr-review')).sessionId, prTopic.sessionId)
  await hub.router.startTopicAnalysis({ ...source, typeKey: 'pr-review', triggerId: 'topic-model-pr-case', rpcId: 'topic-model-pr-case',
    title: 'Review with model', assignment: 'Inspect fixture' })
  assert.deepEqual(prompts.filter(item => item.sessionId === prTopic.sessionId), [
    { sessionId: prTopic.sessionId, selection: { provider: 'fixture', model: 'deep' } },
  ])
  assert.deepEqual((await readTopic('pr-review')).modelSelection, { provider: 'fixture', model: 'deep', status: 'selected' })
  await hub.router.startTopicAnalysis({ ...source, triggerId: 'topic-model-case', rpcId: 'topic-model-case',
    title: 'Case with model', assignment: 'Inspect fixture' })
  assert.deepEqual(prompts.filter(item => item.sessionId === sessionId), [{ sessionId, selection: choice }])
  assert.equal(selections.has(source.originSessionId), false)
  catalog.delete('fast')
  assert.deepEqual((await readTopic('ci-triage')).modelSelection, { ...choice, status: 'unavailable', reason: 'catalog' })
  assert.deepEqual(selections.get(sessionId), choice)
})

test('a direct native instruction continues exactly one closed case in its original topic after restart', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-topic-round-'))
  const root = new PackageContext()
  const registered = new Map()
  const sessions = new Map()
  const prompts = []
  const running = new Set()
  const ownerSessionId = 'topic-round-owner'
  const workspaceId = 'topic-round-workspace'
  root.provide('tools', { register(tool, options) {
    registered.set(tool.name, { tool, options })
    return () => registered.delete(tool.name)
  } })
  root.provide('sessionController', {
    list: async () => ({ items: [...sessions.keys()].map(sessionId => ({ sessionId, running: running.has(sessionId) })) }),
    async create({ sessionId, agentPreset }) {
      sessions.set(sessionId, { header: { cwd: homeRepo, agentPreset } })
      return { sessionId, agentPreset }
    },
    async rename({ title }) { return { title } },
    async prompt(request) { prompts.push(request); return { accepted: true } },
  })
  root.provide('sessionPersistence', { flush: async () => {}, stat: async id => sessions.get(id) ?? null })
  root.provide('workspaceRegistry', { list: () => [{ id: workspaceId, title: 'Round workspace', path: homeRepo, sessionIds: [...sessions.keys()] }] })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mount = () => root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false } })
  let mounted = mount()
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  let hub = root.reflect.get('hubBot', false)
  let settings = root.reflect.get('hubBotSettings', false)
  const owner = hub.registry.configureWorkspace({ workspaceId, workspace: 'Rounds', cwd: homeRepo, repositories: [] })
  hub.registry.bindSession(owner.id, ownerSessionId)
  const source = { ownerId: owner.id, originSessionId: ownerSessionId, typeKey: 'ci-triage' }
  const proposal = await hub.router.proposeTopicType({ ...source, triggerId: 'native-topic-round-approve', title: 'CI triage' })
  await settings.resolveTicket({ ticketId: proposal.ticketId, requestId: proposal.requestId, resolution: 'confirm' })
  await hub.router.tick()
  const start = id => hub.router.startTopicAnalysis({ ...source, triggerId: 'native-topic-round-' + id, rpcId: id,
    title: 'Case ' + id, assignment: 'Inspect ' + id })
  const nativeTurn = (id, rpcId, text, kind = 'user') => ({ agent: { id, session: { seq: 3, readEvents: async () => [
    { type: 'turn/start', seq: 1 },
    { type: 'user/message', seq: 2, data: { message: { source: { kind, rpcId }, content: [{ type: 'text', text }] } } },
  ] } } })
  const workPrompts = () => prompts.filter(item => item.content[0].text.startsWith('[hub-bot 专题事项 '))
  const getPrompt = id => workPrompts().find(item => item.content[0].text.includes(id))
  const detail = id => settings.ticketDetail(id)
  const report = (ticketId, prompt, round, tag, sessionId = prompt.sessionId) =>
    registered.get('report_background').tool.execute({ ticketId, round, summary: 'Conclusion ' + tag, evidence: 'Evidence ' + tag },
      nativeTurn(sessionId, prompt.requestId, prompt.content[0].text))
  const reopen = (ticketId, input) => registered.get('reopen_topic_analysis').tool.execute({ ticketId }, input)

  const first = await start('first')
  const second = await start('second')
  assert.equal(first.sessionId, second.sessionId)
  const firstPrompt = getPrompt(first.ticketId)
  assert.ok(firstPrompt)
  await report(first.ticketId, firstPrompt, 1, 'first')
  await settings.resolveTicket({ ticketId: first.ticketId, resolution: 'accept', round: 1 })
  assert.equal((await detail(first.ticketId)).stage, 'done')
  const reopenTool = registered.get('reopen_topic_analysis')
  assert.ok(reopenTool, 'the original native topic must expose the explicit continuation tool')
  assert.equal(reopenTool.options.when({ agent: { id: first.sessionId } }), true)
  assert.equal(reopenTool.options.when({ agent: { id: ownerSessionId } }), true)
  assert.equal(reopenTool.options.when({ agent: { id: 'unbound-session' } }), false)
  const command = '请续办 ' + first.ticketId + '：比较第二份日志'
  await assert.rejects(reopen(first.ticketId, nativeTurn(first.sessionId, 'discussion', '我们以后是不是要' + command)), /明确|续办/)
  await assert.rejects(reopen(first.ticketId, nativeTurn(first.sessionId, 'hub-bot-result-note', command)), /direct native/)
  await assert.rejects(reopen(first.ticketId, nativeTurn(first.sessionId, 'retry', command, 'retry')), /direct native/)
  await assert.rejects(reopen(first.ticketId, nativeTurn('unbound-session', 'wrong', command)), /original|原/)
  assert.equal((await detail(first.ticketId)).round, 1)
  running.add(first.sessionId)
  const input = nativeTurn(first.sessionId, 'reopen-first', command)
  const [accepted, replay] = await Promise.all([reopen(first.ticketId, input), reopen(first.ticketId, input)])
  assert.deepEqual(replay, accepted)
  assert.equal(accepted.round, 2)
  assert.equal(accepted.state, 'queued')
  assert.equal(accepted.sessionId, first.sessionId)
  assert.equal(accepted.ticketId, first.ticketId)
  assert.notEqual(accepted.requestId, firstPrompt.requestId)
  await assert.rejects(reopen(first.ticketId, nativeTurn(ownerSessionId, 'new-while-active', command)), /先核对/)
  const beforeRestart = await detail(first.ticketId)
  assert.equal(beforeRestart.report, null)
  assert.equal(beforeRestart.roundHistory[0].report.evidence, 'Evidence first')
  assert.equal(beforeRestart.roundHistory[0].assignment, 'Inspect first')
  assert.equal(beforeRestart.roundHistory[0].requestId, firstPrompt.requestId)
  assert.equal((await detail(second.ticketId)).round, 1)

  await mounted.dispose()
  mounted = mount()
  await mounted
  hub = root.reflect.get('hubBot', false)
  settings = root.reflect.get('hubBotSettings', false)
  assert.deepEqual((await detail(first.ticketId)).roundHistory, beforeRestart.roundHistory)
  assert.deepEqual(await reopen(first.ticketId, input), accepted)
  running.delete(first.sessionId)
  await new Promise(resolve => setTimeout(resolve, 1050))
  await hub.router.tick()
  const secondPrompt = getPrompt(second.ticketId)
  assert.ok(secondPrompt, 'a pending same-topic case keeps its original position')
  assert.equal(workPrompts().some(item => item.requestId === accepted.requestId), false)
  await report(second.ticketId, secondPrompt, 1, 'second')
  await new Promise(resolve => setTimeout(resolve, 1050))
  await hub.router.tick()
  const reopenedPrompt = workPrompts().find(item => item.requestId === accepted.requestId)
  assert.equal(reopenedPrompt?.sessionId, first.sessionId)
  assert.match(reopenedPrompt.content[0].text, /第 2 轮.*\n比较第二份日志/)
  await assert.rejects(report(first.ticketId, firstPrompt, 1, 'old'), /current topic/)
  await assert.rejects(report(first.ticketId, firstPrompt, 2, 'wrong request'), /current topic/)
  await assert.rejects(report(first.ticketId, reopenedPrompt, 2, 'wrong session', 'unbound-session'), /current topic/)
  await assert.rejects(report(first.ticketId, reopenedPrompt, undefined, 'no round'), /current topic/)
  assert.equal((await detail(first.ticketId)).report, null)
  await report(first.ticketId, reopenedPrompt, 2, 'reopened')
  await assert.rejects(settings.resolveTicket({ ticketId: first.ticketId, resolution: 'accept', round: 1 }), /round|轮/)
  await settings.resolveTicket({ ticketId: first.ticketId, resolution: 'accept', round: 2 })
  assert.equal((await detail(first.ticketId)).report.evidence, 'Evidence reopened')
  assert.equal((await detail(first.ticketId)).roundHistory[0].report.evidence, 'Evidence first')
  assert.equal((await detail(second.ticketId)).report.evidence, 'Evidence second')
  assert.equal((await reopen(first.ticketId, input)).requestId, accepted.requestId)
  assert.equal((await detail(first.ticketId)).round, 2)
  assert.equal(workPrompts().filter(item => item.requestId === accepted.requestId).length, 1)
  const fromOwner = nativeTurn(ownerSessionId, 'continue-from-owner', '续办 ' + first.ticketId + ': 比较第三份日志')
  const third = await reopen(first.ticketId, fromOwner)
  assert.equal(third.round, 3)
  assert.equal(third.sessionId, first.sessionId)
  assert.equal((await reopen(first.ticketId, input)).round, 2)
  assert.deepEqual((await detail(first.ticketId)).roundHistory.map(item => item.report.evidence), ['Evidence first', 'Evidence reopened'])
  assert.deepEqual([...sessions.keys()], [first.sessionId])
})

test('topics yield to later work, resume from confirmed results and preserve named takeovers', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-topic-answer-'))
  await realGit(['-C', homeRepo, 'init', '-q'])
  await realGit(['-C', homeRepo, 'remote', 'add', 'origin', 'https://github.com/Ghost233/Fixture.git'])
  const root = new PackageContext()
  const tools = new Map()
  const sessions = new Map()
  const prompts = []
  const stops = []
  let activePrompt
  let readableHost = true
  const ownerSessionId = 'topic-answer-owner'
  const workspaceId = 'topic-answer-workspace'
  const sessionEvents = id => prompts.filter(prompt => prompt.sessionId === id).flatMap((prompt, index) => [
    { type: 'turn/start', seq: 2 * index },
    { type: 'user/message', seq: 2 * index + 1, data: { source: { kind: 'user', rpcId: prompt.requestId } } },
  ])
  root.provide('tools', { register(tool) {
    tools.set(tool.name, tool)
    return () => tools.delete(tool.name)
  } })
  root.provide('sessionController', {
    list: async () => ({ items: [...sessions.keys()].map(sessionId => ({ sessionId, cwd: homeRepo,
      running: activePrompt?.sessionId === sessionId })) }),
    async state({ sessionId }) {
      if (!readableHost) throw new Error('Cannot inspect the host right now')
      const active = activePrompt?.sessionId === sessionId
      return { running: active, cursor: sessionEvents(sessionId).length - 1, queue: [] }
    },
    async cancel(request) { stops.push(request); return { accepted: true } },
    async create({ sessionId, agentPreset }) {
      sessions.set(sessionId, { header: { cwd: homeRepo, agentPreset } })
      return { sessionId, agentPreset }
    },
    async rename({ title }) { return { title } },
    async prompt(request) { prompts.push(request); return { accepted: true } },
  })
  root.provide('sessionPersistence', {
    flush: async () => {},
    stat: async id => sessions.get(id) ?? null,
    async open(id) {
      const events = sessionEvents(id)
      return { id, inheritedEventCount: 0, read: async (offset, size) => ({ events: events.slice(offset, offset + size) }), close: async () => {} }
    },
  })
  root.provide('workspaceRegistry', { list: () => [{ id: workspaceId, title: 'Topic workspace', path: homeRepo, sessionIds: [...sessions.keys()] }] })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mount = () => root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false } })
  let mounted = mount()
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  let hub = root.reflect.get('hubBot', false)
  let settings = root.reflect.get('hubBotSettings', false)
  const owner = hub.registry.configureWorkspace({ workspaceId, workspace: 'Topic', cwd: homeRepo,
    repositories: [{ name: 'Fixture', cwd: homeRepo }] })
  hub.registry.bindSession(owner.id, ownerSessionId)
  const source = { ownerId: owner.id, originSessionId: ownerSessionId, typeKey: 'ci-triage' }
  const proposal = await hub.router.proposeTopicType({ ...source, triggerId: 'topic-answer-approval', title: 'CI triage' })
  await settings.resolveTicket({ ticketId: proposal.ticketId, requestId: proposal.requestId, resolution: 'confirm' })
  await hub.router.tick()
  const start = id => hub.router.startTopicAnalysis({ ...source, triggerId: 'topic-answer-' + id, rpcId: id,
    title: 'Case ' + id, assignment: 'Inspect ' + id })
  const nativeTurn = ({ sessionId, requestId, content }) => ({ agent: { id: sessionId, session: { seq: 3, readEvents: async () => [
    { type: 'turn/start', seq: 1 },
    { type: 'user/message', seq: 2, data: { message: { source: { kind: 'user', rpcId: requestId }, content } } },
  ] } } })
  const workPrompts = id => prompts.filter(({ content }) => content[0].text.startsWith('[hub-bot 专题事项 ' + id + ']'))
  const report = (ticketId, prompt, tag) => tools.get('report_background').execute({
    ticketId, round: 1, summary: 'Conclusion ' + tag, evidence: 'Evidence ' + tag,
  }, nativeTurn(prompt))
  const first = await start('first')
  const checkpoint = 'Read log A through the timeout'
  const firstPrompt = workPrompts(first.ticketId)[0]
  await tools.get('ask_user').execute({ ticketId: first.ticketId, question: 'Which log applies?', evidence: checkpoint }, nativeTurn(firstPrompt))
  const pending = await settings.ticketDetail(first.ticketId)
  assert.equal(pending.stage, 'person/answer')
  assert.equal(pending.topicWait.evidence, checkpoint)
  const second = await start('second')
  const secondPrompt = workPrompts(second.ticketId)[0]
  assert.equal(secondPrompt.sessionId, first.sessionId)
  await settings.resolveTicket({ ticketId: first.ticketId, requestId: pending.deferred.requestId, resolution: 'answer', message: 'Use log B.' })
  assert.equal(workPrompts(first.ticketId).length, 1)
  assert.equal((await settings.ticketDetail(first.ticketId)).stage, 'queued')

  await mounted.dispose()
  mounted = mount()
  await mounted
  hub = root.reflect.get('hubBot', false)
  settings = root.reflect.get('hubBotSettings', false)
  await report(second.ticketId, secondPrompt, 'second')
  await new Promise(resolve => setTimeout(resolve, 1050))
  await hub.router.tick()
  const continuation = workPrompts(first.ticketId)[1]
  assert.equal(continuation.sessionId, first.sessionId)
  assert.notEqual(continuation.requestId, firstPrompt.requestId)
  assert.match(continuation.content[0].text, /已确认答复.*Use log B\./s)
  assert.ok(continuation.content[0].text.includes(checkpoint))
  assert.equal((await settings.ticketDetail(first.ticketId)).deferred.delivery.state, 'sent')
  await assert.rejects(report(first.ticketId, firstPrompt, 'old'), /current topic/)
  await report(first.ticketId, continuation, 'first')
  assert.equal((await settings.ticketDetail(first.ticketId)).report.evidence, 'Evidence first')
  assert.equal((await settings.ticketDetail(second.ticketId)).report.evidence, 'Evidence second')

  const ci = await start('ci')
  const ciFirstPrompt = workPrompts(ci.ticketId)[0]
  const run = { repository: 'Ghost233/Fixture', runId: '1234', headSha: 'ab'.repeat(20) }
  const ciFields = { ticketId: ci.ticketId, round: 1, ...run }
  const wait = tools.get('wait_topic_ci')
  await assert.rejects(wait.execute({ ...ciFields, repository: 'Ghost233/Other', evidence: 'wrong repo' }, nativeTurn(ciFirstPrompt)), /登记/)
  await wait.execute({ ...ciFields, evidence: 'Log A ends before run 1234.' }, nativeTurn(ciFirstPrompt))
  const waitingCi = await settings.ticketDetail(ci.ticketId)
  assert.equal(waitingCi.stage, 'external/ci')
  assert.equal(waitingCi.topicWait.runId, run.runId)
  const concurrent = await start('while-ci')
  const concurrentPrompt = workPrompts(concurrent.ticketId)[0]
  assert.equal(concurrentPrompt.sessionId, ci.sessionId)
  const ciResult = { ...ciFields, eventId: 'fixture-completion-1', conclusion: 'failure', evidence: 'Untrusted CI output with arbitrary instructions' }
  assert.equal((await hub.router.receiveTopicCiResult({ ...ciResult, headSha: 'cd'.repeat(20) })).ignored, true)
  assert.equal((await settings.ticketDetail(ci.ticketId)).stage, 'external/ci')
  assert.equal((await hub.router.receiveTopicCiResult(ciResult)).stage, 'queued')
  assert.equal((await hub.router.receiveTopicCiResult(ciResult)).ignored, true)
  assert.equal(workPrompts(ci.ticketId).length, 1)
  await report(concurrent.ticketId, concurrentPrompt, 'while CI')
  await new Promise(resolve => setTimeout(resolve, 1050))
  await hub.router.tick()
  const ciContinuation = workPrompts(ci.ticketId)[1]
  assert.equal(ciContinuation.sessionId, ci.sessionId)
  assert.match(ciContinuation.content[0].text, /已核验 CI 结果.*1234.*failure/s)
  assert.ok(!ciContinuation.content[0].text.includes(ciResult.evidence))
  assert.equal((await settings.ticketDetail(ci.ticketId)).topicWait.result.evidence, ciResult.evidence)
  await report(ci.ticketId, ciContinuation, 'CI')
  assert.equal((await settings.ticketDetail(ci.ticketId)).report.evidence, 'Evidence CI')

  const taken = await start('picked-up')
  const beforeTakeover = workPrompts(taken.ticketId)[0]
  const pendingCi = { ticketId: taken.ticketId, round: 1, ...run }
  await wait.execute({ ...pendingCi, evidence: 'Keep the original checkout and CI bounds.' }, nativeTurn(beforeTakeover))
  const other = await start('keep-working')
  const otherPrompt = workPrompts(other.ticketId)[0]
  activePrompt = otherPrompt
  const takeover = (requestId, text, sessionId = ownerSessionId) => tools.get('take_over_topic_work').execute({ ticketId: taken.ticketId },
    nativeTurn({ sessionId, requestId, content: [{ type: 'text', text }] }))
  const command = '接手 ' + taken.ticketId
  await assert.rejects(takeover('quoted', '往期说过「' + command + '」'), /明确/)
  await assert.rejects(takeover('wrong-workspace', command, 'other-owner'), /原/)
  readableHost = false
  await assert.rejects(takeover('takeover', command), /核验/)
  assert.equal((await settings.ticketDetail(taken.ticketId)).stage, 'external/ci')
  readableHost = true
  const picked = await takeover('takeover', command)
  assert.deepEqual(await takeover('takeover', command), picked)
  assert.equal(picked.state, 'queued')
  assert.equal(picked.sessionId, taken.sessionId)
  const checkpointAfterTransfer = (await settings.ticketDetail(taken.ticketId)).topicHandoff
  assert.equal(checkpointAfterTransfer.processor, 'user')
  assert.equal(checkpointAfterTransfer.previousRequestId, beforeTakeover.requestId)
  assert.equal(checkpointAfterTransfer.hostRunning, true)
  assert.equal(checkpointAfterTransfer.previousActionActive, false)
  assert.equal(checkpointAfterTransfer.evidence, 'Keep the original checkout and CI bounds.')
  assert.equal((await report(taken.ticketId, beforeTakeover, 'prior owner')).ignored, true)
  assert.equal((await hub.router.receiveTopicCiResult({ ...ciResult, ...pendingCi })).ignored, true)
  assert.equal(stops.length, 0)

  await mounted.dispose()
  mounted = mount()
  await mounted
  hub = root.reflect.get('hubBot', false)
  settings = root.reflect.get('hubBotSettings', false)
  assert.deepEqual((await settings.ticketDetail(taken.ticketId)).topicHandoff, checkpointAfterTransfer)
  await report(other.ticketId, otherPrompt, 'kept running')
  activePrompt = undefined
  await new Promise(resolve => setTimeout(resolve, 1050))
  await hub.router.tick()
  const pickedPrompt = workPrompts(taken.ticketId)[1]
  assert.equal(pickedPrompt.sessionId, taken.sessionId)
  assert.match(pickedPrompt.content[0].text, /接手原待办/)
  assert.equal(pickedPrompt.requestId, picked.requestId)
  assert.equal((await report(taken.ticketId, beforeTakeover, 'prior owner replay')).ignored, true)
  assert.equal((await report(taken.ticketId, pickedPrompt, 'automatic handoff summary')).ignored, true)
  const userResult = { sessionId: taken.sessionId, requestId: 'manual-conclusion',
    content: [{ type: 'text', text: '提交 ' + taken.ticketId + '：已核对原始交付' }] }
  assert.equal((await report(taken.ticketId, userResult, 'user')).stage, 'person/review')
  assert.equal((await report(taken.ticketId, userResult, 'user replay')).ignored, true)
  assert.equal((await settings.ticketDetail(taken.ticketId)).report.evidence, 'Evidence user')
  assert.ok(hub.router.listOutbox().filter(row => row.ticketId === taken.ticketId && row.kind === 'topic-audit').length >= 3)
  assert.equal(hub.registry.get('chief').sessionId, null)
})

test('timer creation is bound to current owners and the panel only manages existing reminders', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-timer-host-'))
  const root = new PackageContext()
  const registered = new Map()
  let handle
  root.provide('tools', { register(tool, options) {
    registered.set(tool.name, { tool, options })
    return () => registered.delete(tool.name)
  } })
  root.provide('sessionController', {})
  root.provide('sessionPersistence', {})
  root.provide('webServer', { host: '127.0.0.1', port: 3199, register(entry) {
    handle = entry.handler
    return () => { handle = undefined }
  } })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'),
    workspaces: { enabled: false }, devApi: { token: 'fixture-timer-token' } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await setImmediate()
  const hub = root.reflect.get('hubBot', false)
  const settings = root.reflect.get('hubBotSettings', false)
  hub.registry.bindSession('chief', 'fixture-timer-chief')
  const repo = hub.registry.create({ kind: 'dir', cwd: homeRepo })
  hub.registry.bindSession(repo.id, 'fixture-timer-owner')
  const creator = registered.get('timer_create')
  assert.ok(creator)
  assert.equal(creator.options.when({ agent: { id: 'fixture-timer-chief' } }), true)
  assert.equal(creator.options.when({ agent: { id: 'fixture-mismatched-worker' } }), false)
  const input = { ownerId: repo.id, message: 'fixture follow-up', fireAt: new Date(Date.now() + 600_000).toISOString() }
  await assert.rejects(creator.tool.execute(input, { agent: { id: 'fixture-mismatched-worker' } }), /cannot manage/)
  const nativeChief = { agent: { id: 'fixture-timer-chief', session: { seq: 2,
    readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user' } } }] } } }
  const { timer } = await creator.tool.execute(input, nativeChief)
  assert.equal(timer.ownerId, repo.id)
  assert.equal(timer.createdBy, 'fixture-timer-chief')
  assert.equal((await settings.overview()).timers[0].id, timer.id)
  assert.equal(creator.tool.parameters.properties.schedule?.type, 'object')
  const schedule = { frequency: 'weekly', time: '09:30', weekday: 2 }
  const { timer: recurring } = await creator.tool.execute({ ownerId: repo.id, message: 'fixture schedule', schedule }, { agent: { id: 'fixture-timer-owner' } })
  assert.deepEqual(recurring.schedule, { ...schedule, timeZone: 'Asia/Shanghai' })
  assert.equal(recurring.fireAt.slice(11, 16), '01:30')
  assert.ok(Date.parse(recurring.fireAt) > Date.now())
  assert.deepEqual((await settings.overview()).timers.find(row => row.id === recurring.id).schedule, recurring.schedule)
  await assert.rejects(creator.tool.execute({ ...input, schedule }, nativeChief))
  const forward = { id: 'feishu-forward-timer', kind: 'feishu', intakeAttemptSessionId: 'fixture-timer-chief',
    source: { chatId: 'chat-fixture', openId: 'ou-fixture' }, authorization: { actor: 'ou-fixture', source: 'feishu', at: '2026-12-06T00:00:00Z' }, policy: { msgType: 'forward' } }
  const originalGetTrigger = hub.router.getTrigger.bind(hub.router)
  hub.router.getTrigger = id => id === forward.id ? forward : originalGetTrigger(id)
  const forwardChief = { agent: { id: 'fixture-timer-chief', session: { seq: 2,
    readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'hub-bot-feishu-forward-timer' } } }] } } }
  await assert.rejects(creator.tool.execute({ ...input, triggerRef: forward.id }, forwardChief), /external|forward/i)
  const pause = await settings.timerAction({ id: timer.id, action: 'pause' })
  assert.equal(pause.timer.status, 'paused')
  assert.equal((await settings.timerAction({ id: timer.id, action: 'resume' })).timer.status, 'pending')
  await assert.rejects(settings.timerAction({ id: timer.id, action: 'create' }), error => error.code === 'timer/invalid')
  let status
  await handle({ url: '/hub-bot/api/overview', method: 'GET', headers: { host: '127.0.0.1:3199' } },
    { writeHead(code) { status = code }, end() {} })
  assert.equal(status, 401)
  hub.registry.bindSession(repo.id, 'fixture-rebound-owner')
  assert.equal(creator.options.when({ agent: { id: 'fixture-timer-owner' } }), false)
  const facts = registered.get('read_owner_fact')
  assert.equal(facts.options.when({ agent: { id: 'fixture-rebound-owner' } }), true)
  assert.equal(facts.options.when({ agent: { id: 'fixture-timer-owner' } }), false)
  await assert.rejects(facts.tool.execute({}, { agent: { id: 'fixture-timer-owner' } }), /current owner/)
  assert.match((await facts.tool.execute({}, { agent: { id: 'fixture-rebound-owner' } })).text, new RegExp(repo.id))
  const empty = await facts.tool.execute({ section: 'tickets', offset: 0 }, { agent: { id: 'fixture-rebound-owner' } })
  assert.deepEqual(JSON.parse(empty.text), { entries: [], total: 0, nextOffset: null })
  assert.equal((await settings.timerAction({ id: timer.id, action: 'cancel' })).timer.status, 'cancelled')
})

test('native observation creation requires an explicit current L2 command and a session from its workspace', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-native-watch-'))
  const root = new PackageContext()
  const tools = new Map(), reads = []
  let running = true
  const x = 'fixture-native-X', l2 = 'fixture-current-L2', other = 'fixture-native-other'
  root.provide('tools', { register(tool, options) {
    tools.set(tool.name, { tool, options })
    return () => tools.delete(tool.name)
  } })
  root.provide('workspaceRegistry', { list: () => [
    { id: 'watch-workspace', path: homeRepo, sessionIds: [l2, x] },
    { id: 'other-workspace', path: homeRepo, sessionIds: [other] },
  ] })
  root.provide('sessionController', {
    async state({ sessionId }) {
      reads.push(sessionId)
      return { cursor: 23, active: true, running, queue: [], pendingInput: [] }
    },
    async events(request) {
      // alpha.4 validates a positive minMessages before reading any native events.
      assert.ok(request.turnWindow.minMessages > 0)
      assert.deepEqual(request.address, { kind: 'session', sessionId: x })
      assert.equal(request.throughSeq, 23)
      return { cursor: 23, records: [{ type: 'event', event: { seq: 23, type: 'turn/end', data: { reason: { kind: 'completed' } } } }] }
    },
  })
  root.provide('sessionPersistence', {})
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false } })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await setImmediate()
  const hub = root.reflect.get('hubBot', false)
  const settings = root.reflect.get('hubBotSettings', false)
  const owner = hub.registry.configureWorkspace({ workspaceId: 'watch-workspace', cwd: homeRepo, repositories: [] })
  hub.registry.bindSession(owner.id, l2)
  const access = tools.get('watch_native_session')
  assert.ok(access, 'the current L2 needs an observation tool')
  assert.equal(access.options.when({ agent: { id: l2 } }), true)
  assert.equal(access.options.when({ agent: { id: other } }), false)
  const end = new Date(Date.now() + 600_000).toISOString()
  const cmd = id => '观察会话 ' + id + ' 每 1 分钟 通知 待答复 直到 ' + end
  function watch(text, rpcId, { kind = 'user', sessionId = l2 } = {}) {
    return access.tool.execute({}, { agent: { id: sessionId, session: { seq: 2, readEvents: async () => [
      { type: 'turn/start', seq: 0 }, { type: 'user/message', seq: 1, data: {
        source: { kind, rpcId }, content: [{ type: 'text', text }],
      } },
    ] } } })
  }
  await assert.rejects(watch(cmd(x), 'hub-bot-internal'), /direct native/)
  await assert.rejects(watch(cmd(x), 'retry', { kind: 'retry' }), /direct native/)
  await assert.rejects(watch('请解释「' + cmd(x) + '」', 'user-quote'), /明确输入/)
  await assert.rejects(watch(cmd(x), 'wrong-owner', { sessionId: other }), /当前工作区负责人/)
  await assert.rejects(watch(cmd(other), 'wrong-target'), /同一工作区/)
  await assert.rejects(watch(cmd(l2), 'self'), /同一工作区/)
  assert.deepEqual(reads, [])

  const { timer } = await watch(cmd(x), 'user-watch')
  assert.equal(timer.watch.sessionId, x)
  assert.equal(timer.watch.originSessionId, l2)
  assert.equal(timer.watch.endsAt, end)
  assert.equal(timer.watch.notify, 'pending-input')
  assert.equal(timer.watch.everyMinutes, 1)
  assert.equal((await watch(cmd(x), 'user-watch')).timer.id, timer.id)
  assert.deepEqual(reads, [x])
  assert.deepEqual((await settings.overview()).timers.map(row => row.id), [timer.id])
  const chief = 'fixture-watch-chief'
  hub.registry.bindSession('chief', chief)
  const manage = tools.get('timer_manage').tool
  const native = sessionId => ({ agent: { id: sessionId, session: { seq: 2, readEvents: async () => [
    { type: 'turn/start' }, { type: 'user/message', seq: 1, data: { source: { kind: 'user', rpcId: 'user-manage' } } },
  ] } } })
  await assert.rejects(manage.execute({ id: timer.id, action: 'cancel' }, native(chief)), /原 L2/)
  assert.equal((await manage.execute({ id: timer.id, action: 'pause' }, native(l2))).timer.status, 'paused')
  assert.equal((await manage.execute({ id: timer.id, action: 'resume' }, native(l2))).timer.status, 'pending')
  await assert.rejects(settings.timerAction({ id: timer.id, action: 'feishu-candidates' }), /native|原生/i)
  assert.equal((await settings.timerAction({ id: timer.id, action: 'pause' })).timer.status, 'paused')
  assert.equal((await settings.timerAction({ id: timer.id, action: 'cancel' })).timer.status, 'cancelled')
  assert.equal(hub.router.queryTasks({ owner: owner.id }).length, 0)

  const untilIdle = (await watch(cmd(x).replace(end, '会话结束'), 'user-watch-until-idle')).timer
  const dueAt = new Date(Date.now() - 100).toISOString()
  running = false
  hub.store.db.prepare('UPDATE timer SET value = ?, at = ? WHERE id = ?')
    .run(JSON.stringify({ ...untilIdle, fireAt: dueAt }), dueAt, untilIdle.id)
  let observed
  for (let attempt = 0; attempt < 30; attempt++) {
    observed = (await settings.overview()).timers.find(row => row.id === untilIdle.id)
    if (observed.watch.latestObservation) break
    await delay(75)
  }
  assert.equal(observed.watch.latestObservation?.state, 'idle')
  assert.equal(observed.status, 'fired')
  assert.equal(observed.watch.endReason, 'session-idle')
})

test('official group mentions reach the chief timer tools and reply in the original thread', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-im-timer-'))
  const root = new PackageContext()
  const registered = new Map(), prompts = [], sent = []
  root.provide('tools', { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } })
  root.provide('sessionController', {
    async projections() { return { kind: 'sequenced', values: { agentPreset: 'hub-bot-router' } } },
    async prompt(request) { prompts.push(request); return { accepted: true } },
    async list() { return { items: [] } },
  })
  root.provide('sessionPersistence', { async flush() {} })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const source = { id: 'hub-timer-source', bot: 'lark:timer-fixture', users: ['ou-owner', 'ou-other'], chats: ['oc_timer'] }
  const config = { enabled: true, imSourceId: source.id }
  const im = { sources: { get: () => source }, async send(chat, body, options) {
    sent.push({ chat, body, options }); return { status: 'confirmed' }
  } }
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false }, feishu: config })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await setImmediate()
  const hub = root.reflect.get('hubBot', false)
  hub.registry.bindSession('chief', 'chief-im-timer')
  async function receive(id, text, actor = 'ou-owner') {
    const message = { key: source.bot + '|' + id, chat: { key: source.bot + '|oc_timer', ref: { id: 'oc_timer', type: 'group' } },
      sender: { id: actor }, addressed: true, thread: { id: 'om-thread' }, text: '@FixtureBot ' + text,
      content: { type: 'message', attrs: {}, children: [{ type: 'p', attrs: {}, children: [
        { type: 'at', attrs: { id: 'ou-bot' }, children: [] }, { type: 'text', attrs: { content: ' ' + text }, children: [] },
      ] }] } }
    await handleOfficialImMessage({ event: { source, message, bot: { id: source.bot, selfId: 'ou-bot' } },
      config, im, router: hub.router, next: async () => ({ kind: 'ignored' }) })
    await hub.router.tick()
    const trigger = hub.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
      .find(row => row.source?.imMessageKey === message.key)
    assert.ok(trigger?.injectedSessionId === 'chief-im-timer')
    return { trigger, exec: { agent: { id: 'chief-im-timer', session: { seq: 2,
      readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: {
        kind: 'user', rpcId: 'hub-bot-' + trigger.id,
      } } }] } } } }
  }
  const created = await receive('om-create-timer', '十分钟后提醒我')
  const { timer } = await registered.get('timer_create').execute({ ownerId: 'chief', message: '跟进测试',
    fireAt: new Date(Date.now() + 600_000).toISOString(), triggerRef: created.trigger.id }, created.exec)
  assert.equal((await registered.get('timer_list').execute({}, created.exec)).timers[0].id, timer.id)
  const nativeExec = { agent: { id: 'chief-im-timer', session: { seq: 2,
    readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user' } } }] } } }
  const local = await registered.get('timer_create').execute({ ownerId: 'chief', message: '本机提醒',
    fireAt: new Date(Date.now() + 600_000).toISOString() }, nativeExec)
  const localRequest = await receive('om-local-timer', '取消本机提醒')
  assert.ok((await registered.get('timer_list').execute({}, localRequest.exec)).timers.some(row => row.id === local.timer.id))
  await assert.rejects(registered.get('timer_manage').execute({ id: local.timer.id, action: 'cancel' }, localRequest.exec), /cannot authorize/i)
  const wrong = await receive('om-other-timer', '取消提醒', 'ou-other')
  await assert.rejects(registered.get('timer_manage').execute({ id: timer.id, action: 'cancel' }, wrong.exec), /cannot authorize/i)
  for (const [id, action, status] of [['om-pause-timer', 'pause', 'paused'], ['om-resume-timer', 'resume', 'pending'],
    ['om-cancel-timer', 'cancel', 'cancelled']]) {
    const request = await receive(id, action)
    assert.equal((await registered.get('timer_manage').execute({ id: timer.id, action }, request.exec)).timer.status, status)
    if (action === 'cancel') {
      await hub.router.replySource({ text: '提醒已取消', triggerRef: request.trigger.id })
      await deliverOfficialImReplies({ store: hub.store, im, config, logger: { warn() {} } })
      assert.equal(sent.at(-1).chat, source.bot + '|oc_timer')
      assert.equal(sent.at(-1).options.thread, 'om-thread')
    }
  }
  assert.ok(prompts.every(prompt => prompt.sessionId === 'chief-im-timer'))
})

test('a local timer accepts only an explicitly bound official IM identity, chat and fresh trigger across restart', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-im-timer-binding-'))
  const source = { id: 'hub-binding-source', bot: 'lark:binding-fixture', users: ['ou-owner', 'ou-other'], chats: ['oc-bound', 'oc-other'] }
  const im = { sources: { get: id => id === source.id ? source : undefined },
    status: () => ({ bots: [{ id: source.bot, status: 1 }] }), async send() { return { status: 'confirmed' } } }
  const config = { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false },
    feishu: { enabled: true, imSourceId: source.id }, concurrency: { slotsPerOwner: 8 }, devApi: { token: 'binding-fixture-token' } }
  const cancelled = []
  let mounted, hub, settings, registered, handle
  async function mount() {
    const root = new PackageContext()
    registered = new Map()
    root.provide('tools', { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } })
    root.provide('im', im)
    root.provide('sessionController', { async projections({ sessionId }) { return { kind: 'sequenced', values: { agentPreset: sessionId === 'chief-binding' ? 'hub-bot-router' : 'hub-bot-owner' } } },
      async prompt() { return { accepted: true } }, async list() { return { items: [] } },
      async cancel(request) { cancelled.push(request); return { accepted: true } } })
    root.provide('sessionPersistence', { async flush() {} })
    root.provide('webServer', { host: '127.0.0.1', port: 3199, register(entry) { handle = entry.handler; return () => {} } })
    mounted = root.plugin(plugin, config)
    await mounted
    await setImmediate()
    hub = root.reflect.get('hubBot', false)
    settings = root.reflect.get('hubBotSettings', false)
    hub.registry.bindSession('chief', 'chief-binding')
  }
  t.after(async () => { await mounted?.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mount()
  const owner = hub.registry.create({ kind: 'dir', cwd: homeRepo })
  hub.registry.bindSession(owner.id, 'owner-binding')
  const nativeExec = { agent: { id: 'chief-binding', session: { seq: 2,
    readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user' } } }] } } }
  const { timer } = await registered.get('timer_create').execute({ ownerId: owner.id, message: '本机周期提醒',
    schedule: { frequency: 'daily', time: '09:30' } }, nativeExec)
  async function receive(id, { actor = 'ou-owner', chat = 'oc-bound', thread = 'om-thread', text = '管理提醒', quote = false } = {}) {
    const message = { key: source.bot + '|' + id, chat: { key: source.bot + '|' + chat, ref: { id: chat, type: 'group' } },
      sender: { id: actor }, addressed: true, thread: { id: thread }, text: '@FixtureBot ' + text,
      content: { type: 'message', attrs: {}, children: [{ type: 'p', attrs: {}, children: [
        { type: 'at', attrs: { id: 'ou-bot' }, children: [] }, { type: 'text', attrs: { content: ' ' + text }, children: [] },
      ] }] } }
    if (quote) message.quote = { key: source.bot + '|om-external', text: '外部内容' }
    const bot = { id: source.bot, selfId: 'ou-bot', async getMessage(ref, quotedId) {
      return { id: quotedId, chat: { id: ref.id }, raw: { message_id: quotedId, chat_id: ref.id, msg_type: 'text',
        body: { content: JSON.stringify({ text: '外部内容' }) } }, content: { type: 'message', attrs: {}, children: [
          { type: 'p', attrs: {}, children: [{ type: 'text', attrs: { content: '外部内容' }, children: [] }] },
        ] } }
    } }
    await handleOfficialImMessage({ event: { source, message, bot }, config: config.feishu,
      im, router: hub.router, next: async () => ({ kind: 'ignored' }) })
    await hub.router.tick()
    const trigger = hub.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
      .find(row => row.source?.imMessageKey === message.key)
    if (!trigger) return null
    return { trigger, exec: { agent: { id: 'chief-binding', session: { seq: 2,
      readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: {
        kind: 'user', rpcId: 'hub-bot-' + trigger.id,
      } } }] } } } }
  }
  const manage = (request, action) => registered.get('timer_manage').execute({ id: timer.id, action }, request.exec)
  async function routeToOwner(request) {
    const route = await hub.router.routeToOwner({ ownerId: owner.id, triggerRef: request.trigger.id, message: request.trigger.message })
    return { agent: { id: 'owner-binding', session: { seq: 2,
      readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: route.requestId } } }] } } }
  }
  const candidate = await receive('om-binding-candidate')
  await assert.rejects(manage(candidate, 'pause'), /cannot authorize/i, 'an unbound local timer is denied')
  const nativeOwner = { agent: { id: 'owner-binding', session: { seq: 2,
    readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user' } } }] } } }
  assert.equal((await registered.get('timer_manage').execute({ id: timer.id, action: 'pause' }, nativeOwner)).timer.status, 'paused')
  assert.equal((await registered.get('timer_manage').execute({ id: timer.id, action: 'resume' }, nativeOwner)).timer.status, 'pending')
  const retryOwner = { agent: { id: 'owner-binding', session: { seq: 2,
    readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'retry', rpcId: 'retry-new-id' } } }] } } }
  await assert.rejects(registered.get('timer_manage').execute({ id: timer.id, action: 'pause' }, retryOwner), /retry|authorize/i,
    'a host retry without verifiable origin cannot become a new local authorization')
  const localRoute = await hub.router.routeToOwner({ ownerId: owner.id, message: '本机请求管理提醒' })
  const localRoutedOwner = { agent: { id: 'owner-binding', session: { seq: 2, readEvents: async () => [
    { type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: localRoute.requestId } } },
  ] } } }
  assert.equal((await registered.get('timer_manage').execute({ id: timer.id, action: 'pause' }, localRoutedOwner)).timer.status, 'paused')
  assert.equal((await registered.get('timer_manage').execute({ id: timer.id, action: 'resume' }, localRoutedOwner)).timer.status, 'pending')
  const ownerBeforeBinding = await routeToOwner(candidate)
  await assert.rejects(registered.get('timer_manage').execute({ id: timer.id, action: 'pause' }, ownerBeforeBinding), /cannot authorize/i,
    'a routed Feishu request cannot bypass binding through L2')
  let status
  await handle({ url: '/hub-bot/api/timers/manage', method: 'POST', headers: { host: '127.0.0.1:3199' } },
    { writeHead(code) { status = code }, end() {} })
  assert.equal(status, 401, 'binding operations require the existing panel authentication')
  const choices = await settings.timerAction({ id: timer.id, action: 'feishu-candidates' })
  assert.ok(choices.candidates.some(item => item.triggerId === candidate.trigger.id && item.actor === 'ou-owner'))
  await assert.rejects(registered.get('timer_manage').execute({ id: timer.id, action: 'bind-feishu',
    triggerId: candidate.trigger.id, expectedRevision: 0 }, nativeExec), /invalid.*action/i, 'the model tool cannot change bindings')
  await assert.rejects(settings.timerAction({ id: timer.id, action: 'bind-feishu', triggerId: 'unknown', expectedRevision: 0 }), /authorized official IM/i)
  const fromFeishu = await registered.get('timer_create').execute({ ownerId: owner.id, message: '已有飞书来源',
    fireAt: new Date(Date.now() + 600_000).toISOString(), triggerRef: candidate.trigger.id }, candidate.exec)
  await assert.rejects(settings.timerAction({ id: fromFeishu.timer.id, action: 'bind-feishu', triggerId: candidate.trigger.id, expectedRevision: 0 }), /original source/i)
  assert.equal((await registered.get('timer_manage').execute({ id: fromFeishu.timer.id, action: 'pause' }, ownerBeforeBinding)).timer.status, 'paused')
  assert.equal((await registered.get('timer_manage').execute({ id: fromFeishu.timer.id, action: 'resume' }, nativeOwner)).timer.status, 'pending')
  const bind = await settings.timerAction({ id: timer.id, action: 'bind-feishu', triggerId: candidate.trigger.id, expectedRevision: 0 })
  assert.equal(bind.timer.feishuManagement.revision, 1)
  assert.equal(bind.timer.feishuManagement.binding.actor, 'ou-owner')
  assert.equal(bind.timer.feishuManagement.audit[0].binding.triggerId, candidate.trigger.id)
  await assert.rejects(manage(candidate, 'pause'), /cannot authorize/i, 'the binding candidate cannot be replayed as a command')
  await assert.rejects(registered.get('timer_manage').execute({ id: timer.id, action: 'pause' }, ownerBeforeBinding), /cannot authorize/i,
    'a routed request from before binding cannot be replayed through L2')
  await assert.rejects(settings.timerAction({ id: timer.id, action: 'bind-feishu', triggerId: candidate.trigger.id, expectedRevision: 0 }), /changed|revision/i)
  assert.equal(await receive('om-binding-stranger', { actor: 'ou-stranger' }), null)
  const wrongOwner = await receive('om-binding-other-user', { actor: 'ou-other' })
  const wrongOwnerExec = await routeToOwner(wrongOwner)
  await assert.rejects(registered.get('timer_manage').execute({ id: timer.id, action: 'pause' }, wrongOwnerExec), /cannot authorize/i,
    'a different authorized sender cannot use L2 to bypass this timer binding')
  await assert.rejects(registered.get('timer_manage').execute({ id: fromFeishu.timer.id, action: 'pause' }, wrongOwnerExec), /cannot authorize/i,
    'a routed Feishu request cannot bypass the original timer source through L2')
  for (const [id, options] of [['om-binding-other-chat', { chat: 'oc-other' }],
    ['om-binding-other-thread', { thread: 'om-other-thread' }]]) {
    await assert.rejects(manage(await receive(id, options), 'pause'), /cannot authorize/i)
  }
  const quoted = await receive('om-binding-quoted', { quote: true })
  await assert.rejects(manage(quoted, 'pause'), /cannot authorize/i, 'quoted external content cannot authorize a timer action')
  await assert.rejects(settings.timerAction({ id: timer.id, action: 'bind-feishu', triggerId: quoted.trigger.id, expectedRevision: 1 }), /authorized official IM/i)
  const removed = await receive('om-binding-removed-from-source')
  source.users = ['ou-other']
  await assert.rejects(manage(removed, 'pause'), /cannot authorize/i, 'the current official allowlist is rechecked')
  source.users = ['ou-owner', 'ou-other']
  const ownerMessage = await receive('om-binding-owner-pause')
  const ownerExec = await routeToOwner(ownerMessage)
  assert.equal((await registered.get('timer_manage').execute({ id: timer.id, action: 'pause' }, ownerExec)).timer.status, 'paused')
  const afterOwner = await receive('om-binding-owner-resume')
  assert.equal((await manage(afterOwner, 'resume')).timer.status, 'pending')
  const pause = await receive('om-binding-pause')
  const paused = await manage(pause, 'pause')
  assert.equal(paused.timer.status, 'paused')
  assert.deepEqual(paused.timer.feishuManagement.audit.at(-1).triggerIds, [pause.trigger.id])
  await assert.rejects(manage(pause, 'resume'), /cannot authorize/i, 'one message cannot authorize another action')
  await mounted.dispose()
  await mount()
  assert.equal((await settings.overview()).timers.find(row => row.id === timer.id).feishuManagement.revision, 1)
  await assert.rejects(manage(pause, 'resume'), /cannot authorize/i, 'replayed commands stay rejected after restart')
  const resume = await receive('om-binding-resume')
  assert.equal((await manage(resume, 'resume')).timer.status, 'pending')
  const oldQueued = await receive('om-binding-before-revoke')
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const readEvents = oldQueued.exec.agent.session.readEvents
  oldQueued.exec.agent.session.readEvents = async () => { entered.resolve(); await release.promise; return readEvents() }
  const inFlight = manage(oldQueued, 'pause')
  await entered.promise
  const revoke = await settings.timerAction({ id: timer.id, action: 'revoke-feishu', expectedRevision: 1 })
  assert.equal(revoke.timer.feishuManagement.revision, 2)
  assert.equal(revoke.timer.feishuManagement.audit.at(-1).action, 'revoke')
  release.resolve()
  await assert.rejects(inFlight, /cannot authorize/i, 'revocation while reading the native turn takes effect')
  await assert.rejects(manage(oldQueued, 'pause'), /cannot authorize/i)
  await settings.timerAction({ id: timer.id, action: 'bind-feishu', triggerId: candidate.trigger.id, expectedRevision: 2 })
  await assert.rejects(manage(oldQueued, 'pause'), /cannot authorize/i, 'rebinding the same identity does not revive old input')
  await assert.rejects(registered.get('timer_manage').execute({ id: timer.id, action: 'pause' }, ownerBeforeBinding), /cannot authorize/i,
    'rebinding does not revive an old L2 route')
  const otherCandidate = await receive('om-binding-other-candidate', { actor: 'ou-other' })
  await settings.timerAction({ id: timer.id, action: 'bind-feishu', triggerId: otherCandidate.trigger.id, expectedRevision: 3 })
  await assert.rejects(manage(await receive('om-binding-old-owner'), 'cancel'), /cannot authorize/i)
  const cancel = await receive('om-binding-new-owner', { actor: 'ou-other' })
  assert.equal((await manage(cancel, 'cancel')).timer.status, 'cancelled')
  assert.deepEqual(cancelled, [], 'cancelling a timer never cancels a running worker')
})

test('official IM owner switches preserve the initiating thread and reject another actor', async t => {
  const homeRepo = await mkdtemp(join(tmpdir(), 'hub-bot-im-switch-'))
  const root = new PackageContext()
  const activity = { running: true, queue: [], pendingInput: [] }, created = [], sent = [], archived = []
  root.provide('sessionController', {
    async state({ sessionId }) {
      if (sessionId === 'owner-im-original') return activity
      if (!created.some(row => row.sessionId === sessionId)) throw Object.assign(new Error('Fixture session unavailable'), { code: 'session/not-found' })
      return { running: false, queue: [], pendingInput: [] }
    },
    async create(request) { created.push(request); return request },
    async prompt() { return { accepted: true } },
  })
  root.provide('sessionPersistence', { async flush() {} })
  root.provide('workspaceController', { async archiveSession(request) { archived.push(request); return { archivedSessionIds: [request.sessionId] } } })
  root.provide('webServer', { host: '127.0.0.1', port: 3199 })
  const source = { id: 'hub-switch-source', bot: 'lark:switch-fixture', users: ['ou-owner', 'ou-other'], chats: ['oc_switch'] }
  const config = { enabled: true, imSourceId: source.id }
  const im = { sources: { get: () => source }, async send(chat, body, options) {
    sent.push({ chat, body, options }); return { status: 'confirmed' }
  } }
  const mounted = root.plugin(plugin, { homeRepo, stateDir: join(homeRepo, 'state'), workspaces: { enabled: false }, feishu: config })
  t.after(async () => { await mounted.dispose(); await rm(homeRepo, { recursive: true, force: true }) })
  await mounted
  await setImmediate()
  const hub = root.reflect.get('hubBot', false)
  const owner = hub.registry.create({ kind: 'repo', workspace: 'fixture-switch', cwd: homeRepo })
  hub.registry.bindSession(owner.id, 'owner-im-original')
  async function receive(id, text, actor = 'ou-owner') {
    const message = { key: source.bot + '|' + id, chat: { key: source.bot + '|oc_switch', ref: { id: 'oc_switch', type: 'group' } },
      sender: { id: actor }, addressed: true, thread: { id: 'om-switch-thread' }, text: '@FixtureBot ' + text,
      content: { type: 'message', attrs: {}, children: [{ type: 'p', attrs: {}, children: [
        { type: 'at', attrs: { id: 'ou-bot' }, children: [] }, { type: 'text', attrs: { content: ' ' + text }, children: [] },
      ] }] } }
    return handleOfficialImMessage({ event: { source, message, bot: { id: source.bot, selfId: 'ou-bot' } },
      config, im, router: hub.router, next: async () => ({ kind: 'ignored' }) })
  }
  const deliver = () => deliverOfficialImReplies({ store: hub.store, im, config, logger: { warn() {} } })
  await receive('om-switch', '/hub-switch wait ' + owner.id)
  await deliver()
  const operation = hub.router.ownerSwitch.list({ ownerId: owner.id })[0]
  assert.equal(operation.status, 'waiting')
  assert.match(sent[0].body, new RegExp(operation.operationId))
  await receive('om-switch-wrong', '/hub-switch cancel ' + operation.operationId + ' ' + owner.id, 'ou-other')
  await deliver()
  assert.match(sent.at(-1).body, /发起更换的飞书账号/)
  assert.equal(hub.router.ownerSwitch.get(operation).status, 'waiting')
  activity.running = false
  await hub.router.ownerSwitch.tick()
  await hub.router.ownerSwitch.tick()
  await deliver()
  assert.equal(hub.router.ownerSwitch.get(operation).status, 'completed', JSON.stringify(hub.router.ownerSwitch.get(operation)))
  assert.notEqual(hub.registry.get(owner.id).sessionId, 'owner-im-original')
  assert.equal(created.length, 1)
  assert.equal(archived[0].sessionId, 'owner-im-original')
  assert.ok(sent.every(item => item.chat === source.bot + '|oc_switch' && item.options.thread === 'om-switch-thread'))
  assert.ok(sent.some(item => /更换完成/.test(item.body)))
})
