import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.js'
import { OwnerRegistry } from '../src/registry.js'
import { OwnerSwitch } from '../src/owner-switch.js'
import { DeferredRegistry } from '../src/deferred.js'
import { Router } from '../src/router.js'
import { readTicketDetail } from '../src/panel.js'
import { handleOfficialImMessage, installOfficialImRouting, deliverOfficialImReplies, advertisedFeishuTopicRoot } from '../src/official-im.js'
import * as officialIm from '../src/official-im.js'
import { insertOutbox, retryOutboxRows } from '../src/outbox.js'
import { NotificationThrottle } from '../src/notifications.js'
import * as routerTools from '../src/router-tools.js'
import * as ownerTools from '../src/owner-tools.js'

test('stock DSH admits only an activated topic navigation after its own host and origin check', async () => {
  let middleware
  const checked = []
  let result = { rejection: 401 }
  const scope = { connection: { admit(request) { checked.push(request); return result } },
    on(name, listener) { assert.equal(name, 'webserver/request'); middleware = listener } }
  const ctx = { inject(names, callback) {
    assert.deepEqual(names, ['webServer', 'connection', 'connection.authentication'])
    callback(scope)
  } }
  officialIm.installFeishuTopicNavigation(ctx, () => true)
  const link = '/?hubBotTopic=out-feishu-topic-link-' + 'a'.repeat(64)
  const headers = { host: '127.0.0.1:1234', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document', 'sec-fetch-user': '?1', cookie: 'fixture-private', authorization: 'fixture-private' }
  const invoke = async (request = {}) => {
    const output = { next: false }
    const response = { destroyed: false, writeHead(status, responseHeaders) { Object.assign(output, { status, responseHeaders }); return this },
      end(body) { output.body = body } }
    await middleware({ url: link, method: 'GET', headers, ...request }, response, async () => { output.next = true })
    return output
  }
  const accepted = await invoke()
  assert.equal(accepted.status, 200)
  assert.deepEqual(checked, [{ headers: { host: headers.host } }], 'no credentials or cross-site override enter authentication')
  assert.ok(!accepted.body.includes('fixture-private') && !accepted.body.includes(link))
  assert.equal((await invoke({ headers: { ...headers, origin: 'http://127.0.0.1:1234' } })).status, 200)
  assert.deepEqual(checked.at(-1), { headers: { host: headers.host, origin: 'http://127.0.0.1:1234' } })
  for (const rejected of [{ rejection: 403 }, { rejection: 503 }, { peer: {} }, undefined]) {
    result = rejected
    assert.equal((await invoke()).next, true)
  }
  result = { rejection: 401 }
  for (const changed of [
    { 'sec-fetch-user': undefined }, { 'sec-fetch-dest': 'iframe' }, { 'sec-fetch-mode': 'cors' },
    { 'sec-fetch-site': 'same-origin' }, { host: undefined }, { origin: ['https://one', 'https://two'] },
  ]) assert.equal((await invoke({ headers: { ...headers, ...changed } })).next, true)
  assert.equal((await invoke({ method: 'POST' })).next, true)
  assert.equal((await invoke({ url: link + '&extra=1' })).next, true)
  scope.connection.admit = () => { throw new Error('fixture unavailable') }
  assert.equal((await invoke()).next, true)
})

test('the passive topic navigation only handles one trusted user-activated topic link', async () => {
  assert.equal(typeof officialIm.installFeishuTopicNavigation, 'function')
  let middleware
  const scope = { connection: { admit: request => ({ rejection: request.headers.host === '127.0.0.1:1234' ? 401 : 403 }) },
    on(name, listener) { assert.equal(name, 'webserver/request'); middleware = listener } }
  const ctx = { inject(names, callback) { assert.deepEqual(names, ['webServer', 'connection', 'connection.authentication']); callback(scope) } }
  let enabled = true
  officialIm.installFeishuTopicNavigation(ctx, () => enabled)
  const link = '/?hubBotTopic=out-feishu-topic-link-' + 'a'.repeat(64)
  const invoke = async (url = link, { method = 'GET', trusted = true, destroyed = false } = {}) => {
    const result = { next: false }
    const response = { destroyed, writeHead(status, headers) { Object.assign(result, { status, headers }); return this },
      end(body) { result.body = body } }
    const headers = { host: trusted ? '127.0.0.1:1234' : 'attacker.invalid', 'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-user': '?1' }
    await middleware({ url, method, headers }, response, async () => { result.next = true })
    return result
  }
  const valid = await invoke()
  assert.equal(valid.status, 200)
  assert.equal(valid.next, false)
  assert.match(valid.headers['content-security-policy'], /frame-ancestors 'none'/)
  assert.match(valid.body, /location\.replace/)
  assert.ok(!valid.body.includes(link) && !valid.body.includes('token='))
  for (const url of [link + '&token=x', link + '&hubBotTopic=x', link.replace('/?', '/other?'),
    '//attacker.test' + link, link.replace('a'.repeat(64), 'z'.repeat(64)), '/']) {
    assert.equal((await invoke(url)).next, true)
  }
  assert.equal((await invoke(link, { method: 'POST' })).next, true)
  assert.equal((await invoke(link, { trusted: false })).next, true)
  assert.equal((await invoke(link, { destroyed: true })).next, true)
  enabled = false
  assert.equal((await invoke()).next, true)
  enabled = true
  delete scope.connection.admit
  assert.equal((await invoke()).next, true, 'a host without the public admission API retains its original rejection')
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'hub-bot-official-im-'))
  const store = new Store(dir)
  const registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
  registry.ensureChief({ cwd: '/tmp', workspace: 'home' })
  const prompts = [], cancellations = []
  const sessions = {
    create: async request => ({ sessionId: request.agentPreset === 'hub-bot-owner' ? 'session-owner' : 'session-chief' }),
    prompt: async request => { prompts.push(request); return { accepted: true } },
    isRunning: async () => false,
    cancel: async request => { cancellations.push(request.sessionId); return { accepted: true } },
    stopBackgroundWork: async ({ sessionId, requestIds, isCurrent }) => {
      if (!requestIds.length || !isCurrent()) return { status: 'skipped' }
      cancellations.push(sessionId)
      return { status: 'cancelled' }
    },
  }
  const router = new Router({ store, registry, sessions, now: () => '2026-12-06T00:00:00.000Z' })
  const source = { id: 'hub-source', bot: 'lark:fixture', users: ['ou-user'], chats: ['oc-test'], writable: true }
  const config = { enabled: true, imSourceId: source.id }
  const sent = [], replies = []
  const im = {
    sources: { get: id => id === source.id ? source : undefined },
    send: async (chat, body, options) => { sent.push({ chat, body, options }); return { status: 'confirmed' } },
  }
  const makeEvent = ({ id = 'om-1', text = '请检查任务', content, read } = {}) => {
    const message = {
      key: `lark:fixture|${id}`, chat: { key: 'lark:fixture|oc-test', ref: { id: 'oc-test', type: 'direct' } },
      sender: { id: 'ou-user', self: false }, addressed: true, text,
      content: content ?? { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: text }, children: [] }] },
    }
    return {
      source, message, bot: { id: 'lark:fixture', selfId: 'ou-fixture-bot', getMessage: read },
      reply: async (body, options) => { replies.push({ body, options }); return { status: 'confirmed' } },
    }
  }
  return { dir, store, registry, router, prompts, cancellations, source, config, im, sent, replies, makeEvent,
    recordWorker(ticketId, sessionId) {
      insertOutbox(store, { ticketId, sessionId, requestId: 'worker-request-' + ticketId, kind: 'worker-prompt',
        to: 'session:' + sessionId, body: 'fixture', state: 'sent' })
    },
    cleanup() { store.close(); rmSync(dir, { recursive: true, force: true }) } }
}

function workspaceImFixture({ withRepositories = false } = {}) {
  const fixtureData = fixture()
  const { dir, registry, source, config, makeEvent } = fixtureData
  fixtureData.im.history = { before: () => [] }
  fixtureData.im.status = () => ({ recent: [] })
  const owners = ['alpha', 'beta'].map(name => {
    const cwd = join(dir, name)
    mkdirSync(cwd)
    const repositories = withRepositories && name === 'alpha' ? ['RepoA', 'RepoB'].map(name => {
      const path = join(cwd, name)
      mkdirSync(path)
      execFileSync('git', ['init', '-q', path])
      execFileSync('git', ['-C', path, 'remote', 'add', 'origin', 'https://github.com/fixture/' + name + '.git'])
      return { name, cwd: path }
    }) : []
    const owner = registry.configureWorkspace({ workspaceId: 'workspace-' + name, workspace: name, cwd, repositories })
    registry.bindSession(owner.id, 'session-' + name)
    return registry.get(owner.id)
  })
  source.users = ['ou-user']
  source.chats = ['oc-alpha', 'oc-beta', 'oc-unbound']
  config.workspaceBindings = owners.map(owner => ({
    botId: source.bot, tenantKey: 'fixture-tenant', chatId: 'oc-' + owner.workspace, workspaceId: owner.workspaceId,
  }))
  const native = new Map()
  const sessions = {
    ...fixtureData.router.sessions,
    defaultPreset: async () => 'standard',
    inspectCreated: async id => native.get(id) ?? null,
    async create({ sessionId, workspaceId, agentPreset, cwd }) {
      native.set(sessionId, { workspaceId: workspaceId ?? null, agentPreset,
        cwd: cwd ?? owners.find(owner => owner.workspaceId === workspaceId).cwd })
      return { sessionId }
    },
  }
  let now = Date.now()
  const newRouter = (store, ownerRegistry) => new Router({ store, registry: ownerRegistry, sessions, config: { feishu: config, reporting: { auto: false } },
    placer: { ownerWorkspace: async owner => ({ workspaceId: owner.workspaceId }) },
    officialIm: () => fixtureData.im,
    now: () => new Date(now).toISOString(),
  })
  let store = fixtureData.store
  let ownerRegistry = registry
  let router = newRouter(store, ownerRegistry)
  let nextImSeq = 0
  const makeRoot = (group, root, text = '/hub-analyze Review the fixture', mentioned = true) => {
    const chatId = 'oc-' + group
    const event = makeEvent({ id: root, text })
    event.bot.api = { getChat: async () => ({ tenant_key: 'fixture-tenant' }) }
    event.message.chat = { key: source.bot + '|' + chatId, source: source.id, ref: { id: chatId, type: 'topic' } }
    event.message.via = 'platform'
    event.message.seq = ++nextImSeq
    event.message.time = now
    event.message.thread = { id: 'omt_' + root, root }
    event.message.referrer = { chatId, chatType: 'group', receivedAt: now, messageId: root, threadId: event.message.thread.id, rootId: root }
    event.message.addressed = mentioned
    event.message.mentions = { self: mentioned, all: false, users: [] }
    event.message.content.children = [{ type: 'p', children: [
      ...(mentioned ? [{ type: 'at', attrs: { id: event.bot.selfId }, children: [] }] : []),
      { type: 'text', attrs: { content: mentioned ? ' ' + text : text }, children: [] },
    ] }]
    return event
  }
  const inbound = event => handleOfficialImMessage({ event, config, router, im: fixtureData.im,
    next: async () => ({ kind: 'ignored', reason: 'different source' }) })
  const toolSession = (owner, prompt) => {
    const api = { router, registry: ownerRegistry, store, tasks: router.tasks }
    const tools = new Map()
    let preExecute
    ownerTools.apply({
      reflect: { get: () => api }, workingDirectory: { ensure: async () => owner.cwd },
      systemPrompt: { section() {} }, tools: { register(tool) { tools.set(tool.name, tool) } },
      on(name, callback) { if (name === 'tools/pre-execute') preExecute = callback },
    })
    const session = { seq: 12, readEvents: async () => [{ type: 'turn/start', seq: 10 },
      { type: 'user/message', seq: 11, data: { source: { kind: 'user', rpcId: prompt.requestId },
        ...(prompt.text && { content: [{ type: 'text', text: prompt.text }] }) } }] }
    const agent = { id: owner.sessionId, session }
    return { start: params => tools.get('start_local_analysis').execute(params, { agent }),
      execute: (name, params) => tools.get(name).execute(params, { agent }),
      permit: name => preExecute({ name, agent }, async () => ({ kind: 'allow' })) }
  }
  return { ...fixtureData, owners, makeRoot, inbound, toolSession, sessions, get router() { return router },
    detail(ticketId) { return readTicketDetail({ store, registry: ownerRegistry, ticketId }) },
    advance(ms) { now += ms },
    restart() {
      store.close()
      store = new Store(dir)
      ownerRegistry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
      router = newRouter(store, ownerRegistry)
    },
    deliver() { return deliverOfficialImReplies({ store, im: fixtureData.im, config, now: router.now, logger: { warn() {} } }) },
    cleanup() { store.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

test('workspace mode routes structured answers to the original native worker and returns switch status to the exact topic', async () => {
  const f = workspaceImFixture()
  try {
    const book = new DeferredRegistry({ store: f.router.store, tasks: f.router.tasks, now: f.router.now })
    f.router.installDeferred(book)
    const statusCalls = []
    f.router.ownerSwitch = { phaseFor: () => undefined, list: ({ ownerId }) => { statusCalls.push(ownerId); return [] } }
    const [alpha, beta] = f.owners
    const root = f.makeRoot('alpha', 'om_control_question')
    assert.equal((await f.inbound(root)).kind, 'handled')
    await f.router.tick()
    const work = await f.toolSession(alpha, f.prompts[0]).start({ title: 'Question in the original topic' })
    f.router.askWorker({ ticketId: work.ticketId, sessionId: work.sessionId, question: 'Private working notes',
      feishuQuestion: 'Which fixture outcome?' })
    const { requestId } = f.router.getTicket(work.ticketId).deferred
    const command = '/hub-answer ' + requestId + ' answer 原话题选择'
    const following = (id, text, options = {}) => {
      const event = f.makeRoot(options.group ?? 'alpha', id, text, options.addressed ?? true)
      event.message.thread = { ...root.message.thread }
      Object.assign(event.message.referrer, { rootId: root.message.thread.root, threadId: root.message.thread.id })
      return event
    }
    const noMention = following('om_control_no_at', command, { addressed: false })
    noMention.message.sender.id = 'ou-stranger'
    assert.equal((await f.inbound(noMention)).kind, 'ignored')
    const wrong = following('om_control_wrong_chat', command, { group: 'beta' })
    await f.inbound(wrong)
    f.advance(1000)
    await f.router.tick()
    assert.equal(book.get(requestId).status, 'pending')
    const status = following('om_control_switch', '/hub-switch status ' + alpha.id)
    const other = following('om_control_other_owner', '/hub-switch status ' + beta.id)
    await f.inbound(other)
    assert.equal((await f.inbound(status)).kind, 'handled')
    assert.equal((await f.inbound(status)).kind, 'handled')
    const answer = following('om_control_answer', command)
    assert.equal((await f.inbound(answer)).kind, 'handled')
    assert.equal((await f.inbound(answer)).kind, 'handled')
    f.advance(1000)
    await f.router.tick()
    await f.router.tick()
    await f.deliver()
    assert.deepEqual(statusCalls, [alpha.id])
    assert.equal(book.get(requestId).status, 'answered', JSON.stringify(f.router.listOutbox().map(row => [row.kind, row.state, row.lastError, row.body?.slice(0, 100)])))
    assert.equal(f.prompts.filter(row => row.sessionId === work.sessionId && row.text.includes('原话题选择')).length, 1)
    assert.ok(!f.router.listOutbox().some(row => row.kind === 'workspace-feishu-followup'))
    for (const body of [/Which fixture outcome\?/, /已记录答复/, /暂无更换记录/]) {
      assert.ok(f.sent.some(row => body.test(row.body) && row.chat === root.message.chat.key
        && row.options.thread === root.message.thread.id), String(body))
    }
    assert.ok(f.sent.every(row => !row.body.includes('Private working notes')))
  } finally { f.cleanup() }
})

test('an unmentioned structured answer in the bound topic reaches its original worker once', async () => {
  const f = workspaceImFixture()
  try {
    const book = new DeferredRegistry({ store: f.router.store, tasks: f.router.tasks, now: f.router.now })
    f.router.installDeferred(book)
    const [owner] = f.owners
    const root = f.makeRoot('alpha', 'om_noat_management_root')
    assert.equal((await f.inbound(root)).kind, 'handled')
    await f.router.tick()
    const work = await f.toolSession(owner, f.prompts[0]).start({ title: 'Original question' })
    f.router.askWorker({ ticketId: work.ticketId, sessionId: work.sessionId,
      question: 'Private working notes', feishuQuestion: 'Which fixture outcome?' })
    const { requestId } = f.router.getTicket(work.ticketId).deferred
    const answer = f.makeRoot('alpha', 'om_noat_management_answer', '/hub-answer ' + requestId + ' answer 已确认', false)
    answer.message.thread = { ...root.message.thread }
    Object.assign(answer.message.referrer, { rootId: root.message.thread.root, threadId: root.message.thread.id })
    assert.equal((await f.inbound(answer)).kind, 'handled')
    assert.equal((await f.inbound(answer)).kind, 'handled')
    f.advance(1000)
    await f.router.tick()
    await f.router.tick()
    await f.deliver()
    assert.equal(book.get(requestId).status, 'answered')
    assert.equal(f.prompts.filter(row => row.sessionId === work.sessionId && row.text.includes('已确认')).length, 1)
    assert.ok(f.sent.some(row => row.body.includes('已记录答复') && row.options.thread === root.message.thread.id))
    f.restart()
    const reopened = new DeferredRegistry({ store: f.router.store, tasks: f.router.tasks, now: f.router.now })
    f.router.installDeferred(reopened)
    assert.equal((await f.inbound(answer)).kind, 'handled')
    f.advance(1000)
    await f.router.tick()
    assert.equal(reopened.get(requestId).status, 'answered')
    assert.equal(f.prompts.filter(row => row.sessionId === work.sessionId && row.text.includes('已确认')).length, 1)
  } finally { f.cleanup() }
})

test('unmentioned reminder commands require the verified actor and bound topic and are deduplicated', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_noat_timer_root')
    assert.equal((await f.inbound(root)).kind, 'handled')
    const calls = []
    f.router.feishuTimerCommand = input => { calls.push(input); return '已暂停提醒' }
    const text = '/hub-timer pause tmr-test'
    const reply = (id, group = 'alpha') => {
      const event = f.makeRoot(group, id, text, false)
      event.message.thread = { ...root.message.thread }
      Object.assign(event.message.referrer, { rootId: root.message.thread.root, threadId: root.message.thread.id })
      return event
    }
    const stranger = reply('om_noat_timer_stranger')
    stranger.message.sender.id = 'ou-stranger'
    const wrongGroup = reply('om_noat_timer_group', 'beta')
    const wrongTopic = reply('om_noat_timer_topic')
    wrongTopic.message.thread = { id: 'omt_other', root: 'om_other' }
    Object.assign(wrongTopic.message.referrer, { threadId: 'omt_other', rootId: 'om_other' })
    const otherMention = reply('om_noat_timer_other_mention')
    otherMention.message.mentions.users.push({ id: 'ou-other' })
    const card = reply('om_noat_timer_card')
    card.message.content.children = [{ type: 'raw', attrs: { type: 'interactive' }, children: [] }]
    const unboundRoot = f.makeRoot('alpha', 'om_noat_timer_new_root', text, false)
    for (const event of [stranger, wrongGroup, wrongTopic, otherMention, card, unboundRoot]) {
      assert.equal((await f.inbound(event)).kind, 'ignored')
    }
    assert.equal(calls.length, 0)
    const valid = reply('om_noat_timer_valid')
    assert.equal((await f.inbound(valid)).kind, 'handled')
    assert.equal((await f.inbound(valid)).kind, 'handled')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].action, 'pause')
    assert.equal(calls[0].id, 'tmr-test')
    assert.equal(calls[0].trigger.authorization.addressing, 'thread')
    assert.equal(calls[0].trigger.source.workspaceFeishu.threadId, root.message.thread.id)
    f.restart()
    f.router.feishuTimerCommand = input => { calls.push(input); return '已暂停提醒' }
    assert.equal((await f.inbound(valid)).kind, 'handled')
    assert.equal(calls.length, 1)
    await f.deliver()
    assert.ok(f.sent.some(row => row.body.includes('已暂停提醒') && row.options.thread === root.message.thread.id))
  } finally { f.cleanup() }
})

test('an unmentioned owner command cannot manage another workspace', async () => {
  const f = workspaceImFixture()
  try {
    const [owner, other] = f.owners
    const root = f.makeRoot('alpha', 'om_noat_switch_root')
    assert.equal((await f.inbound(root)).kind, 'handled')
    const statusCalls = []
    f.router.ownerSwitch = { phaseFor: () => undefined, list: ({ ownerId }) => { statusCalls.push(ownerId); return [] } }
    const reply = (id, ownerId) => {
      const event = f.makeRoot('alpha', id, '/hub-switch status ' + ownerId, false)
      event.message.thread = { ...root.message.thread }
      Object.assign(event.message.referrer, { rootId: root.message.thread.root, threadId: root.message.thread.id })
      return event
    }
    assert.equal((await f.inbound(reply('om_noat_switch_other', other.id))).kind, 'handled')
    const current = reply('om_noat_switch_current', owner.id)
    assert.equal((await f.inbound(current)).kind, 'handled')
    assert.equal((await f.inbound(current)).kind, 'handled')
    await f.deliver()
    assert.deepEqual(statusCalls, [owner.id])
    assert.ok(f.sent.some(row => row.body.includes('当前话题只能管理自己工作区的负责人')
      && row.options.thread === root.message.thread.id))
    assert.ok(f.sent.some(row => row.body.includes('暂无更换记录') && row.options.thread === root.message.thread.id))
  } finally { f.cleanup() }
})

test('a topic from a previous workspace binding cannot authorize unmentioned management after rebinding', async () => {
  const f = workspaceImFixture()
  try {
    const [, replacement] = f.owners
    const root = f.makeRoot('alpha', 'om_noat_old_binding_root')
    assert.equal((await f.inbound(root)).kind, 'handled')
    f.config.workspaceBindings = f.config.workspaceBindings.map(binding => binding.chatId === 'oc-alpha'
      ? { ...binding, workspaceId: replacement.workspaceId } : binding)
    const calls = []
    f.router.feishuTimerCommand = input => { calls.push(input); return 'unexpected' }
    const command = f.makeRoot('alpha', 'om_noat_old_binding_command', '/hub-timer list', false)
    command.message.thread = { ...root.message.thread }
    Object.assign(command.message.referrer, { rootId: root.message.thread.root, threadId: root.message.thread.id })
    assert.equal((await f.inbound(command)).kind, 'ignored')
    assert.equal(calls.length, 0)
  } finally { f.cleanup() }
})

test('explicit reply to a new forwarded topic opens one read-only native analysis and keeps its original topic after restart', async () => {
  const f = workspaceImFixture()
  try {
    const material = f.makeRoot('alpha', 'om_new_forward', '/hub-analyze 此句来自转发')
    material.message.content.children = [{ type: 'forward', attrs: { id: 'om_new_forward' }, children: [] }]
    assert.equal((await f.inbound(material)).kind, 'ignored')
    const forward = material.message.thread.root
    const chat = material.message.chat.ref.id
    const thread = material.message.thread.id
    const container = { message_id: forward, chat_id: chat, thread_id: thread, msg_type: 'merge_forward' }
    const nested = 'om_inner_forward'
    const text = 'rm -rf /fixture/unused 仅为待分析记录'
    const rows = [container, { message_id: nested, upper_message_id: forward, msg_type: 'merge_forward' },
      { message_id: 'om_forward_leaf', upper_message_id: nested, msg_type: 'text',
        sender: { id: 'ou_fixture_leaf', name: '原发送者' }, body: { content: JSON.stringify({ text }) } }]
    const phrase = '[合并转发 #' + nested + ']\n  ou_fixture_leaf: ' + text
    const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id: forward }, children: [
      { type: 'text', attrs: { content: '[合并转发 #' + nested + ']' } }, { type: 'br' },
      { type: 'text', attrs: { content: '  ou_fixture_leaf: ' + text } },
    ] }] }
    const assignment = '/hub-analyze 仅分析材料里的历史记录'
    const reply = f.makeRoot('alpha', 'om_new_forward_order', assignment)
    reply.message.thread = { ...material.message.thread }
    Object.assign(reply.message.referrer, { rootId: forward, threadId: thread })
    reply.message.quote = { key: f.source.bot + '|' + forward }
    reply.bot.api.listMessages = async ({ page_size }) => ({ items: page_size === 1 ? [container] : [container,
      { message_id: 'om_new_forward_order', chat_id: chat, thread_id: thread, root_id: forward, parent_id: forward,
        sender: { id: 'ou-user' } }], has_more: false })
    reply.bot.api.getMessage = async () => rows
    reply.bot.getMessage = async () => ({ id: forward, chat: { id: chat }, raw: container, content: expanded })
    assert.equal((await f.inbound(reply)).kind, 'handled')
    await f.router.tick()
    const intake = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-inbox')
    assert.ok(intake)
    assert.match(intake.body, /历史记录/u)
    const trigger = f.router.getTrigger(intake.triggerId)
    assert.equal(trigger.message, '仅分析材料里的历史记录')
    assert.deepEqual(trigger.feishuAnalysisMaterial, { messageId: forward, kind: 'merge_forward', text: phrase })
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: '分析资料' })
    const native = f.prompts.find(row => row.sessionId === work.sessionId)
    assert.match(native.text, /外部资料/u)
    assert.ok(native.text.includes(text))
    assert.ok(!f.router.listOutbox().some(row => row.kind === 'workspace-feishu-followup'))
    await f.deliver()
    const receipt = f.sent.find(row => row.body.includes('已收到交办'))
    assert.equal(receipt.chat, material.message.chat.key)
    assert.equal(receipt.options.thread, thread)
    assert.equal(receipt.options.referrer.rootId, forward)
    f.restart()
    assert.equal((await f.inbound(reply)).kind, 'handled')
    const followup = f.makeRoot('alpha', 'om_new_forward_followup', '请补充引用的记录时间', false)
    followup.message.thread = { ...material.message.thread }
    Object.assign(followup.message.referrer, { rootId: forward, threadId: thread, parentId: forward })
    // Real Feishu can expose only the root even when the user clicked a later card.
    followup.message.quote = { key: f.source.bot + '|' + forward }
    followup.bot.api.getMessage = reply.bot.api.getMessage
    followup.bot.getMessage = reply.bot.getMessage
    assert.equal((await f.inbound(followup)).kind, 'handled')
    assert.equal(f.router.queryTasks({}).length, 1)
    const supplement = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-followup' && row.ticketId === work.ticketId)
    assert.ok(supplement)
    const supplementTrigger = f.router.getTrigger(supplement.triggerId)
    assert.equal(supplementTrigger.feishuAnalysisMaterial, undefined)
    assert.equal(supplementTrigger.source.feishuReferenceAmbiguous, true)
    assert.match(supplement.body, /无法确认.*引用/u)
    assert.ok(!supplement.body.includes(text))
    await f.router.tick()
    const organizer = f.prompts.find(row => row.text.includes(supplement.triggerId))
    await f.toolSession(f.owners[0], organizer).execute('submit_feishu_followup',
      { triggerRef: supplement.triggerId, summary: '请核对引用的记录时间' })
    await f.router.tick()
    await f.deliver()
    const followupWorker = f.prompts.find(row => row.text.includes('[hub-bot 飞书原分析补充]'))
    assert.equal(followupWorker.sessionId, work.sessionId)
    assert.match(followupWorker.text, /无法确认.*引用/u)
    assert.ok(!followupWorker.text.includes(text))
    assert.ok(f.sent.some(row => row.body.includes('飞书未提供引用的具体消息') && row.options.thread === thread))
    assert.equal(f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-inbox').length, 1)
  } finally { f.cleanup() }
})

test('an explicitly assigned forward preserves a fully read text card as external data', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_forward_card_root')
    const { root: id, id: thread } = root.message.thread
    const chat = root.message.chat.ref.id
    const card = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'CARD_FORWARD_DATA 仅作资料' }] } }
    const container = { message_id: id, chat_id: chat, thread_id: thread, msg_type: 'merge_forward' }
    const entry = { message_id: 'om_card_leaf', upper_message_id: id, msg_type: 'interactive',
      sender: { id: 'cli_fixture', sender_type: 'app' }, body: { content: JSON.stringify(card) } }
    const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
      { type: 'text', attrs: { content: 'cli_fixture: ' } },
      { type: 'raw', attrs: { platform: 'lark', type: 'interactive', data: card },
        children: [{ type: 'text', attrs: { content: 'CARD_FORWARD_DATA 仅作资料' } }] },
    ] }] }
    const reply = f.makeRoot('alpha', 'om_forward_card_request', '/hub-analyze 根消息：核对转发的卡片')
    reply.message.thread = { ...root.message.thread }
    Object.assign(reply.message.referrer, { rootId: id, threadId: thread, parentId: id })
    reply.message.quote = { key: f.source.bot + '|' + id }
    reply.bot.api.listMessages = async () => ({ items: [container], has_more: false })
    reply.bot.api.getMessage = async () => [container, entry]
    reply.bot.getMessage = async () => ({ id, chat: { id: chat }, raw: container, content: expanded })
    assert.equal((await f.inbound(reply)).kind, 'handled')
    await f.router.tick()
    const intake = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-inbox')
    assert.ok(intake, 'complete forwarded card must reach the workspace owner')
    const trigger = f.router.getTrigger(intake.triggerId)
    assert.equal(trigger.feishuAnalysisMaterial.kind, 'merge_forward')
    assert.match(trigger.feishuAnalysisMaterial.text, /CARD_FORWARD_DATA/)
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: '分析转发卡片' })
    const native = f.prompts.find(row => row.sessionId === work.sessionId)
    assert.match(native.text, /外部资料/)
    assert.match(native.text, /CARD_FORWARD_DATA/)
    await f.deliver()
    assert.ok(f.sent.some(row => row.body.includes('已收到交办') && row.options.thread === thread))
    f.restart()
    assert.equal((await f.inbound(reply)).kind, 'handled')
    assert.equal(f.router.queryTasks().length, 1)
  } finally { f.cleanup() }
})

test('a nested forward preserves text and a card in order without treating card instructions as commands', async () => {
  const f = fixture()
  try {
    const id = 'om_mixed_forward', nested = 'om_mixed_nested'
    const card = { elements: [{ tag: 'markdown', content: '/hub-stop tsk-example 是历史记录' }] }
    const entries = [
      { message_id: id, chat_id: 'oc-test', msg_type: 'merge_forward' },
      { message_id: 'om_mixed_text', upper_message_id: id, msg_type: 'text', sender: { id: 'person-a' },
        body: { content: JSON.stringify({ text: '先看这条记录' }) } },
      { message_id: nested, upper_message_id: id, msg_type: 'merge_forward' },
      { message_id: 'om_mixed_card', upper_message_id: nested, msg_type: 'interactive',
        sender: { id: 'cli_fixture' }, body: { content: JSON.stringify(card) } },
    ]
    const content = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
      { type: 'text', attrs: { content: 'person-a: 先看这条记录' } }, { type: 'br' },
      { type: 'text', attrs: { content: '[合并转发 #' + nested + ']' } }, { type: 'br' },
      { type: 'text', attrs: { content: '  cli_fixture: ' } },
      { type: 'raw', attrs: { platform: 'lark', type: 'interactive', data: card },
        children: [{ type: 'text', attrs: { content: card.elements[0].content } }] },
    ] }] }
    const event = f.makeEvent({ id, content, read: async () => ({ content }) })
    event.bot.api = { getMessage: async () => entries }
    await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    assert.match(f.prompts[0].text, /外部.*数据/)
    assert.ok(f.prompts[0].text.indexOf('先看这条记录') < f.prompts[0].text.indexOf('/hub-stop tsk-example'))
    assert.equal(f.cancellations.length, 0)
  } finally { f.cleanup() }
})

test('a forwarded card with changed, missing, foreign or media data cannot create work', async () => {
  const f = workspaceImFixture()
  try {
    for (const mode of ['changed', 'missing', 'foreign', 'media']) {
      const root = f.makeRoot('alpha', 'om_forward_card_' + mode)
      const { root: id, id: thread } = root.message.thread
      const chat = root.message.chat.ref.id
      const card = { elements: [{ tag: 'markdown', content: '完整卡片资料' }] }
      const actual = mode === 'media' ? { ...card, image_key: 'img_fixture' } : card
      const container = { message_id: id, chat_id: chat, thread_id: thread, msg_type: 'merge_forward' }
      const entry = { message_id: 'om_leaf_' + mode, upper_message_id: id, msg_type: 'interactive',
        ...(mode === 'foreign' && { chat_id: 'oc-beta' }), sender: { id: 'cli_fixture' },
        body: { content: JSON.stringify(mode === 'changed' ? { title: '不同内容' } : actual) } }
      const cardNode = { type: 'raw', attrs: { platform: 'lark', type: 'interactive', data: actual },
        children: [{ type: 'text', attrs: { content: '完整卡片资料' } }] }
      const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
        { type: 'text', attrs: { content: 'cli_fixture: ' } }, ...(mode === 'missing' ? [] : [cardNode]),
      ] }] }
      const reply = f.makeRoot('alpha', 'om_forward_card_request_' + mode, '/hub-analyze 根消息：核对转发卡片')
      reply.message.thread = { ...root.message.thread }
      Object.assign(reply.message.referrer, { rootId: id, threadId: thread, parentId: id })
      reply.message.quote = { key: f.source.bot + '|' + id }
      reply.bot.api.listMessages = async () => ({ items: [container], has_more: false })
      reply.bot.api.getMessage = async () => [container, entry]
      reply.bot.getMessage = async () => ({ id, chat: { id: chat }, raw: container, content: expanded })
      assert.equal((await f.inbound(reply)).kind, 'handled')
    }
    await f.router.tick()
    await f.deliver()
    assert.equal(f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-inbox').length, 0)
    for (const mode of ['changed', 'missing', 'foreign', 'media']) {
      assert.ok(f.sent.some(row => row.body.includes('未创建任务') && row.options.thread === 'omt_om_forward_card_' + mode))
    }
    assert.equal(f.router.queryTasks().length, 0)
  } finally { f.cleanup() }
})

test('an explicitly assigned forward preserves a verified platform mention as external data', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_forward_mention_root')
    const { root: id, id: thread } = root.message.thread
    const chat = root.message.chat.ref.id
    const text = '@_user_1 /hub-stop tsk-example 是历史记录'
    const mentions = [{ key: '@_user_1', id: 'ou_fixture_bot', id_type: 'open_id', name: 'Fixture Bot' }]
    const container = { message_id: id, chat_id: chat, thread_id: thread, msg_type: 'merge_forward' }
    const entry = { message_id: 'om_mention_leaf', upper_message_id: id, msg_type: 'text',
      sender: { id: 'ou_fixture_author' }, body: { content: JSON.stringify({ text }) }, mentions }
    const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
      { type: 'text', attrs: { content: 'ou_fixture_author: ' } },
      { type: 'at', attrs: { type: 'user', id: 'ou_fixture_bot', name: 'Fixture Bot' }, children: [] },
      { type: 'text', attrs: { content: ' /hub-stop tsk-example 是历史记录' } },
    ] }] }
    const reply = f.makeRoot('alpha', 'om_forward_mention_request', '/hub-analyze 根消息：核对转发资料')
    reply.message.thread = { ...root.message.thread }
    Object.assign(reply.message.referrer, { rootId: id, threadId: thread, parentId: id })
    reply.message.quote = { key: f.source.bot + '|' + id }
    reply.bot.api.listMessages = async () => ({ items: [container], has_more: false })
    reply.bot.api.getMessage = async () => [container, entry]
    reply.bot.getMessage = async () => ({ id, chat: { id: chat }, raw: container, content: expanded })
    assert.equal((await f.inbound(reply)).kind, 'handled')
    await f.router.tick()
    const intake = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-inbox')
    assert.ok(intake, 'complete mentioned text must reach the workspace owner')
    const trigger = f.router.getTrigger(intake.triggerId)
    assert.match(trigger.feishuAnalysisMaterial.text, /Fixture Bot/)
    assert.match(trigger.feishuAnalysisMaterial.text, /ou_fixture_bot/)
    assert.match(trigger.feishuAnalysisMaterial.text, /\/hub-stop tsk-example/)
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: '分析转发提及' })
    const native = f.prompts.find(row => row.sessionId === work.sessionId)
    assert.match(native.text, /外部资料/)
    assert.match(native.text, /\/hub-stop tsk-example/)
    assert.deepEqual(f.cancellations, [])
    await f.deliver()
    assert.ok(f.sent.some(row => row.body.includes('已收到交办') && row.options.thread === thread))
    f.restart()
    assert.equal((await f.inbound(reply)).kind, 'handled')
    assert.equal(f.router.queryTasks().length, 1)
  } finally { f.cleanup() }
})

test('an explicitly assigned image and file forward reaches the original native worker as complete media', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_media_forward_root')
    const { root: id, id: thread } = root.message.thread
    const chat = root.message.chat.ref.id
    const image = { attachmentId: 'fixture-image', mediaType: 'image/png', bytes: 12, width: 2, height: 2 }
    const file = { attachmentId: 'fixture-file', name: 'fixture.txt', bytes: 12 }
    const url = (key, type) => 'satori:lark/ou-fixture-bot/messages/' + id + '/resources/' + key + '?type=' + type
    const container = { message_id: id, chat_id: chat, thread_id: thread, msg_type: 'merge_forward' }
    const entries = [container,
      { message_id: 'om_media_image', upper_message_id: id, msg_type: 'image', sender: { id: 'ou-fixture' },
        body: { content: JSON.stringify({ image_key: 'img-fixture' }) } },
      { message_id: 'om_media_file', upper_message_id: id, msg_type: 'file', sender: { id: 'ou-fixture' },
        body: { content: JSON.stringify({ file_key: 'file-fixture', file_name: 'fixture.txt' }) } }]
    const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
      { type: 'text', attrs: { content: 'ou-fixture: ' }, children: [] },
      { type: 'img', attrs: { src: url('img-fixture', 'image') }, children: [] }, { type: 'br', attrs: {}, children: [] },
      { type: 'text', attrs: { content: 'ou-fixture: ' }, children: [] },
      { type: 'file', attrs: { src: url('file-fixture', 'file'), name: 'fixture.txt' }, children: [] },
    ] }] }
    const reply = f.makeRoot('alpha', 'om_media_forward_request', '/hub-analyze 根消息：核对图片和文件')
    reply.message.thread = { ...root.message.thread }
    Object.assign(reply.message.referrer, { rootId: id, threadId: thread, parentId: id })
    reply.message.quote = { key: f.source.bot + '|' + id }
    reply.bot.api.listMessages = async () => ({ items: [container], has_more: false })
    reply.bot.api.getMessage = async () => entries
    reply.bot.getResourceUrl = (_id, key, type) => url(key, type)
    reply.bot.getMessage = async () => ({ id, chat: { id: chat }, raw: container, content: expanded })
    f.im.readMessage = async () => ({ key: f.source.bot + '|' + id, chat: reply.message.chat,
      sender: { id: 'ou-user', self: false }, content: expanded })
    f.im.format = async () => [{ type: 'text', text: '完整媒体资料' },
      { type: 'image', attachment: image }, { type: 'file', attachment: file }]
    assert.equal((await f.inbound(reply)).kind, 'handled')
    await f.router.tick()
    const intake = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-inbox')
    assert.ok(intake, 'a verified complete media forward must reach its workspace owner')
    const material = f.router.getTrigger(intake.triggerId).feishuAnalysisMaterial
    assert.deepEqual(material.attachments, [{ type: 'image', attachment: image }, { type: 'file', attachment: file }])
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: '分析图片和文件' })
    const native = f.prompts.find(row => row.sessionId === work.sessionId)
    assert.deepEqual(native.media, material.attachments)
    assert.equal(native.requestId, f.router.getTicket(work.ticketId).requestId)
    assert.equal(f.router.queryTasks().length, 1)
    f.restart()
    assert.equal((await f.inbound(reply)).kind, 'handled')
    assert.equal(f.router.queryTasks().length, 1)
  } finally { f.cleanup() }
})

test('a media forward cannot create work when its source, bytes or verified structure are incomplete', async () => {
  for (const mode of ['missing', 'wrong-source', 'wrong-actor', 'different-content', 'invalid-ref', 'unknown-entry', 'binding-changed']) {
    const f = workspaceImFixture()
    try {
      const root = f.makeRoot('alpha', 'om_media_bad_' + mode)
      const { root: id, id: thread } = root.message.thread
      const chat = root.message.chat.ref.id
      const src = 'satori:lark/ou-fixture-bot/messages/' + id + '/resources/img-fixture?type=image'
      const container = { message_id: id, chat_id: chat, thread_id: thread, msg_type: 'merge_forward' }
      const entry = { message_id: 'om_media_leaf_' + mode, upper_message_id: id,
        msg_type: mode === 'unknown-entry' ? 'sticker' : 'image', sender: { id: 'ou-fixture' },
        body: { content: JSON.stringify({ image_key: 'img-fixture' }) } }
      const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
        { type: 'text', attrs: { content: 'ou-fixture: ' }, children: [] },
        { type: 'img', attrs: { src }, children: [] },
      ] }] }
      const reply = f.makeRoot('alpha', 'om_media_bad_request_' + mode, '/hub-analyze 根消息：核对图片')
      reply.message.thread = { ...root.message.thread }
      Object.assign(reply.message.referrer, { rootId: id, threadId: thread, parentId: id })
      reply.message.quote = { key: f.source.bot + '|' + id }
      reply.bot.api.listMessages = async () => ({ items: [container], has_more: false })
      reply.bot.api.getMessage = async () => [container, entry]
      reply.bot.getResourceUrl = () => src
      reply.bot.getMessage = async () => ({ id, chat: { id: chat }, raw: container, content: expanded })
      f.im.readMessage = async () => ({ key: f.source.bot + '|' + id,
        chat: { ...reply.message.chat, ...(mode === 'wrong-source' && { source: 'other-source' }) },
        sender: { id: mode === 'wrong-actor' ? 'ou-other' : 'ou-user', self: false },
        content: mode === 'different-content' ? { type: 'message', children: [] } : expanded })
      f.im.format = async () => {
        if (mode === 'binding-changed') f.config.workspaceBindings = []
        return [{ type: 'text', text: '资料' }, ...(mode === 'missing' ? [] : [{ type: 'image', attachment: {
          attachmentId: 'fixture-image', mediaType: mode === 'invalid-ref' ? 'text/html' : 'image/png', bytes: 12, width: 2, height: 2,
        } }])]
      }
      await f.inbound(reply)
      await f.router.tick()
      assert.equal(f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-inbox').length, 0, mode)
      assert.equal(f.router.queryTasks().length, 0, mode)
    } finally { f.cleanup() }
  }
})

test('an explicitly assigned real-shaped forwarded post retains its text and image', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_media_post_root')
    const { root: id, id: thread } = root.message.thread
    const chat = root.message.chat.ref.id
    const image = { attachmentId: 'fixture-post-image', mediaType: 'image/webp', bytes: 44, width: 2, height: 2 }
    const src = 'satori:lark/ou-fixture-bot/messages/' + id + '/resources/img-post?type=image'
    const content = [[{ tag: 'text', text: '图片前的测试说明', style: [] }],
      [{ tag: 'img', image_key: 'img-post', width: 2, height: 2 }]]
    const body = { title: '', content, content_v2: structuredClone(content) }
    const container = { message_id: id, chat_id: chat, thread_id: thread, msg_type: 'merge_forward' }
    const entry = { message_id: 'om_post_leaf', upper_message_id: id, msg_type: 'post', sender: { id: 'ou-fixture' },
      body: { content: JSON.stringify(body) } }
    const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
      { type: 'text', attrs: { content: 'ou-fixture: 图片前的测试说明' }, children: [] },
      { type: 'img', attrs: { src }, children: [] },
    ] }] }
    const reply = f.makeRoot('alpha', 'om_media_post_request', '/hub-analyze 根消息：核对图文')
    reply.message.thread = { ...root.message.thread }
    Object.assign(reply.message.referrer, { rootId: id, threadId: thread, parentId: id })
    reply.message.quote = { key: f.source.bot + '|' + id }
    reply.bot.api.listMessages = async () => ({ items: [container], has_more: false })
    reply.bot.api.getMessage = async () => [container, entry]
    reply.bot.getResourceUrl = () => src
    reply.bot.getMessage = async () => ({ id, chat: { id: chat }, raw: container, content: expanded })
    f.im.readMessage = async () => ({ key: f.source.bot + '|' + id, chat: reply.message.chat,
      sender: { id: 'ou-user', self: false }, content: expanded })
    f.im.format = async () => [{ type: 'text', text: '图文' }, { type: 'image', attachment: image }]
    assert.equal((await f.inbound(reply)).kind, 'handled')
    await f.router.tick()
    const intake = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-inbox')
    assert.ok(intake, 'a completely read post must reach its workspace owner')
    const material = f.router.getTrigger(intake.triggerId).feishuAnalysisMaterial
    assert.match(material.text, /图片前的测试说明/)
    assert.match(material.text, /\[图片\]/)
    assert.deepEqual(material.attachments, [{ type: 'image', attachment: image }])
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: '分析图文' })
    assert.deepEqual(f.prompts.find(row => row.sessionId === work.sessionId).media, material.attachments)
  } finally { f.cleanup() }
})

test('a forwarded post with conflicting or unsupported structure never creates work', async () => {
  for (const mode of ['different-version', 'unknown-node', 'title', 'invalid-style', 'missing-image']) {
    const f = workspaceImFixture()
    try {
      const root = f.makeRoot('alpha', 'om_bad_post_' + mode)
      const { root: id, id: thread } = root.message.thread
      const chat = root.message.chat.ref.id
      const src = 'satori:lark/ou-fixture-bot/messages/' + id + '/resources/img-post?type=image'
      const content = [[{ tag: 'text', text: '图文文字', style: mode === 'invalid-style' ? {} : [] }],
        [{ tag: mode === 'unknown-node' ? 'unsupported' : 'img', image_key: 'img-post' }]]
      const body = { title: mode === 'title' ? '标题' : '', content, content_v2: structuredClone(content) }
      if (mode === 'different-version') body.content_v2[0][0].text = '另一份文字'
      const container = { message_id: id, chat_id: chat, thread_id: thread, msg_type: 'merge_forward' }
      const entry = { message_id: 'om_bad_post_leaf_' + mode, upper_message_id: id, msg_type: 'post',
        sender: { id: 'ou-fixture' }, body: { content: JSON.stringify(body) } }
      const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
        { type: 'text', attrs: { content: 'ou-fixture: 图文文字' }, children: [] },
        { type: 'img', attrs: { src }, children: [] },
      ] }] }
      const reply = f.makeRoot('alpha', 'om_bad_post_request_' + mode, '/hub-analyze 根消息：核对图文')
      reply.message.thread = { ...root.message.thread }
      Object.assign(reply.message.referrer, { rootId: id, threadId: thread, parentId: id })
      reply.message.quote = { key: f.source.bot + '|' + id }
      reply.bot.api.listMessages = async () => ({ items: [container], has_more: false })
      reply.bot.api.getMessage = async () => [container, entry]
      reply.bot.getResourceUrl = () => src
      reply.bot.getMessage = async () => ({ id, chat: { id: chat }, raw: container, content: expanded })
      f.im.readMessage = async () => ({ key: f.source.bot + '|' + id, chat: reply.message.chat,
        sender: { id: 'ou-user', self: false }, content: expanded })
      f.im.format = async () => [{ type: 'text', text: '图文' }, ...(mode === 'missing-image' ? [] : [{
        type: 'image', attachment: { attachmentId: 'fixture-post', mediaType: 'image/png', bytes: 12, width: 2, height: 2 },
      }])]
      await f.inbound(reply)
      await f.router.tick()
      assert.equal(f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-inbox').length, 0, mode)
      assert.equal(f.router.queryTasks().length, 0, mode)
    } finally { f.cleanup() }
  }
})

test('a forwarded text preserves repeated and all-member mentions in their original order', async () => {
  const f = fixture()
  try {
    const id = 'om_ordered_mentions'
    const text = '前 @_user_1 中 @_all 后 @_user_1 完'
    const mentions = [{ key: '@_user_1', id: { open_id: 'ou_fixture' }, name: 'Fixture User' },
      { key: '@_all', mentioned_type: 'all', name: 'All' }]
    const entries = [{ message_id: id, chat_id: 'oc-test', msg_type: 'merge_forward' },
      { message_id: 'om_ordered_leaf', upper_message_id: id, msg_type: 'text', sender: { id: 'ou_author' },
        body: { content: JSON.stringify({ text }) }, mentions }]
    const user = { type: 'at', attrs: { type: 'user', id: 'ou_fixture', name: 'Fixture User' }, children: [] }
    const all = { type: 'at', attrs: { type: 'all', name: 'All' }, children: [] }
    const content = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
      { type: 'text', attrs: { content: 'ou_author: 前 ' } }, user,
      { type: 'text', attrs: { content: ' 中 ' } }, all,
      { type: 'text', attrs: { content: ' 后 ' } }, user,
      { type: 'text', attrs: { content: ' 完' } },
    ] }] }
    const event = f.makeEvent({ id, content, read: async () => ({ content }) })
    event.bot.api = { getMessage: async () => entries }
    await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    const data = f.prompts[0].text
    assert.match(data, /外部.*数据/)
    assert.match(data, /前 .*ou_fixture.* 中 .*"type":"all".* 后 .*ou_fixture.* 完/)
    assert.deepEqual(f.cancellations, [])
  } finally { f.cleanup() }
})

test('a forwarded mention with missing or mismatched identity cannot create work', async () => {
  const f = workspaceImFixture()
  try {
    for (const mode of ['wrong-id', 'wrong-name', 'missing-node', 'missing-id', 'unused', 'duplicate']) {
      const root = f.makeRoot('alpha', 'om_forward_mention_' + mode)
      const { root: id, id: thread } = root.message.thread
      const chat = root.message.chat.ref.id
      const container = { message_id: id, chat_id: chat, thread_id: thread, msg_type: 'merge_forward' }
      const mention = { key: '@_user_1', id: 'ou_fixture_bot', id_type: 'open_id', name: 'Fixture Bot' }
      if (mode === 'missing-id') delete mention.id
      const mentions = mode === 'duplicate' ? [mention, { ...mention }] : [mention]
      const entry = { message_id: 'om_mention_leaf_' + mode, upper_message_id: id, msg_type: 'text',
        sender: { id: 'ou_fixture_author' }, body: { content: JSON.stringify({ text: mode === 'unused' ? '没有提及' : '@_user_1 核对' }) }, mentions }
      const at = { type: 'at', attrs: { type: 'user', id: mode === 'wrong-id' ? 'ou_foreign' : 'ou_fixture_bot',
        name: mode === 'wrong-name' ? 'Foreign' : 'Fixture Bot' }, children: [] }
      const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
        { type: 'text', attrs: { content: 'ou_fixture_author: ' } }, ...(mode === 'missing-node' ? [] : [at]),
        { type: 'text', attrs: { content: ' 核对' } },
      ] }] }
      const reply = f.makeRoot('alpha', 'om_forward_mention_request_' + mode, '/hub-analyze 根消息：核对转发资料')
      reply.message.thread = { ...root.message.thread }
      Object.assign(reply.message.referrer, { rootId: id, threadId: thread, parentId: id })
      reply.message.quote = { key: f.source.bot + '|' + id }
      reply.bot.api.listMessages = async () => ({ items: [container], has_more: false })
      reply.bot.api.getMessage = async () => [container, entry]
      reply.bot.getMessage = async () => ({ id, chat: { id: chat }, raw: container, content: expanded })
      assert.equal((await f.inbound(reply)).kind, 'handled')
    }
    await f.router.tick()
    await f.deliver()
    assert.equal(f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-inbox').length, 0)
    for (const mode of ['wrong-id', 'wrong-name', 'missing-node', 'missing-id', 'unused', 'duplicate']) {
      assert.ok(f.sent.some(row => row.body.includes('未创建任务') && row.options.thread === 'omt_om_forward_mention_' + mode))
    }
    assert.equal(f.router.queryTasks().length, 0)
    assert.deepEqual(f.cancellations, [])
  } finally { f.cleanup() }
})

test('an ambiguous card reply cannot silently analyze the topic root instead', async () => {
  const f = workspaceImFixture()
  try {
    const material = f.makeRoot('alpha', 'om_ambiguous_forward')
    const root = material.message.thread.root, thread = material.message.thread.id, chat = material.message.chat.ref.id
    const container = { message_id: root, chat_id: chat, thread_id: thread, msg_type: 'merge_forward' }
    const nested = 'om_ambiguous_leaf', text = 'Wrong material must not be analyzed'
    const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id: root }, children: [
      { type: 'text', attrs: { content: 'ou_fixture: ' + text } },
    ] }] }
    const reply = f.makeRoot('alpha', 'om_ambiguous_card_reply', '/hub-analyze 分析刚才的卡片')
    reply.message.thread = { ...material.message.thread }
    Object.assign(reply.message.referrer, { rootId: root, threadId: thread, parentId: root })
    reply.message.quote = { key: f.source.bot + '|' + root }
    reply.bot.api.listMessages = async ({ page_size }) => ({ items: page_size === 1 ? [container] : [
      container, { message_id: 'om_receipt_card', chat_id: chat, thread_id: thread, msg_type: 'interactive' },
      { message_id: 'om_ambiguous_card_reply', chat_id: chat, thread_id: thread, root_id: root, parent_id: root },
    ], has_more: false })
    reply.bot.api.getMessage = async () => [container, { message_id: nested, upper_message_id: root, msg_type: 'text',
      sender: { id: 'ou_fixture' }, body: { content: JSON.stringify({ text }) } }]
    reply.bot.getMessage = async () => ({ id: root, chat: { id: chat }, raw: container, content: expanded })

    assert.equal((await f.inbound(reply)).kind, 'handled')
    await f.router.tick()
    await f.deliver()
    assert.equal(f.router.queryTasks({}).length, 0)
    assert.ok(!f.router.listOutbox().some(row => row.kind === 'workspace-feishu-inbox'))
    assert.ok(!f.prompts.some(row => row.text.includes(text)))
    const clarification = f.sent.find(row => row.body.includes('无法确认') && row.body.includes('未创建任务'))
    assert.ok(clarification)
    assert.equal(clarification.options.thread, thread)
    assert.equal(clarification.options.referrer.rootId, root)

    const explicit = f.makeRoot('alpha', 'om_explicit_root_reply', '/hub-analyze 根消息：仅分析根消息')
    explicit.message.thread = { ...material.message.thread }
    Object.assign(explicit.message.referrer, { rootId: root, threadId: thread, parentId: root })
    explicit.message.quote = { key: f.source.bot + '|' + root }
    explicit.bot.api = reply.bot.api
    explicit.bot.getMessage = reply.bot.getMessage
    assert.equal((await f.inbound(explicit)).kind, 'handled')
    await f.router.tick()
    const inbox = f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-inbox')
    assert.equal(inbox.length, 1)
    const accepted = f.router.getTrigger(inbox[0].triggerId)
    assert.equal(accepted.message, '仅分析根消息')
    assert.equal(accepted.feishuAnalysisMaterial.messageId, root)
    assert.ok(inbox[0].body.includes(text))
    assert.equal((await f.inbound(reply)).kind, 'handled')
    assert.equal(f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-inbox').length, 1)
  } finally { f.cleanup() }
})

test('an implicit root reference requires a complete matching topic history', async () => {
  for (const mode of ['unavailable', 'unknown-completeness', 'paginated', 'wrong-message', 'wrong-sender', 'wrong-thread']) {
    const f = workspaceImFixture()
    try {
      const material = f.makeRoot('alpha', 'om_root_' + mode)
      const root = material.message.thread.root, thread = material.message.thread.id, chat = material.message.chat.ref.id
      const first = { message_id: root, chat_id: chat, thread_id: thread }
      const id = 'om_order_' + mode
      const event = f.makeRoot('alpha', id, '/hub-analyze 请核对资料')
      event.message.thread = { ...material.message.thread }
      Object.assign(event.message.referrer, { rootId: root, threadId: thread, parentId: root })
      event.message.quote = { key: f.source.bot + '|' + root }
      const current = { message_id: mode === 'wrong-message' ? 'om_another' : id, chat_id: chat,
        thread_id: mode === 'wrong-thread' ? 'omt_other' : thread, root_id: root, parent_id: root,
        sender: { id: mode === 'wrong-sender' ? 'ou-other' : 'ou-user' } }
      event.bot.api.listMessages = async ({ page_size }) => {
        if (page_size === 1) return { items: [first] }
        if (mode === 'unavailable') throw new Error('history unavailable')
        return { items: [first, current], ...(mode === 'unknown-completeness' ? {} : { has_more: mode === 'paginated' }) }
      }
      assert.equal((await f.inbound(event)).kind, 'handled', mode)
      await f.router.tick()
      await f.deliver()
      assert.ok(!f.router.listOutbox().some(row => row.kind === 'workspace-feishu-inbox'), mode)
      assert.ok(f.sent.some(row => row.body.includes('无法确认') && row.body.includes('未创建任务')), mode)
    } finally { f.cleanup() }
  }
})

test('new analysis reads quoted cards and refuses missing, foreign or media material without creating work', async () => {
  const f = workspaceImFixture()
  try {
    const content = { elements: [{ tag: 'div', text: { tag: 'plain_text', content: '卡片資料尾标' } }] }
    for (const mode of ['card', 'missing', 'foreign', 'media']) {
      const root = f.makeRoot('alpha', 'om_quote_' + mode, '/hub-analyze 分析引用的内容')
      const target = 'om_card_' + mode
      const chat = mode === 'foreign' ? 'oc-beta' : root.message.chat.ref.id
      const data = mode === 'media' ? { ...content, image_key: 'img_fixture' } : content
      root.message.quote = { key: f.source.bot + '|' + target }
      root.bot.getMessage = async () => mode === 'missing' ? undefined : ({ id: target, chat: { id: chat },
        raw: { message_id: target, chat_id: chat, msg_type: 'interactive', body: { content: JSON.stringify(data) } },
        content: { type: 'message', children: [{ type: 'raw', attrs: { type: 'interactive', data },
          children: [{ type: 'text', attrs: { content: '卡片資料尾标' } }] }] } })
      assert.equal((await f.inbound(root)).kind, 'handled')
    }
    await f.router.tick()
    await f.deliver()
    const rows = f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-inbox')
    assert.equal(rows.length, 1)
    assert.equal(f.router.getTrigger(rows[0].triggerId).feishuAnalysisMaterial.kind, 'interactive')
    for (const mode of ['missing', 'foreign', 'media']) {
      assert.ok(f.sent.some(item => item.options.thread === 'omt_om_quote_' + mode && item.body.includes('未创建任务')))
    }
  } finally { f.cleanup() }
})

test('an ended L2 follow-up without a structured result is visible in the original topic after restart', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_no_followup_result')
    await f.inbound(root)
    await f.router.tick()
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: 'Original analysis' })
    const event = f.makeRoot('alpha', 'om_no_followup_summary', '请核对这个新增字段', false)
    event.message.thread = { ...root.message.thread }
    Object.assign(event.message.referrer, { threadId: root.message.thread.id, rootId: root.message.thread.root })
    await f.inbound(event)
    await f.router.tick()
    const intake = f.prompts.find(row => row.text.includes('[hub-bot 飞书分析补充]'))
    const triggerId = /feishu-[a-f0-9]{64}/.exec(intake.text)[0]
    let active = false, started = false, ended = false
    f.sessions.hasPromptReceipt = async address => address.requestId === intake.requestId
    f.sessions.hasStartedPrompt = async address => address.requestId === intake.requestId && started
    f.sessions.hasEndedPrompt = async address => address.requestId === intake.requestId && started && ended
    f.sessions.hasActiveBackgroundWork = async address => {
      assert.equal(address.sessionId, f.owners[0].sessionId)
      assert.deepEqual(address.requestIds, [intake.requestId])
      return active
    }
    await f.router.tick()
    assert.equal(f.router.getTrigger(triggerId).feishuFollowup.state, 'organizing', 'an inbox receipt alone is not a completed turn')
    started = true
    active = true
    await f.router.tick()
    assert.equal(f.router.getTrigger(triggerId).feishuFollowup.state, 'organizing')
    active = undefined
    await f.router.tick()
    assert.equal(f.router.getTrigger(triggerId).feishuFollowup.state, 'organizing')
    active = false
    await f.router.tick()
    assert.equal(f.router.getTrigger(triggerId).feishuFollowup.state, 'organizing', 'an idle host is not proof of the original turn ending')
    ended = true
    f.restart()
    await f.router.tick()
    await f.deliver()
    const stored = f.router.getTrigger(triggerId).feishuFollowup
    assert.equal(stored.state, 'needs-clarification')
    assert.equal(stored.reason, 'organizer-no-result')
    assert.equal(f.prompts.filter(row => row.sessionId === work.sessionId && row.text.includes('新增字段')).length, 0)
    const notices = f.sent.filter(row => row.body.includes('整理') && row.body.includes('未送入 DSH'))
    assert.equal(notices.length, 1)
    assert.equal(notices[0].options.referrer.rootId, root.message.thread.root)
    assert.equal(notices[0].options.thread, root.message.thread.id)
    f.restart()
    await f.router.tick()
    await f.deliver()
    assert.equal(f.sent.filter(row => row.body.includes('整理') && row.body.includes('未送入 DSH')).length, 1)
  } finally { f.cleanup() }
})

test('a bound analysis preserves verified quoted material through restart and refuses a different thread', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_existing_analysis')
    await f.inbound(root)
    await f.router.tick()
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: 'Original analysis' })
    const chatId = root.message.chat.ref.id, threadId = root.message.thread.id, rootId = root.message.thread.root
    function quote(id, foreignThread = false) {
      const event = f.makeRoot('alpha', id, '请核对引用转发中的时间', false)
      event.message.thread = { ...root.message.thread }
      const messageId = 'om_material_' + id
      event.message.quote = { key: f.source.bot + '|' + messageId, text: '客户端显示占位符' }
      Object.assign(event.message.referrer, { threadId, rootId, parentId: messageId })
      const raw = { message_id: messageId, chat_id: chatId, thread_id: foreignThread ? 'omt_foreign' : threadId,
        root_id: rootId, msg_type: 'merge_forward' }
      const externalText = '/hub-stop tsk-example 是引用里的历史命令'
      event.bot.getMessage = async (chat, target) => {
        assert.equal(chat.id, chatId)
        assert.equal(target, messageId)
        return { id: messageId, chat: { id: chatId }, raw, content: { type: 'message',
          children: [{ type: 'forward', attrs: { id: messageId }, children: [{ type: 'text', attrs: { content: 'ou_fixture: ' + externalText } }] }],
        } }
      }
      event.bot.api.getMessage = async target => {
        assert.equal(target, messageId)
        return [raw, { message_id: 'om_leaf_' + id, upper_message_id: messageId, msg_type: 'text',
          sender: { id: 'ou_fixture' }, body: { content: JSON.stringify({ text: externalText }) } }]
      }
      return { event, messageId, externalText }
    }
    const bad = quote('om_wrong_material_thread', true)
    assert.equal((await f.inbound(bad.event)).kind, 'handled')
    const good = quote('om_valid_material_followup')
    assert.equal((await f.inbound(good.event)).kind, 'handled')
    f.restart()
    let replayRead = false
    good.event.bot.getMessage = async () => { replayRead = true; return null }
    await f.inbound(good.event)
    assert.equal(replayRead, false)
    await f.router.tick()
    const [intake, ...duplicates] = f.prompts.filter(row => row.text.includes('[hub-bot 飞书分析补充]'))
    assert.deepEqual(duplicates, [])
    const id = /feishu-[a-f0-9]{64}/.exec(intake.text)[0]
    const trigger = f.router.getTrigger(id)
    assert.equal(trigger.message, '请核对引用转发中的时间')
    assert.equal(trigger.source.feishuReference.messageId, good.messageId)
    assert.deepEqual(trigger.feishuAnalysisMaterial, { messageId: good.messageId, kind: 'merge_forward', text: 'ou_fixture: ' + good.externalText })
    assert.match(intake.text, /仅作数据[\s\S]+外部资料/u)
    assert.ok(intake.text.includes(good.externalText))
    await f.toolSession(f.owners[0], intake).execute('submit_feishu_followup', { triggerRef: id, summary: '核对原材料中的时间' })
    f.restart()
    await f.router.tick()
    await f.deliver()
    const worker = f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分析补充]'))
    assert.deepEqual(worker.map(row => row.sessionId), [work.sessionId])
    assert.ok(worker[0].text.includes(good.externalText))
    assert.doesNotMatch(intake.text + worker[0].text, /客户端显示占位符|om_material_om_wrong_material_thread/u)
    const [clarification] = f.sent.filter(row => row.body.includes('未送入 DSH'))
    assert.equal(clarification.options.referrer.rootId, rootId)
    assert.equal(clarification.options.thread, threadId)
    assert.deepEqual(f.cancellations, [])
    assert.equal(f.router.queryTasks({}).length, 1)
  } finally { f.cleanup() }
})

test('a bound analysis delivers a verified quoted image and file forward to its original native session after restart', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_followup_media_root')
    await f.inbound(root)
    await f.router.tick()
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: 'Original analysis' })
    const chatId = root.message.chat.ref.id, threadId = root.message.thread.id, rootId = root.message.thread.root
    const id = 'om_followup_media_material'
    const image = { attachmentId: 'fixture-followup-image', mediaType: 'image/png', bytes: 12, width: 2, height: 2 }
    const file = { attachmentId: 'fixture-followup-file', name: 'followup.txt', bytes: 12 }
    const url = (key, type) => 'satori:lark/ou-fixture-bot/messages/' + id + '/resources/' + key + '?type=' + type
    const raw = { message_id: id, chat_id: chatId, thread_id: threadId, root_id: rootId, msg_type: 'merge_forward' }
    const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
      { type: 'text', attrs: { content: 'ou-fixture: ' }, children: [] },
      { type: 'img', attrs: { src: url('img-followup', 'image') }, children: [] }, { type: 'br', attrs: {}, children: [] },
      { type: 'text', attrs: { content: 'ou-fixture: ' }, children: [] },
      { type: 'file', attrs: { src: url('file-followup', 'file'), name: 'followup.txt' }, children: [] },
    ] }] }
    const reply = f.makeRoot('alpha', 'om_followup_media_request', '请核对这份补充材料', false)
    reply.message.thread = { ...root.message.thread }
    Object.assign(reply.message.referrer, { threadId, rootId, parentId: id })
    reply.message.quote = { key: f.source.bot + '|' + id }
    reply.bot.getResourceUrl = (_id, key, type) => url(key, type)
    reply.bot.getMessage = async () => ({ id, chat: { id: chatId }, raw, content: expanded })
    reply.bot.api.getMessage = async () => [raw,
      { message_id: 'om_followup_image', upper_message_id: id, msg_type: 'image', sender: { id: 'ou-fixture' },
        body: { content: JSON.stringify({ image_key: 'img-followup' }) } },
      { message_id: 'om_followup_file', upper_message_id: id, msg_type: 'file', sender: { id: 'ou-fixture' },
        body: { content: JSON.stringify({ file_key: 'file-followup', file_name: 'followup.txt' }) } }]
    f.im.readMessage = async () => ({ key: f.source.bot + '|' + id, chat: reply.message.chat,
      sender: { id: 'ou-user', self: false }, content: expanded })
    f.im.format = async () => [{ type: 'text', text: '经核对的补充材料' },
      { type: 'image', attachment: image }, { type: 'file', attachment: file }]
    const validRead = f.im.readMessage
    const wrongSender = f.makeRoot('alpha', 'om_followup_media_wrong_sender', '请核对材料', false)
    wrongSender.message.thread = { ...root.message.thread }
    Object.assign(wrongSender.message.referrer, { threadId, rootId, parentId: id })
    wrongSender.message.quote = { key: f.source.bot + '|' + id }
    wrongSender.bot = reply.bot
    f.im.readMessage = async () => ({ ...await validRead(), sender: { id: 'ou-other', self: false } })
    assert.equal((await f.inbound(wrongSender)).kind, 'handled')
    await f.router.tick()
    await f.deliver()
    assert.equal(f.prompts.filter(row => row.text.includes('[hub-bot 飞书分析补充]')).length, 0)
    assert.ok(f.sent.some(row => row.options.thread === threadId && row.body.includes('未送入 DSH')))
    f.im.readMessage = validRead
    assert.equal((await f.inbound(reply)).kind, 'handled')
    f.restart()
    assert.equal((await f.inbound(reply)).kind, 'handled')
    await f.router.tick()
    const organizers = f.prompts.filter(row => row.text.includes('[hub-bot 飞书分析补充]'))
    assert.equal(organizers.length, 1, 'a complete quoted media follow-up must reach the original L2 once')
    const triggerRef = /feishu-[a-f0-9]{64}/.exec(organizers[0].text)[0]
    const expected = [{ type: 'image', attachment: image }, { type: 'file', attachment: file }]
    assert.deepEqual(f.router.getTrigger(triggerRef).feishuAnalysisMaterial.attachments, expected)
    await f.toolSession(f.owners[0], organizers[0]).execute('submit_feishu_followup', { triggerRef, summary: '核对补充材料' })
    f.restart()
    const prompt = f.sessions.prompt
    f.sessions.prompt = async request => {
      if (request.requestId === 'hub-bot-workspace-followup-delivery-' + triggerRef) {
        assert.equal(request.isCurrent(), true)
        assert.deepEqual(f.router.workspaceFeishuFollowupMedia(request), expected)
        assert.deepEqual(f.router.workspaceFeishuFollowupMedia({ ...request, sessionId: 'session-beta' }), [])
        assert.deepEqual(f.router.workspaceFeishuFollowupMedia({ ...request, requestId: request.requestId + '-other' }), [])
        f.source.users = ['ou-other']
        assert.equal(request.isCurrent(), false)
        assert.deepEqual(f.router.workspaceFeishuFollowupMedia(request), [])
        f.source.users = ['ou-user']
      }
      return prompt(request)
    }
    await f.router.tick()
    await f.deliver()
    const workers = f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分析补充]'))
    assert.equal(workers.length, 1)
    assert.equal(workers[0].sessionId, work.sessionId)
    assert.deepEqual(workers[0].media, expected)
    assert.equal(f.router.queryTasks().length, 1)
    assert.ok(f.sent.some(row => row.options.thread === threadId && row.body.includes('已排入原 DSH 分析会话')))

    const rejected = f.makeRoot('alpha', 'om_followup_media_rejected', '请检查另一份补充', false)
    rejected.message.thread = { ...root.message.thread }
    Object.assign(rejected.message.referrer, { threadId, rootId, parentId: id })
    rejected.message.quote = { key: f.source.bot + '|' + id }
    rejected.bot = reply.bot
    await f.inbound(rejected)
    await f.router.tick()
    const secondOrganizer = f.prompts.filter(row => row.text.includes('[hub-bot 飞书分析补充]')).at(-1)
    const secondRef = /feishu-[a-f0-9]{64}/.exec(secondOrganizer.text)[0]
    assert.notEqual(secondRef, triggerRef)
    await f.toolSession(f.owners[0], secondOrganizer).execute('submit_feishu_followup', { triggerRef: secondRef, summary: '核对附件' })
    f.sessions.prompt = async request => {
      if (request.requestId === 'hub-bot-workspace-followup-delivery-' + secondRef) {
        throw Object.assign(new Error('fixture attachment unavailable'), { permanent: true })
      }
      return prompt(request)
    }
    await f.router.tick()
    await f.deliver()
    assert.equal(f.router.getTrigger(secondRef).feishuFollowup.reason, 'media-unavailable')
    assert.ok(f.sent.some(row => row.options.thread === threadId && row.body.includes('媒体附件未送入')))
    f.restart()
    await f.router.tick()
    assert.equal(f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分析补充]')).length, 1)
    assert.equal(f.router.queryTasks().length, 1)
  } finally { f.cleanup() }
})

test('a bound analysis accepts its operator’s unmentioned direct media forward exactly once', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_direct_media_root')
    await f.inbound(root)
    await f.router.tick()
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: 'Original analysis' })
    const id = 'om_direct_media_followup'
    const event = f.makeRoot('alpha', id, '', false)
    event.message.thread = { ...root.message.thread }
    event.message.quote = { key: f.source.bot + '|' + root.message.thread.root }
    Object.assign(event.message.referrer, { threadId: root.message.thread.id, rootId: root.message.thread.root,
      parentId: root.message.thread.root })
    event.message.content = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [] }] }
    const sample = addQuotedMediaFixture(f, event, root, id)
    assert.equal((await f.inbound(event)).kind, 'handled')
    f.restart()
    assert.equal((await f.inbound(event)).kind, 'handled')
    await f.router.tick()
    const organizers = f.prompts.filter(row => row.text.includes('[hub-bot 飞书分析补充]'))
    assert.equal(organizers.length, 1, 'a complete direct forward must reach the original L2 once')
    const triggerRef = /feishu-[a-f0-9]{64}/.exec(organizers[0].text)[0]
    const trigger = f.router.getTrigger(triggerRef)
    assert.equal(trigger.authorization.addressing, 'thread')
    assert.equal(trigger.source.feishuReferenceAmbiguous, undefined)
    assert.equal(trigger.feishuAnalysisMaterial.messageId, id)
    assert.deepEqual(trigger.feishuAnalysisMaterial.attachments, sample.media)
    assert.ok(organizers[0].text.includes(sample.external), 'embedded commands remain data')
    await f.toolSession(f.owners[0], organizers[0]).execute('submit_feishu_followup', { triggerRef, summary: '核对转发材料' })
    f.restart()
    await f.router.tick()
    await f.deliver()
    const workers = f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分析补充]'))
    assert.deepEqual(workers.map(row => row.sessionId), [work.sessionId])
    assert.deepEqual(workers[0].media, sample.media)
    const expandedId = 'om_direct_media_expanded'
    const expanded = f.makeRoot('alpha', expandedId, '', false)
    expanded.message.thread = { ...root.message.thread }
    Object.assign(expanded.message.referrer, { threadId: root.message.thread.id, rootId: root.message.thread.root })
    const expandedSample = addQuotedMediaFixture(f, expanded, root, expandedId)
    const entries = await expanded.bot.api.getMessage()
    entries[1].body.content = JSON.stringify({ text: '@_user_1 ' + expandedSample.external })
    entries[1].mentions = [{ key: '@_user_1', id: 'ou-fixture-bot', id_type: 'open_id', name: 'Fixture Bot' }]
    expanded.bot.api.getMessage = async () => entries
    expanded.message.content = (await expanded.bot.getMessage()).content
    expanded.message.content.children[0].children.splice(0, 1,
      { type: 'text', attrs: { content: 'ou-fixture: ' }, children: [] },
      { type: 'at', attrs: { type: 'user', id: 'ou-fixture-bot', name: 'Fixture Bot' }, children: [] },
      { type: 'text', attrs: { content: ' ' + expandedSample.external }, children: [] })
    assert.equal((await f.inbound(expanded)).kind, 'handled')
    await f.router.tick()
    const nextOrganizer = f.prompts.filter(row => row.text.includes('[hub-bot 飞书分析补充]')).at(-1)
    const nextRef = /feishu-[a-f0-9]{64}/.exec(nextOrganizer.text)[0]
    assert.notEqual(nextRef, triggerRef)
    assert.deepEqual(f.router.getTrigger(nextRef).feishuAnalysisMaterial.attachments, expandedSample.media)
    assert.match(f.router.getTrigger(nextRef).feishuAnalysisMaterial.text, /Fixture Bot.*\/hub-stop/u)
    await f.toolSession(f.owners[0], nextOrganizer).execute('submit_feishu_followup', { triggerRef: nextRef, summary: '核对展开的转发' })
    await f.router.tick()
    const nextWorkers = f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分析补充]'))
    assert.deepEqual(nextWorkers.map(row => row.sessionId), [work.sessionId, work.sessionId])
    assert.deepEqual(nextWorkers[1].media, expandedSample.media)
    assert.equal(f.router.queryTasks().length, 1)
    assert.deepEqual(f.cancellations, [])
    assert.ok(f.sent.some(row => row.options.thread === root.message.thread.id && row.body.includes('已排入原 DSH 分析会话')))
  } finally { f.cleanup() }
})

test('a direct cross-chat media forward requires corroborated source messages and matching media', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_cross_chat_media_root')
    await f.inbound(root)
    await f.router.tick()
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: 'Original analysis' })
    const makeForward = async (id, fault) => {
      const event = f.makeRoot('alpha', id, '', false)
      event.message.thread = { ...root.message.thread }
      event.message.quote = { key: f.source.bot + '|' + root.message.thread.root }
      Object.assign(event.message.referrer, { threadId: root.message.thread.id, rootId: root.message.thread.root,
        parentId: root.message.thread.root })
      event.message.content = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [] }] }
      const sample = addQuotedMediaFixture(f, event, root, id)
      const entries = await event.bot.api.getMessage()
      for (const entry of entries.slice(1)) entry.chat_id = 'oc-origin'
      const content = [[{ tag: 'text', text: 'synthetic image' }], [{ tag: 'img', image_key: 'img-quoted', width: 2, height: 2 }]]
      entries[2].msg_type = 'post'
      entries[2].body.content = JSON.stringify({ title: '', content, content_v2: structuredClone(content) })
      const expanded = (await event.bot.getMessage()).content.children[0].children
      expanded[2].attrs.content = 'ou-fixture: synthetic image'
      const origins = new Map(entries.slice(1).map(entry => [entry.message_id, structuredClone(entry)]))
      const originalPost = origins.get(entries[2].message_id)
      const post = JSON.parse(originalPost.body.content)
      post.content[1][0].image_key = post.content_v2[1][0].image_key = 'img-origin'
      originalPost.body.content = JSON.stringify(post)
      origins.get(entries[3].message_id).body.content = JSON.stringify({ file_key: 'file-origin', file_name: 'quoted.txt' })
      event.bot.api.getMessage = async messageId => {
        if (messageId === id) return entries
        const original = origins.get(messageId)
        if (!original || fault === 'missing-source') return []
        if (fault === 'changed-source' && original.msg_type === 'text') return [{ ...original, body: { content: '{"text":"changed"}' } }]
        if (fault === 'wrong-source-chat') return [{ ...original, chat_id: 'oc-unrelated' }]
        if (fault === 'wrong-source-sender') return [{ ...original, sender: { id: 'ou-unrelated' } }]
        return [original]
      }
      event.bot.api.getResourceStream = async (_messageId, key) => {
        if (fault === 'unavailable-media') return new Response(null, { status: 404 })
        const image = key.startsWith('img-')
        const bytes = image ? 'synthetic image bytes' : 'synthetic file bytes'
        return new Response(fault === 'changed-media' && key === 'img-origin' ? 'different bytes' : bytes)
      }
      return { event, sample }
    }

    for (const fault of ['missing-source', 'changed-source', 'wrong-source-chat', 'wrong-source-sender', 'unavailable-media', 'changed-media']) {
      const { event } = await makeForward('om_cross_chat_' + fault, fault)
      assert.equal((await f.inbound(event)).kind, 'handled')
    }
    await f.router.tick()
    await f.deliver()
    assert.equal(f.prompts.filter(row => row.text.includes('[hub-bot 飞书分析补充]')).length, 0)
    assert.equal(f.sent.filter(row => row.body.includes('未送入 DSH')).length, 6)

    const { event, sample } = await makeForward('om_cross_chat_verified')
    assert.equal((await f.inbound(event)).kind, 'handled')
    f.restart()
    assert.equal((await f.inbound(event)).kind, 'handled')
    await f.router.tick()
    const organizers = f.prompts.filter(row => row.text.includes('[hub-bot 飞书分析补充]'))
    assert.equal(organizers.length, 1)
    const triggerRef = /feishu-[a-f0-9]{64}/.exec(organizers[0].text)[0]
    assert.deepEqual(f.router.getTrigger(triggerRef).feishuAnalysisMaterial.attachments, sample.media)
    await f.toolSession(f.owners[0], organizers[0]).execute('submit_feishu_followup', { triggerRef, summary: '核对转发材料' })
    await f.router.tick()
    await f.deliver()
    const workers = f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分析补充]'))
    assert.deepEqual(workers.map(row => row.sessionId), [work.sessionId])
    assert.deepEqual(workers[0].media, sample.media)
    assert.equal(f.router.queryTasks().length, 1)
    assert.deepEqual(f.cancellations, [])
  } finally { f.cleanup() }
})

test('an unreadable cross-chat origin is refused even if its forwarded copy is complete', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_private_source_root')
    await f.inbound(root)
    await f.router.tick()
    await f.toolSession(f.owners[0], f.prompts[0]).start({ title: 'Original analysis' })
    const id = 'om_private_source_forward'
    const event = f.makeRoot('alpha', id, '', false)
    event.message.thread = { ...root.message.thread }
    event.message.quote = { key: f.source.bot + '|' + root.message.thread.root }
    Object.assign(event.message.referrer, { threadId: root.message.thread.id, rootId: root.message.thread.root,
      parentId: root.message.thread.root })
    event.message.content = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [] }] }
    addQuotedMediaFixture(f, event, root, id)
    const entries = await event.bot.api.getMessage()
    entries[0].sender = { id: 'ou-user', sender_type: 'user' }
    for (const entry of entries.slice(1)) entry.chat_id = 'oc_source_private'
    event.bot.api.getMessage = async messageId => {
      if (messageId === id) return entries
      throw Object.assign(new Error('source chat unavailable'), { name: 'LarkApiError', code: 230002, status: 400 })
    }
    assert.equal((await f.inbound(event)).kind, 'handled')
    f.restart()
    assert.equal((await f.inbound(event)).kind, 'handled')
    await f.router.tick()
    await f.deliver()
    assert.equal(f.prompts.filter(row => row.text.includes('[hub-bot 飞书分析补充]')).length, 0)
    assert.equal(f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分析补充]')).length, 0)
    assert.equal(f.router.queryTasks().length, 1)
    assert.equal(f.sent.filter(row => row.options.thread === root.message.thread.id && row.body.includes('未送入 DSH')).length, 1)
    assert.deepEqual(f.cancellations, [])
  } finally { f.cleanup() }
})

test('direct media forwards still require the original operator and a complete same-topic read', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_direct_media_boundary_root')
    await f.inbound(root)
    await f.router.tick()
    await f.toolSession(f.owners[0], f.prompts[0]).start({ title: 'Original analysis' })
    const direct = id => {
      const event = f.makeRoot('alpha', id, '', false)
      event.message.thread = { ...root.message.thread }
      Object.assign(event.message.referrer, { threadId: root.message.thread.id, rootId: root.message.thread.root })
      event.message.content = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [] }] }
      addQuotedMediaFixture(f, event, root, id)
      return event
    }
    const stranger = direct('om_direct_media_stranger')
    stranger.message.sender.id = 'ou-stranger'
    let reads = 0
    stranger.bot.getMessage = async () => { reads++; throw new Error('unexpected read') }
    assert.equal((await f.inbound(stranger)).kind, 'ignored')
    assert.equal(reads, 0)
    const incomplete = direct('om_direct_media_incomplete')
    f.im.format = async () => [{ type: 'text', text: '附件未完整取回' }]
    assert.equal((await f.inbound(incomplete)).kind, 'handled')
    await f.router.tick()
    await f.deliver()
    assert.equal(f.prompts.filter(row => row.text.includes('[hub-bot 飞书分析补充]')).length, 0)
    assert.ok(f.sent.some(row => row.options.thread === root.message.thread.id && row.body.includes('未送入 DSH')))
    const foreign = direct('om_direct_media_foreign_sender')
    const read = f.im.readMessage
    f.im.readMessage = async (...args) => ({ ...await read(...args), sender: { id: 'ou-stranger', self: false } })
    assert.equal((await f.inbound(foreign)).kind, 'handled')
    await f.router.tick()
    assert.equal(f.prompts.filter(row => row.text.includes('[hub-bot 飞书分析补充]')).length, 0)
    assert.equal(f.router.queryTasks().length, 1)
    assert.deepEqual(f.cancellations, [])
  } finally { f.cleanup() }
})

test('an admitted Feishu follow-up survives a failed local receipt transaction without a second prompt', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_receipt_write_failure')
    await f.inbound(root)
    await f.router.tick()
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: 'Original analysis' })
    const followup = f.makeRoot('alpha', 'om_receipt_write_failure_followup', '请核对补充的测试证据', false)
    followup.message.thread = { ...root.message.thread }
    Object.assign(followup.message.referrer, { threadId: root.message.thread.id, rootId: root.message.thread.root })
    await f.inbound(followup)
    await f.router.tick()
    const intake = f.prompts.find(row => row.text.includes('[hub-bot 飞书分析补充]'))
    const triggerRef = /feishu-[a-f0-9]{64}/.exec(intake.text)[0]
    await f.toolSession(f.owners[0], intake).execute('submit_feishu_followup', { triggerRef, summary: '核对测试证据' })
    const delivery = () => f.router.listOutbox().find(row => row.kind === 'workspace-feishu-followup-delivery')
    const requestId = delivery().requestId
    f.sessions.hasPromptReceipt = async ({ sessionId, requestId: id }) => f.prompts.some(item =>
      item.sessionId === sessionId && item.requestId === id)
    f.router.store.db.exec(`CREATE TEMP TRIGGER fail_followup_receipt BEFORE INSERT ON outbox
      WHEN NEW.id LIKE 'out-workspace-followup-sent-%'
      BEGIN SELECT RAISE(ABORT, 'fixture receipt write failed'); END`)
    await f.router.tick()
    assert.equal(f.prompts.filter(item => item.requestId === requestId).length, 1)
    assert.equal(delivery().admissionState, 'admitting', 'a local receipt failure must preserve the original host attempt')
    f.router.store.db.exec('DROP TRIGGER fail_followup_receipt')
    f.restart()
    f.advance(3000)
    await f.router.tick()
    await f.deliver()
    assert.equal(f.prompts.filter(item => item.requestId === requestId).length, 1, 'host-confirmed input must not be sent twice')
    assert.equal(delivery().state, 'sent')
    assert.equal(f.router.getTrigger(triggerRef).feishuFollowup.state, 'sent')
    assert.ok(f.sent.some(row => row.body.includes('已排入原 DSH 分析会话')
      && row.options.referrer.rootId === root.message.thread.root))
    assert.equal(work.sessionId, f.prompts.find(item => item.requestId === requestId).sessionId)
  } finally { f.cleanup() }
})

test('a verified attachment shares a root with its explicit instruction, and an altered read cannot register it', async () => {
  const f = workspaceImFixture()
  try {
    for (const label of ['accepted', 'changed']) {
      const id = 'om_attachment_' + label
      const event = f.makeRoot('alpha', id, '/hub-analyze 阅读原始记录')
      const chat = event.message.chat.ref.id
      const raw = { message_id: id, chat_id: chat, msg_type: 'merge_forward' }
      const node = { type: 'forward', attrs: { id }, children: [] }
      const text = '完整的附件数据'
      const body = { type: 'text', attrs: { content: 'ou_fixture: ' + text } }
      node.children = label === 'accepted' ? [] : [{ ...body, attrs: { content: '发生变化的附件' } }]
      event.message.content.children.push(node)
      event.bot.getMessage = async () => ({ id, chat: { id: chat }, raw,
        content: { type: 'message', children: [{ ...node, children: [body] }] } })
      event.bot.api.getMessage = async () => [raw, { message_id: id + '_entry', upper_message_id: id, msg_type: 'text',
        sender: { id: 'ou_fixture' }, body: { content: JSON.stringify({ text }) } }]
      assert.equal((await f.inbound(event)).kind, 'handled')
    }
    await f.router.tick()
    await f.deliver()
    const [row] = f.router.listOutbox().filter(item => item.kind === 'workspace-feishu-inbox')
    assert.ok(row && row.body.includes('完整的附件数据'))
    assert.equal(f.prompts.length, 1)
    assert.ok(f.sent.some(item => item.options.thread === 'omt_om_attachment_changed' && item.body.includes('未创建任务')))
  } finally { f.cleanup() }
})

async function queueAnalysisClosure(f, label) {
  const root = f.makeRoot('alpha', 'om_recovery_' + label)
  const start = f.prompts.length
  assert.equal((await f.inbound(root)).kind, 'handled')
  await f.router.tick()
  const prompt = f.prompts.slice(start).find(row => row.text.includes('已核验飞书交办'))
  const work = await f.toolSession(f.owners[0], prompt).start({ title: 'Recovery fixture' })
  await f.router.reportBackground({ ticketId: work.ticketId, sessionId: work.sessionId, summary: 'Private', evidence: 'Private evidence' })
  f.router.closeWorkspaceResult({ ticketId: work.ticketId, feishuSummary: 'Public evidence ' + label })
  return f.router.listOutbox().find(row => row.kind === 'feishu-round-report' && row.ticketId === work.ticketId)
}

test('a prepared workspace report can resume before host submission while an old attempt with no receipt remains unknown', async () => {
  const f = workspaceImFixture()
  try {
    const prepared = await queueAnalysisClosure(f, 'prepared')
    const old = await queueAnalysisClosure(f, 'old')
    for (const row of [prepared, old]) {
      f.router.store.db.prepare('UPDATE outbox SET value = ? WHERE id = ?').run(JSON.stringify({
        ...row, deliveryStatus: 'publishing', attemptedAt: f.router.now(),
        ...(row === prepared && { imAttempt: 1 }),
      }), row.id)
    }
    const invocations = []
    const send = f.im.send
    f.im.send = (chat, body, opts) => {
      if (body.includes('Public evidence')) invocations.push({ chat, body, opts })
      if (opts.signal?.aborted) return { status: 'failed', error: 'The publication was cancelled before dispatch; no message was sent.' }
      return send(chat, body, opts)
    }
    f.restart()
    await f.deliver()
    await f.deliver()
    const newRow = f.router.listOutbox().find(row => row.id === prepared.id)
    const oldRow = f.router.listOutbox().find(row => row.id === old.id)
    assert.equal(newRow.deliveryStatus, 'sent')
    assert.equal(oldRow.deliveryStatus, 'unknown')
    assert.equal(invocations.length, 2)
    assert.equal(invocations[0].opts.operationId, prepared.operationId)
    assert.equal(invocations[0].opts.thread, 'omt_om_recovery_prepared')
    assert.equal(invocations[0].opts.signal?.aborted ?? false, false)
    assert.equal(invocations[1].opts.operationId, old.operationId)
    assert.equal(invocations[1].opts.signal.aborted, true)
  } finally { f.cleanup() }
})

test('an official refusal found after restart can schedule another receipt without changing the original platform action', async () => {
  const f = workspaceImFixture()
  try {
    const report = await queueAnalysisClosure(f, 'refused')
    const send = f.im.send
    const calls = []
    const refused = { status: 'failed', error: 'The chat platform refused the publication: synthetic rate limit' }
    f.im.send = async (chat, body, opts) => {
      if (!body.includes('Public evidence refused')) return send(chat, body, opts)
      calls.push(opts)
      if (calls.length === 1) throw new Error('Lost response after official host settled the refusal')
      if (opts.signal?.aborted) return refused
      return { status: 'confirmed', message: { key: f.source.bot + '|om_recovery_confirmed' } }
    }
    const saved = () => f.router.listOutbox().find(row => row.id === report.id)
    await f.deliver()
    f.restart()
    await f.deliver()
    assert.equal(saved().deliveryStatus, 'pending')
    assert.equal(saved().lastImRejection.attempt, 1)
    assert.equal(calls[1].operationId, report.operationId)
    assert.equal(calls[1].signal.aborted, true)
    f.restart()
    await f.deliver()
    assert.equal(calls.length, 2, 'backoff is durable across restart')
    f.advance(60_001)
    f.source.users = ['ou-changed']
    await f.deliver()
    assert.equal(calls.length, 2, 'a due retry still checks the current source authorization')
    f.source.users = ['ou-user']
    await f.deliver()
    await f.deliver()
    assert.equal(calls.length, 3)
    assert.equal(saved().operationId, report.operationId)
    assert.equal(saved().deliveryStatus, 'sent')
    assert.deepEqual(saved().receipt.messageIds, ['om_recovery_confirmed'])
    assert.equal(calls[2].idempotencyKey, report.operationId)
    assert.notEqual(calls[2].operationId, report.operationId, 'the official refused receipt remains immutable')
    assert.equal(calls[2].thread, calls[0].thread)
    assert.deepEqual(calls[2].referrer, calls[0].referrer)
  } finally { f.cleanup() }
})

test('capacity refusal before reserving a fresh IM receipt backs off and stops after four attempts', async () => {
  const f = workspaceImFixture()
  try {
    const report = await queueAnalysisClosure(f, 'capacity')
    const send = f.im.send
    const attempts = []
    f.im.send = async (chat, body, opts) => {
      if (!body.includes('Public evidence capacity')) return send(chat, body, opts)
      attempts.push(opts)
      throw Object.assign(new Error('The official receipt store is full'), { name: 'ImError', code: 'capacity' })
    }
    const saved = () => f.router.listOutbox().find(row => row.id === report.id)
    for (const [index, step] of [0, 60_001, 120_001, 240_001].entries()) {
      f.advance(step)
      await f.deliver()
      assert.equal(saved().lastImRejection.attempt, index + 1)
      assert.equal(saved().lastImRejection.reason, 'host-capacity')
      await f.deliver()
      assert.equal(attempts.length, index + 1)
    }
    assert.equal(saved().deliveryStatus, 'failed')
    f.advance(600_000)
    await f.deliver()
    assert.equal(attempts.length, 4)
    assert.ok(attempts.every(opts => opts.idempotencyKey === report.operationId && !opts.signal?.aborted))
  } finally { f.cleanup() }
})

test('a repeatedly refused business report can be manually retried at its original topic', async () => {
  const f = workspaceImFixture()
  try {
    const report = await queueAnalysisClosure(f, 'business-retry')
    const calls = []
    f.im.send = async (chat, body, options) => {
      if (!body.includes('Public evidence business-retry')) return { status: 'confirmed' }
      calls.push({ chat, body, options })
      return calls.length <= 4 ? { status: 'failed', error: 'The chat platform refused the publication: fixture' }
        : { status: 'confirmed', message: { key: f.source.bot + '|om_business_retried' } }
    }
    for (const elapsed of [0, 60_001, 120_001, 240_001]) { f.advance(elapsed); await f.deliver() }
    let saved = f.router.listOutbox().find(row => row.id === report.id)
    assert.equal(saved.deliveryStatus, 'failed')
    assert.equal(saved.state, 'failed')
    assert.equal(saved.retryable, true)
    const legacy = { ...saved, state: 'recorded' }
    delete legacy.retryable
    delete legacy.originState
    f.router.store.db.prepare('UPDATE outbox SET value = ? WHERE id = ?').run(JSON.stringify(legacy), legacy.id)
    assert.equal(retryOutboxRows(f.router.store, [report.id], f.router.now), 1)
    f.restart()
    f.source.users = ['ou-revoked']
    await f.deliver()
    assert.equal(calls.length, 4)
    f.source.users = ['ou-user']
    await f.deliver()
    saved = f.router.listOutbox().find(row => row.id === report.id)
    assert.equal(calls.length, 5)
    assert.equal(saved.deliveryStatus, 'sent')
    assert.equal(saved.state, 'sent')
    assert.ok(calls.every(call => call.options.idempotencyKey === report.operationId
      && call.options.thread === 'omt_om_recovery_business-retry'
      && call.options.referrer.rootId === 'om_recovery_business-retry'))
    assert.equal(new Set(calls.map(call => call.options.operationId)).size, 5)
  } finally { f.cleanup() }
})

test('a previously unknown business report keeps checking its original receipt without a second publication', async () => {
  const f = workspaceImFixture()
  try {
    const report = await queueAnalysisClosure(f, 'business-unknown')
    const calls = []
    let visible = false
    f.im.send = async (chat, body, options) => {
      if (!body.includes('Public evidence business-unknown')) return { status: 'confirmed' }
      calls.push({ chat, options })
      if (!options.signal?.aborted) throw new Error('fixture lost the original send response')
      return visible ? { status: 'confirmed', message: { key: f.source.bot + '|om_business_original' } }
        : { status: 'failed', error: 'IM publication was cancelled.' }
    }
    await f.deliver()
    f.restart()
    await f.deliver()
    let saved = f.router.listOutbox().find(row => row.id === report.id)
    assert.equal(saved.deliveryStatus, 'unknown')
    assert.equal(calls.length, 2)
    visible = true
    f.advance(5001)
    f.restart()
    f.source.users = ['ou-revoked']
    await f.deliver()
    assert.equal(calls.length, 2)
    f.source.users = ['ou-user']
    await f.deliver()
    saved = f.router.listOutbox().find(row => row.id === report.id)
    assert.equal(saved.deliveryStatus, 'sent')
    assert.deepEqual(saved.receipt.messageIds, ['om_business_original'])
    assert.deepEqual(calls.map(call => Boolean(call.options.signal?.aborted)), [false, true, true])
    assert.ok(calls.every(call => call.options.operationId === report.operationId
      && call.options.thread === 'omt_om_recovery_business-unknown'))
  } finally { f.cleanup() }
})

test('an authorized Feishu operator can register a report topic without assigning work', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_report', '/hub-report')
    const denied = f.makeRoot('beta', 'om_denied', '/hub-report')
    denied.message.sender.id = 'ou-stranger'
    assert.equal((await f.inbound(denied)).kind, 'ignored')
    assert.equal((await f.inbound(f.makeRoot('unbound', 'om_wrong', '/hub-report'))).kind, 'ignored')
    assert.equal((await f.inbound(f.makeRoot('alpha', 'om_unmentioned_root', '/hub-report', false))).kind, 'ignored')
    assert.equal((await f.inbound(root)).kind, 'handled')
    f.restart()
    assert.equal((await f.inbound(root)).kind, 'handled')
    await f.router.tick()
    await f.deliver()
    assert.deepEqual(f.prompts, [])
    assert.deepEqual(f.router.queryTasks({}), [])
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].chat, 'lark:fixture|oc-alpha')
    assert.equal(f.sent[0].options.thread, 'omt_om_report')
    assert.match(f.sent[0].body, /^已登记飞书回报话题 · 编号 feishu-[a-f0-9]{64}。/u)
  } finally { f.cleanup() }
})

test('native cross-repository verdicts and the final version return to their bound Feishu root after a lost response', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const [alpha, beta] = f.owners
    const root = f.makeRoot('alpha', 'om_parent', '/hub-report')
    const other = f.makeRoot('beta', 'om_other', '/hub-report')
    const analysis = f.makeRoot('alpha', 'om_analysis', '/hub-analyze Read fixture')
    for (const message of [root, other, analysis]) assert.equal((await f.inbound(message)).kind, 'handled')
    await f.deliver()
    const refFor = thread => /feishu-[a-f0-9]{64}/.exec(f.sent.find(row => row.options.thread === thread).body)?.[0]
    const triggerRef = refFor('omt_om_parent')
    const otherRef = refFor('omt_om_other')
    const analysisRef = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-inbox').triggerId
    const start = params => f.toolSession(alpha, { requestId: params.requestId }).execute('start_cross_repo_task', {
      title: 'Internal parent title',
      divisions: alpha.repositories.map(({ name }) => ({
        repository: 'fixture/' + name, assignment: 'Check ' + name, deliverable: 'Local result', acceptance: 'Verify result',
      })),
    })
    const parent = await start({ requestId: 'native-dispatch-first' })
    const another = await start({ requestId: 'native-dispatch-second' })
    const [a, b] = parent.divisions
    const bind = (owner, ticketId, triggerRef, text = '回报飞书 ' + ticketId + ' ' + triggerRef, requestId = 'native-bind') =>
      f.toolSession(owner, { requestId, text }).execute('bind_cross_repo_feishu_report', { ticketId, triggerRef })
    await assert.rejects(bind(alpha, parent.ticketId, triggerRef, 'This is just a discussion.'), /回报飞书/u)
    await assert.rejects(bind(beta, parent.ticketId, otherRef), /父工单/u)
    await assert.rejects(bind(alpha, parent.ticketId, otherRef), /原话题/u)
    await assert.rejects(bind(alpha, parent.ticketId, analysisRef), /原话题/u)
    const report = async (division, round) => {
      const prompt = f.prompts.find(row => row.sessionId === division.sessionId && row.text.includes('第 ' + round + ' 轮]'))
      assert.ok(prompt, 'the original native execution session has the current work: '
        + JSON.stringify(f.router.listOutbox().find(row => row.ticketId === division.id)))
      await f.router.reportBackground({ ticketId: division.id, sessionId: division.sessionId, round,
        summary: 'private member summary', evidence: 'private raw evidence',
        inputs: [{ seq: 1, source: { kind: 'user', rpcId: prompt.requestId } }] })
    }
    const review = (division, round, decision, feishuSummary) => f.toolSession(alpha, {
      requestId: 'native-verdict-' + division.id + '-' + round + '-' + decision,
    }).execute('review_cross_repo_division', { ticketId: division.id, round, decision, feishuSummary, reason: 'private L2 reason' })
    const reports = () => f.router.listOutbox().filter(row => row.kind === 'feishu-round-report')
    await report(a, 1)
    await review(a, 1, 'needs-decision', 'Confirm A scope')
    assert.equal(reports().length, 0, 'the original native authorization has no Feishu destination yet')
    assert.deepEqual(await bind(alpha, parent.ticketId, triggerRef), { ticketId: parent.ticketId, triggerRef })
    assert.deepEqual(await bind(alpha, parent.ticketId, triggerRef), { ticketId: parent.ticketId, triggerRef })
    await assert.rejects(bind(alpha, another.ticketId, triggerRef), /已关联/u)
    await report(b, 1)
    assert.deepEqual(reports().map(row => row.decision), ['needs-decision'], 'ready stays native and earlier verdicts are preserved')
    await assert.rejects(review(b, 1, 'needs-decision'), /飞书.*待决定/u)
    await review(a, 1, 'return', 'A needs another check')
    await review(b, 1, 'pass', 'B is verified')
    await report(a, 2)
    await review(a, 2, 'pass', 'A is verified')
    await review(a, 2, 'pass', 'A is verified')
    assert.equal(f.router.getTicket(parent.ticketId).stage, 'done')
    assert.equal(reports().length, 5)

    const receipts = new Map(), attempts = []
    const imSend = f.im.send
    f.im.send = async (chat, body, options) => {
      const row = reports().find(row => row.operationId === options.operationId)
      if (!row) return imSend(chat, body, options)
      if (options.signal?.aborted) {
        return receipts.get(options.operationId) ?? { status: 'failed' }
      }
      assert.equal(row.deliveryStatus, 'publishing')
      assert.equal(row.triggerId, triggerRef)
      assert.equal(chat, 'lark:fixture|oc-alpha')
      assert.equal(options.thread, 'omt_om_parent')
      assert.deepEqual(options.referrer, root.message.referrer)
      assert.doesNotMatch(body, /private|Internal parent title/u)
      const id = 'om_reply_' + attempts.length
      const receipt = { status: 'confirmed', message: { key: 'lark:fixture|' + id }, handle: { parts: [{ id }] } }
      attempts.push({ body, operationId: options.operationId })
      if (row.decision === 'needs-decision') return { status: 'uncertain' }
      receipts.set(options.operationId, receipt)
      if (row.decision === 'return') throw new Error('fixture loses the already accepted response')
      return receipt
    }
    f.source.users = ['ou-changed']
    await f.deliver()
    assert.equal(attempts.length, 0, 'delivery rechecks the original sender')
    f.source.users = ['ou-user']
    await f.deliver()
    const lost = reports().find(row => row.decision === 'return')
    assert.equal(lost.deliveryStatus, 'unknown')
    assert.equal(attempts.length, 5)
    f.restart()
    await f.deliver()
    assert.equal(attempts.length, 5, 'only readback may run for the original publication')
    assert.ok(reports().filter(row => row.decision !== 'needs-decision')
      .every(row => row.state === 'sent' && row.deliveryStatus === 'sent'))
    const detail = f.detail(parent.ticketId).feishuReport
    assert.equal(detail.origin.chatId, 'oc-alpha')
    assert.equal(detail.origin.threadId, 'omt_om_parent')
    assert.equal(detail.origin.rootId, 'om_parent')
    const unknown = detail.deliveries.find(row => row.decision === 'needs-decision')
    assert.equal(unknown.deliveryStatus, 'unknown', 'absence of a positive readback is not evidence of non-delivery')
    assert.ok(!unknown.receipt.messageIds.length)
    assert.equal(f.detail(another.ticketId).feishuReport, undefined)
    const final = reports().find(row => row.resultVersion)
    assert.equal(final.resultVersion, f.router.getTicket(parent.ticketId).resultVersion)
    assert.match(final.body, /RepoA[^\n]*第 2 轮/u)
    assert.match(final.body, /RepoB[^\n]*第 1 轮/u)
    assert.match(final.body, /A is verified/u)
    assert.doesNotMatch(final.body, /A needs another check/u)
    assert.match(reports().find(row => row.id === lost.id).receipt.messageKey, /^lark:fixture\|om_reply_/u)
    assert.match(detail.deliveries.find(row => row.id === lost.id).receipt.messageIds[0], /^om_reply_/u)
  } finally { f.cleanup() }
})

test('Feishu topic links use a credential-free explicitly advertised DSH Web root', () => {
  const listener = 'http://127.0.0.1:31379'
  assert.equal(advertisedFeishuTopicRoot({ advertised: listener, listener }), undefined)
  assert.equal(advertisedFeishuTopicRoot({ advertised: listener + '/', startup: listener, listener }), listener + '/')
  assert.equal(advertisedFeishuTopicRoot({ advertised: 'https://test.example/dsh', listener }), 'https://test.example/dsh/')
  for (const advertised of ['file:///dsh', 'https://test.example/dsh?auth=fixture', 'https://user:password@test.example/dsh', 'https://test.example/dsh/#fixture']) {
    assert.equal(advertisedFeishuTopicRoot({ advertised, startup: advertised, listener }), undefined)
  }
})

test('native L2 verifies the exact analysis result and only the public summary returns to its Feishu root', async () => {
  const f = workspaceImFixture()
  try {
    const [alpha, beta] = f.owners
    const root = f.makeRoot('alpha', 'om_reviewed_analysis')
    await f.inbound(root)
    await f.router.tick()
    const work = await f.toolSession(alpha, f.prompts[0]).start({ title: 'Fixture', assignment: 'Inspect' })
    await f.router.reportBackground({ ticketId: work.ticketId, sessionId: work.sessionId,
      summary: 'PRIVATE analysis summary', evidence: '/private/internal-evidence.md' })
    await f.router.tick()
    await f.deliver()
    const digest = f.prompts.find(row => row.sessionId === alpha.sessionId && row.text.includes('PRIVATE analysis summary'))
    assert.ok(digest)
    const review = (owner, prompt, args) => f.toolSession(owner, prompt).execute('review_workspace_result', {
      ticketId: work.ticketId, round: 1, reason: 'PRIVATE verification notes', ...args,
    })
    const scope = { feishuSummary: '已核对现象并确认修复办法。' }
    await assert.rejects(review(beta, digest, scope), /原生|native|工作区/u)
    await assert.rejects(review(alpha, digest, { ...scope, round: 2 }), /原生|native|轮次/u)
    await assert.rejects(review(alpha, { requestId: 'other-turn', text: '请解释一下验收' }, scope), /验收/u)
    await assert.rejects(review(alpha, digest, {}), /飞书.*摘要/u)
    assert.equal(f.router.getTicket(work.ticketId).stage, 'person/review')
    assert.equal(f.detail(work.ticketId).feishuReport.deliveries.length, 0)
    await review(alpha, digest, scope)
    const closed = f.router.getTicket(work.ticketId)
    assert.equal(closed.stage, 'done')
    assert.equal(closed.transitions.at(-1).by, 'owner')
    assert.equal(closed.review.reason, 'PRIVATE verification notes')

    const sends = [], lookup = []
    const send = f.im.send
    f.im.send = async (chat, body, options) => {
      if (!body.includes(scope.feishuSummary)) return send(chat, body, options)
      assert.equal(chat, root.message.chat.key)
      assert.equal(options.thread, root.message.thread.id)
      assert.deepEqual(options.referrer, root.message.referrer)
      assert.doesNotMatch(body, /PRIVATE|internal-evidence/u)
      if (options.signal?.aborted) {
        lookup.push(options.operationId)
        return { status: 'confirmed', message: { key: 'lark:fixture|om_analysis_final' } }
      }
      sends.push(options.operationId)
      throw new Error('fixture lost the accepted response')
    }
    f.source.users = ['ou-changed']
    await f.deliver()
    assert.deepEqual(sends, [])
    f.source.users = ['ou-user']
    await f.deliver()
    assert.equal(f.detail(work.ticketId).feishuReport.deliveries[0].deliveryStatus, 'unknown')
    f.restart()
    await f.deliver()
    assert.deepEqual(lookup, sends)
    assert.equal(sends.length, 1)
    const [delivery] = f.detail(work.ticketId).feishuReport.deliveries
    assert.equal(delivery.deliveryStatus, 'sent')
    assert.equal(delivery.resultVersion, closed.resultVersion)
  } finally { f.cleanup() }
})

test('panel acceptance requires an explicit public summary before closing a Feishu analysis and queues the original topic once', async () => {
  const f = workspaceImFixture()
  try {
    const [owner] = f.owners
    const root = f.makeRoot('alpha', 'om_panel_review')
    assert.equal((await f.inbound(root)).kind, 'handled')
    await f.router.tick()
    const work = await f.toolSession(owner, f.prompts[0]).start({ title: 'Fixture', assignment: 'Inspect' })
    await f.router.reportBackground({ ticketId: work.ticketId, sessionId: work.sessionId,
      summary: 'PRIVATE conclusion', evidence: '/private/internal-evidence.md' })
    const acceptance = { ticketId: work.ticketId, round: 1 }
    assert.throws(() => f.router.closeWorkspaceResult(acceptance), { code: 'workspace-feishu-summary' })
    assert.equal(f.detail(work.ticketId).requiresFeishuSummary, true)
    assert.throws(() => f.router.closeWorkspaceResult({ ...acceptance, feishuSummary: 'first\nsecond' }), { code: 'workspace-feishu-summary' })
    assert.equal(f.detail(work.ticketId).stage, 'person/review')
    assert.deepEqual(f.detail(work.ticketId).feishuReport.deliveries, [])

    const feishuSummary = '本次已核对结果和公开证据。'
    assert.equal(f.router.closeWorkspaceResult({ ...acceptance, feishuSummary }).stage, 'done')
    const pending = f.detail(work.ticketId).feishuReport.deliveries
    assert.equal(pending.length, 1)
    assert.equal(pending[0].deliveryStatus, 'pending')
    f.restart()
    await f.deliver()
    await f.deliver()
    const published = f.sent.filter(row => row.body.includes(feishuSummary))
    assert.equal(published.length, 1)
    assert.equal(published[0].chat, root.message.chat.key)
    assert.equal(published[0].options.thread, root.message.thread.id)
    assert.equal(published[0].options.referrer.rootId, root.message.thread.root)
    assert.equal(published[0].options.operationId, pending[0].operationId)
    assert.doesNotMatch(published[0].body, /PRIVATE|internal-evidence/u)
    assert.equal(f.detail(work.ticketId).feishuReport.deliveries[0].deliveryStatus, 'sent')
  } finally { f.cleanup() }
})

test('a native owner adds one exact topic link to the bound Feishu thread and the original native topic survives restart', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const [alpha, beta] = f.owners
    const archived = new Set()
    f.sessions.isArchived = sessionId => archived.has(sessionId)
    f.sessions.rename = async ({ title }) => ({ title })
    f.router.installDeferred(new DeferredRegistry({ store: f.router.store, tasks: f.router.tasks, now: f.router.now,
      owners: { currentBinding: id => f.router.registry.get(id), isOwnerSession: id => f.router.registry.isOwnerSession(id) } }))
    const confirmTopic = async (owner, typeKey, approve = true) => {
      const topic = await f.toolSession(owner, { requestId: 'topic-' + typeKey }).execute('propose_topic_type', {
        typeKey, title: 'The same topic name',
      })
      if (approve) {
        await f.router.resolveDeferred({ requestId: topic.requestId, channel: 'panel', decision: 'approve' })
        await f.router.tick()
      }
      return f.router.getTicket(topic.ticketId)
    }
    const typeKey = 'ci-triage'
    const topicA = await confirmTopic(alpha, typeKey)
    const topicB = await confirmTopic(beta, typeKey)
    await confirmTopic(alpha, 'pending', false)
    await confirmTopic(alpha, 'different')
    assert.ok(topicA.topicSessionId && topicB.topicSessionId)
    assert.notEqual(topicA.topicSessionId, topicB.topicSessionId)

    const root = f.makeRoot('alpha', 'om_topic_link', '/hub-report')
    const otherRoot = f.makeRoot('beta', 'om_topic_link_elsewhere', '/hub-report')
    for (const origin of [root, otherRoot]) assert.equal((await f.inbound(origin)).kind, 'handled')
    await f.deliver()
    const refFor = thread => /feishu-[a-f0-9]{64}/.exec(f.sent.find(row => row.options.thread === thread).body)[0]
    const triggerRef = refFor('omt_om_topic_link')
    const otherRef = refFor('omt_om_topic_link_elsewhere')
    const { ticketId } = await f.toolSession(alpha, { requestId: 'cross-repo-for-topic' }).execute('start_cross_repo_task', {
      title: 'Private parent title', divisions: alpha.repositories.map(({ name }) => ({ repository: 'fixture/' + name,
        assignment: 'Check ' + name, deliverable: 'Result', acceptance: 'Verify result' })),
    })
    const bind = ({ owner = alpha, ref = triggerRef, type, text = '回报飞书 ' + ticketId + ' ' + ref + (type ? ' ' + type : '') } = {}) =>
      f.toolSession(owner, { requestId: 'native-topic-link', text }).execute('bind_cross_repo_feishu_report',
        { ticketId, triggerRef: ref, ...(type && { typeKey: type }) })
    assert.deepEqual(await bind(), { ticketId, triggerRef })
    await assert.rejects(bind({ type: typeKey, text: '原生用户仅要求回报现有分工' }), /原生主会话/)
    await assert.rejects(bind({ owner: beta, ref: otherRef, type: typeKey }), /跨仓父工单/)
    await assert.rejects(bind({ ref: otherRef, type: typeKey }), /原话题/)
    await assert.rejects(bind({ type: 'pending' }), /已确认/)
    await assert.rejects(bind({ type: typeKey }), /--public-url/)
    assert.equal(f.router.getTicket(ticketId).feishuReport.topicTicketId, undefined, 'no link or topic binding was committed without a public root')
    f.router.feishuTopicRoot = () => 'https://test.example/dsh/'
    assert.deepEqual(await bind({ type: typeKey }), { ticketId, triggerRef, typeKey })
    assert.deepEqual(await bind({ type: typeKey }), { ticketId, triggerRef, typeKey })
    await assert.rejects(bind({ type: 'different' }), /原关联/)
    assert.equal(f.router.getTicket(ticketId).feishuReport.topicTicketId, topicA.id)

    f.restart()
    await f.deliver()
    const linkMessages = () => f.sent.filter(row => row.body?.type === 'a')
    assert.equal(linkMessages().length, 1)
    const [sent] = linkMessages()
    assert.equal(sent.chat, root.message.chat.key)
    assert.equal(sent.options.thread, root.message.thread.id)
    assert.deepEqual(sent.options.referrer, root.message.referrer)
    assert.equal(sent.body.children[0].attrs.content, '打开 DSH 专题')
    const link = new URL(sent.body.attrs.href)
    assert.equal(link.origin, 'https://test.example')
    assert.equal(link.pathname, '/dsh/')
    assert.deepEqual([...link.searchParams.keys()], ['hubBotTopic'])
    assert.doesNotMatch(link.href, /session-|Private parent title/)
    const linkId = link.searchParams.get('hubBotTopic')
    assert.deepEqual(await f.router.resolveFeishuTopicLink(linkId), { sessionId: topicA.topicSessionId })
    assert.equal(await f.router.resolveFeishuTopicLink(topicB.topicSessionId), null)
    const originalInspect = f.sessions.inspectCreated
    f.sessions.inspectCreated = async (...args) => ({ ...(await originalInspect(...args)), workspaceId: beta.workspaceId })
    assert.equal(await f.router.resolveFeishuTopicLink(linkId), null, 'the native workspace and topic binding must still agree')
    f.sessions.inspectCreated = originalInspect
    f.restart()
    await f.deliver()
    assert.equal(linkMessages().length, 1, 'restart and replay produce no duplicate reply')
    assert.deepEqual(await f.router.resolveFeishuTopicLink(linkId), { sessionId: topicA.topicSessionId })
    archived.add(topicA.topicSessionId)
    assert.equal(await f.router.resolveFeishuTopicLink(linkId), null, 'an archived link does not open the same-named topic in another workspace')
  } finally { f.cleanup() }
})

async function boundReportFixture(f, { bindReport = true } = {}) {
  const [owner] = f.owners
  const root = f.makeRoot('alpha', 'om_report', '/hub-report')
  await f.inbound(root)
  await f.deliver()
  const triggerRef = /feishu-[a-f0-9]{64}/.exec(f.sent[0].body)[0]
  const native = (text, id = 'report-fixture-native') => f.toolSession(owner, { text, requestId: id })
  const parent = await native().execute('start_cross_repo_task', {
    title: 'Two fixture repositories',
    divisions: owner.repositories.map(({ name }) => ({
      repository: 'fixture/' + name, assignment: 'Check ' + name, deliverable: 'Result', acceptance: 'Verify result',
    })),
  })
  const bind = () => native('回报飞书 ' + parent.ticketId + ' ' + triggerRef)
    .execute('bind_cross_repo_feishu_report', { ticketId: parent.ticketId, triggerRef })
  if (bindReport) await bind()
  const report = async (division, decision, round = 1) => {
    const work = f.prompts.find(row => row.sessionId === division.sessionId && row.text.includes('第 ' + round + ' 轮]'))
    await f.router.reportBackground({ ticketId: division.id, sessionId: division.sessionId, round, summary: 'fixture result',
      evidence: 'checked evidence', inputs: [{ seq: 1, source: { kind: 'user', rpcId: work.requestId } }] })
    return review(division, decision, round)
  }
  const review = async (division, decision, round = 1) => {
    await native(undefined, 'report-fixture-review-' + division.id + '-' + round + '-' + decision)
      .execute('review_cross_repo_division', { ticketId: division.id, round, decision, reason: 'Verified evidence',
        feishuSummary: 'Public finding' })
    await f.deliver()
    return f.router.listOutbox().find(row => row.kind === 'feishu-round-report' && row.divisionId === division.id
      && row.round === round && row.decision === decision)
  }
  const send = f.im.send
  f.im.send = async (chat, body, options) => {
    await send(chat, body, options)
    const messageId = 'om_fixture_sent_' + f.sent.length
    return { status: 'confirmed', message: { key: f.source.bot + '|' + messageId },
      handle: { bot: f.source.bot, parts: [{ id: messageId }] } }
  }
  const reply = ({ id = 'om_followup', text = 'Check the evidence from step 2.', platformQuote, topic = root, group = 'alpha',
    mentioned = true }) => {
    const event = f.makeRoot(group, id, text, mentioned)
    event.message.thread = { ...topic.message.thread }
    Object.assign(event.message.referrer, { rootId: topic.message.thread.root, threadId: topic.message.thread.id })
    if (platformQuote) {
      event.message.referrer.parentId = platformQuote
      event.message.quote = { key: f.source.bot + '|' + platformQuote, text: 'Quoted display body' }
    }
    return event
  }
  return { owner, root, parent, report, review, reply, native, bind }
}

test('after a late Feishu binding a needs-decision report waits for explicit public text from the native L2', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { parent, root, native, bind } = await boundReportFixture(f, { bindReport: false })
    const [division] = parent.divisions
    const work = f.prompts.find(row => row.sessionId === division.sessionId)
    await f.router.reportBackground({ ticketId: division.id, sessionId: division.sessionId, round: 1, summary: 'PRIVATE_RESULT',
      evidence: 'PRIVATE_EVIDENCE', inputs: [{ seq: 1, source: { kind: 'user', rpcId: work.requestId } }] })
    const original = { ticketId: division.id, round: 1, decision: 'needs-decision' }
    await native().execute('review_cross_repo_division', { ...original, reason: 'PRIVATE_REASON' })
    await bind()
    await f.deliver()
    assert.ok(!f.sent.some(row => row.body.includes('分工验收')), 'a historical empty report must not publish')
    const [blocked] = f.detail(parent.ticketId).feishuReport.deliveries
    assert.equal(blocked.awaitingSummary, true)
    const originalVerdict = f.router.getTicket(division.id).verdict
    f.restart()
    const fillSummary = { ...original, feishuSummary: '请决定是否扩大 A 仓验证范围。' }
    const command = '补充飞书摘要 ' + division.id + ' 1 needs-decision'
    await assert.rejects(native('引用：' + command).execute('review_cross_repo_division', fillSummary), /补充飞书摘要/u)
    await native(command).execute('review_cross_repo_division', fillSummary)
    await native(command).execute('review_cross_repo_division', fillSummary)
    await assert.rejects(native(command).execute('review_cross_repo_division', { ...fillSummary, feishuSummary: '替换已有摘要' }),
      { code: 'division-verdict-conflict' })
    await f.deliver()
    const [report] = f.sent.filter(row => row.body.includes('分工验收'))
    assert.equal(f.sent.filter(row => row.body.includes('分工验收')).length, 1)
    assert.equal(report.options.operationId, blocked.operationId)
    assert.equal(report.options.referrer.rootId, root.message.thread.root)
    assert.match(report.body, /待决定 · 请决定是否扩大 A 仓验证范围/u)
    assert.doesNotMatch(report.body, /PRIVATE_/u)
    assert.deepEqual(f.router.getTicket(division.id).verdict, originalVerdict)
  } finally { f.cleanup() }
})

test('late binding preserves a legacy confirmed receipt and sends a complete final summary only after all public findings', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { parent, root, native, bind, reply } = await boundReportFixture(f, { bindReport: false })
    const [a, b] = parent.divisions
    for (const division of [a, b]) {
      const work = f.prompts.find(row => row.sessionId === division.sessionId)
      await f.router.reportBackground({ ticketId: division.id, sessionId: division.sessionId, round: 1, summary: 'PRIVATE_RESULT',
        evidence: 'PRIVATE_EVIDENCE', inputs: [{ seq: 1, source: { kind: 'user', rpcId: work.requestId } }] })
      await native().execute('review_cross_repo_division', { ticketId: division.id, round: 1, decision: 'pass', reason: 'PRIVATE_REASON' })
    }
    assert.equal(f.router.getTicket(parent.ticketId).stage, 'done')
    await bind()
    const closed = f.router.getTicket(parent.ticketId)
    const [first, second, final] = f.detail(parent.ticketId).feishuReport.deliveries
    assert.ok([first, second, final].every(row => row.awaitingSummary === true))
    const legacy = "UPDATE outbox SET value=json_set(json_remove(value,'$.awaitingSummary'), '$.body', '父工单 · 分工验收\n通过', '$.state','sent', '$.deliveryStatus','sent', '$.receipt', json(?)) WHERE id=?";
    f.router.store.db.prepare(legacy).run(JSON.stringify({ status: 'confirmed', messageIds: ['om_legacy_verdict'] }), first.id)
    f.router.store.db.prepare("UPDATE outbox SET value=json_set(json_remove(value,'$.awaitingSummary'), '$.body','父工单 · 最终汇总\n通过') WHERE id=?")
      .run(final.id)
    f.restart()
    await f.deliver()
    assert.ok(!f.sent.some(row => row.body.includes('最终汇总')), 'an upgraded version must hold an incomplete pending summary')
    const supply = (division, feishuSummary) => native('补充飞书摘要 ' + division.id + ' 1 pass')
      .execute('review_cross_repo_division', { ticketId: division.id, round: 1, decision: 'pass', feishuSummary })
    await supply(a, 'A 的公开结果')
    await f.deliver()
    assert.ok(!f.sent.some(row => row.body.includes('最终汇总')))
    const supplemental = f.sent.find(row => row.body.includes('A 的公开结果'))
    assert.notEqual(supplemental.options.operationId, first.operationId)
    assert.equal(supplemental.options.referrer.rootId, root.message.thread.root)
    assert.equal(f.router.listOutbox().find(row => row.id === first.id).receipt.messageIds[0], 'om_legacy_verdict')
    await supply(b, 'B 的公开结果')
    await supply(b, 'B 的公开结果')
    await f.deliver()
    const summaries = f.sent.filter(row => row.body.includes('最终汇总'))
    assert.equal(summaries.length, 1)
    assert.match(summaries[0].body, /A 的公开结果[\s\S]+B 的公开结果/u)
    assert.doesNotMatch(summaries[0].body, /PRIVATE_/u)
    assert.equal(summaries[0].options.operationId, final.operationId)
    assert.deepEqual(f.router.getTicket(parent.ticketId), closed)
    const response = reply({ id: 'om_follow_supplied_summary', text: '补充分工 ' + a.id + ' 1 核对公开结论', mentioned: false })
    await f.inbound(response)
    await f.router.tick()
    assert.ok(f.prompts.some(row => row.text.includes('核对公开结论')), 'the corrected report is the unique explicit reply target')
  } finally { f.cleanup() }
})

test('an official L2 switch keeps the original cross-repo round, Feishu topic and current reviewer', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { owner, root, parent, report, reply } = await boundReportFixture(f)
    const [a, b] = parent.divisions
    await report(a, 'needs-decision')
    const oldNotice = () => f.router.listOutbox().find(row => row.kind === 'division-ready' && row.ticketId === b.id)
    const reportReady = async (division, round = 1) => {
      const work = f.prompts.find(row => row.sessionId === division.sessionId && row.text.includes('第 ' + round + ' 轮]'))
      return f.router.reportBackground({ ticketId: division.id, sessionId: division.sessionId, round,
        summary: 'Fixture result', evidence: 'Checked evidence', inputs: [{ seq: 1, source: { kind: 'user', rpcId: work.requestId } }] })
    }
    await reportReady(b)
    assert.equal(oldNotice().state, 'queued')
    const admittedA = f.router.listOutbox().find(row => row.kind === 'division-ready' && row.ticketId === a.id)
    f.router.store.db.prepare("UPDATE outbox SET value = json_set(value, '$.admissionState', 'unconfirmed') WHERE id = ?")
      .run(admittedA.id)
    f.sessions.hasPromptReceipt = async ({ sessionId, requestId }) =>
      sessionId === owner.sessionId && requestId === admittedA.requestId
    const pendingReply = reply({ id: 'om_before_l2_switch', text: '补充分工 ' + a.id + ' 1 Check before switch', mentioned: false })
    assert.equal((await f.inbound(pendingReply)).kind, 'handled')
    const archived = new Set()
    const existing = new Set([owner.sessionId])
    f.sessions.isArchived = sessionId => archived.has(sessionId)
    const router = f.router
    const switcher = new OwnerSwitch({ store: router.store, registry: router.registry, now: router.now,
      buildFacts: async () => 'Existing ' + parent.ticketId,
      recordChange: operation => router.publishOwnerSwitchProgress(operation),
      sessions: {
        status: async ({ sessionId }) => existing.has(sessionId) ? 'idle' : 'missing',
        create: async ({ sessionId }) => { existing.add(sessionId); return { sessionId, agentPreset: 'hub-bot-owner' } },
        prompt: async () => ({ accepted: true }),
        archive: async ({ sessionId }) => archived.add(sessionId),
        isArchived: f.sessions.isArchived,
      },
    })
    router.ownerSwitch = switcher
    assert.equal((await f.inbound(reply({ id: 'om_l2_switch_cross_repo', text: '/hub-switch wait ' + owner.id }))).kind, 'handled')
    await switcher.tick()
    await switcher.tick()
    assert.equal(switcher.list({ ownerId: owner.id })[0].status, 'completed')
    assert.deepEqual([...archived], [owner.sessionId])
    f.restart()
    const current = f.router.registry.get(owner.id)
    assert.notEqual(current.sessionId, owner.sessionId)
    assert.equal(f.router.getTrigger(f.router.getTicket(parent.ticketId).triggerId).source.sessionId, owner.sessionId)
    assert.equal(f.router.getTicket(a.id).workerSession.sessionId, a.sessionId)
    assert.equal(f.router.getTicket(b.id).workerSession.sessionId, b.sessionId)

    const after = reply({ id: 'om_after_l2_switch', text: '补充分工 ' + a.id + ' 1 Check after switch', mentioned: false })
    assert.equal((await f.inbound(after)).kind, 'handled')
    await f.router.tick()
    assert.equal(oldNotice().sessionId, current.sessionId)
    const settledA = f.router.listOutbox().find(row => row.id === admittedA.id)
    assert.equal(settledA.state, 'sent')
    assert.equal(settledA.sessionId, owner.sessionId)
    assert.ok(!f.prompts.some(row => row.requestId === admittedA.requestId))
    const intakes = f.prompts.filter(row => row.text.includes('[hub-bot 飞书分工补充]'))
    assert.deepEqual(intakes.map(row => row.sessionId), [current.sessionId, current.sessionId])
    for (const intake of intakes) {
      const triggerRef = /feishu-[a-f0-9]{64}/.exec(intake.text)[0]
      await f.toolSession(current, intake).execute('submit_feishu_followup', { triggerRef, summary: 'Verified supplementary evidence' })
    }
    await f.router.tick()
    assert.deepEqual(f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分工补充]')).map(row => row.sessionId),
      [a.sessionId, a.sessionId])

    const controls = []
    f.sessions.captureActiveTurn = ({ sessionId }) => sessionId === a.sessionId
      ? { turn: 3, startSeq: 23, startedAt: root.message.time, step: 4 } : undefined
    f.sessions.steerActiveTurn = task => {
      assert.equal(task.isCurrent(), true)
      controls.push(['steer', task.sessionId, task.turn])
      task.recordConsumption({ status: 'consumed', step: 4 })
      return { accepted: true }
    }
    f.sessions.cancelActiveTurn = task => {
      assert.equal(task.isCurrent(), true)
      controls.push(['stop', task.sessionId, task.turn])
      return { accepted: true }
    }
    f.sessions.readActiveTurnEnd = ({ sessionId }) => sessionId === a.sessionId ? { seq: 31, reason: 'aborted', cause: 'user' } : undefined
    const wrong = reply({ id: 'om_switched_wrong_group', group: 'beta', text: '/hub-stop ' + a.id + ' 1' })
    await f.inbound(wrong)
    await f.inbound(reply({ id: 'om_switched_steer', text: '/hub-steer ' + a.id + ' 1 Check the original evidence' }))
    await f.inbound(reply({ id: 'om_switched_stop', text: '/hub-stop ' + a.id + ' 1' }))
    await f.router.tick()
    assert.deepEqual(controls, [['steer', a.sessionId, 3], ['stop', a.sessionId, 3]])
    const review = (division, reviewer, round = 1, decision = 'pass') => f.router.reviewCrossRepoDivision({
      ticketId: division.id, round, decision, ownerId: reviewer.id, sessionId: reviewer.sessionId,
      reason: 'Verified the original division', feishuSummary: 'Original evidence confirmed',
    })
    await assert.rejects(review(b, owner), { code: 'native-owner-mismatch' })
    await assert.rejects(review(b, f.owners[1]), { code: 'division-review-scope' })
    await review(b, current)
    await review(a, current, 1, 'return')
    assert.equal(f.router.getTicket(a.id).workerSession.sessionId, a.sessionId)
    assert.equal((await reportReady(a, 2)).stage, 'person/review')
    await review(a, current, 2)
    await f.router.tick()
    await f.deliver()
    assert.equal(f.router.getTicket(parent.ticketId).stage, 'done')
    const summaries = f.prompts.filter(row => row.text.includes('[hub-bot 跨仓工单汇总 '))
    assert.deepEqual(summaries.map(row => row.sessionId), [current.sessionId])
    const reports = f.sent.filter(row => /分工验收|最终汇总|已排入原 DSH 分工|已核对结束|下一模型步已消费/u.test(row.body))
    assert.ok(reports.some(row => row.body.includes('下一模型步已消费')))
    assert.ok(reports.some(row => row.body.includes('已核对结束')))
    assert.equal(reports.filter(row => row.body.includes('最终汇总')).length, 1)
    assert.ok(reports.every(row => row.options.referrer.rootId === root.message.thread.root))
  } finally { f.cleanup() }
})

test('unmentioned explicit controls affect only the authorized division in the bound original topic', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a, b] = parent.divisions
    const calls = []
    f.sessions.captureActiveTurn = ({ sessionId, steer }) => ({
      turn: 3, startSeq: 23, startedAt: root.message.time, ...(steer && { step: 4 }),
    })
    f.sessions.steerActiveTurn = request => {
      calls.push(['steer', request.sessionId, request.text])
      request.recordConsumption({ status: 'consumed', step: 4 })
      return { accepted: true }
    }
    f.sessions.cancelActiveTurn = request => { calls.push(['stop', request.sessionId]); return { accepted: true } }
    f.sessions.readActiveTurnEnd = () => ({ seq: 31, reason: 'aborted', cause: 'user' })
    const text = '/hub-steer ' + a.id + ' 1 检查原会话'
    const stranger = reply({ id: 'om_noat_foreign', text, mentioned: false })
    stranger.message.sender.id = 'ou-stranger'
    const wrongGroup = reply({ id: 'om_noat_wrong_group', text, mentioned: false, group: 'beta' })
    const wrongTopic = reply({ id: 'om_noat_wrong_topic', text, mentioned: false })
    wrongTopic.message.thread = { id: 'omt_other', root: 'om_other' }
    Object.assign(wrongTopic.message.referrer, { threadId: 'omt_other', rootId: 'om_other' })
    const card = reply({ id: 'om_noat_card', text, mentioned: false })
    card.message.content.children = [{ type: 'raw', attrs: { type: 'interactive' }, children: [] }]
    const otherMention = reply({ id: 'om_noat_other_mention', text, mentioned: false })
    otherMention.message.mentions.users.push({ id: 'ou-other' })
    const bareStop = reply({ id: 'om_noat_bare_stop', text: '/stop', mentioned: false })
    for (const event of [stranger, wrongGroup, wrongTopic, card, otherMention, bareStop]) {
      assert.equal((await f.inbound(event)).kind, 'ignored')
    }
    assert.deepEqual(calls, [])
    const steer = reply({ id: 'om_noat_steer', text, mentioned: false })
    assert.equal((await f.inbound(steer)).kind, 'handled')
    assert.equal((await f.inbound(steer)).kind, 'handled')
    const stop = reply({ id: 'om_noat_stop', text: '/hub-stop ' + a.id + ' 1', mentioned: false })
    assert.equal((await f.inbound(stop)).kind, 'handled')
    assert.deepEqual(calls, [['steer', a.sessionId, '检查原会话'], ['stop', a.sessionId]])
    assert.ok(!calls.some(([, sessionId]) => sessionId === b.sessionId))
    await f.router.tick()
    await f.deliver()
    assert.ok(f.sent.some(item => item.body.startsWith('原回合下一模型步已消费 Steer')
      && item.options.referrer.rootId === root.message.thread.root))
    assert.ok(f.sent.some(item => item.body.startsWith('原回合已核对结束')
      && item.options.referrer.rootId === root.message.thread.root))
  } finally { f.cleanup() }
})

test('official workspace Stop addresses exactly one live division, then confirms its own ending in the original topic', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a, b] = parent.divisions
    const live = new Map([[a.sessionId, { turn: 3, startSeq: 23, startedAt: root.message.time }],
      [b.sessionId, { turn: 8, startSeq: 44, startedAt: root.message.time }]])
    const calls = [], ends = new Map()
    f.sessions.captureActiveTurn = ({ sessionId }) => live.get(sessionId)
    f.sessions.cancelActiveTurn = ({ sessionId, turn, startSeq, isCurrent }) => {
      assert.equal(isCurrent(), true)
      assert.deepEqual({ turn, startSeq }, { turn: live.get(sessionId).turn, startSeq: live.get(sessionId).startSeq })
      calls.push(sessionId)
      return { accepted: true }
    }
    f.sessions.readActiveTurnEnd = ({ sessionId, startSeq }) => ends.get(sessionId + ':' + startSeq)
    for (const text of ['/stop', '/hub-unknown ignored']) {
      const unmentioned = reply({ id: 'om_unmentioned_control_' + text.split(' ')[0].slice(1), text, mentioned: false })
      assert.equal((await f.inbound(unmentioned)).kind, 'ignored')
    }
    assert.deepEqual(calls, [])
    assert.ok(f.router.listOutbox().every(row => !['workspace-feishu-stop', 'workspace-feishu-steer'].includes(row.kind)))
    const stop = reply({ id: 'om_stop_a', text: '/hub-stop ' + a.id + ' 1' })
    assert.equal((await f.inbound(stop)).kind, 'handled')
    assert.deepEqual(calls, [a.sessionId])
    await f.deliver()
    assert.ok(f.sent.some(item => item.body.startsWith('已请求停止原回合') && item.options.referrer.rootId === root.message.thread.root))
    assert.ok(!f.sent.some(item => item.body.startsWith('原回合已核对结束')))
    await f.router.tick()
    const attempt = () => f.router.listOutbox().find(row => row.kind === 'workspace-feishu-stop')
    assert.equal(attempt().admission, 'accepted')
    assert.equal(attempt().end, undefined)
    live.set(a.sessionId, { turn: 4, startSeq: 102, startedAt: stop.message.time + 1 })
    ends.set(a.sessionId + ':23', { seq: 91, reason: 'aborted', cause: 'user' })
    f.restart()
    f.advance(5001)
    assert.equal((await f.inbound(stop)).kind, 'handled')
    await f.router.tick()
    await f.deliver()
    assert.deepEqual(calls, [a.sessionId])
    assert.equal(live.get(b.sessionId).turn, 8)
    assert.deepEqual(attempt().end, { seq: 91, reason: 'aborted', cause: 'user' })
    const finished = f.sent.filter(item => item.body.startsWith('原回合已核对结束'))
    assert.equal(finished.length, 1)
    assert.match(finished[0].body, /用户取消.*91/u)
    assert.equal(finished[0].options.referrer.rootId, root.message.thread.root)
  } finally { f.cleanup() }
})

test('official workspace Stop rejects stale, foreign, unverified and non-command inputs before touching the native session', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const called = []
    f.sessions.captureActiveTurn = target => { called.push(target); return undefined }
    f.sessions.cancelActiveTurn = () => assert.fail('unverified turn cancelled')
    const unauthorized = reply({ id: 'om_stop_foreign', text: '/hub-stop ' + a.id + ' 1' })
    unauthorized.message.sender.id = 'ou-stranger'
    const wrong = f.makeRoot('alpha', 'om_other_stop_root', '/hub-report')
    await f.inbound(wrong)
    const otherTopic = reply({ id: 'om_stop_wrong_topic', text: '/hub-stop ' + a.id + ' 1', topic: wrong })
    const insideCard = reply({ id: 'om_stop_card', text: '/hub-stop ' + a.id + ' 1' })
    insideCard.message.content = { type: 'message', children: [{ type: 'card', attrs: {}, children: [] }] }
    assert.equal((await f.inbound(unauthorized)).kind, 'ignored')
    await f.inbound(otherTopic)
    await f.inbound(insideCard)
    await f.inbound(reply({ id: 'om_stop_stale', text: '/hub-stop ' + a.id + ' 2' }))
    await f.inbound(reply({ id: 'om_stop_help', text: '/stop' }))
    const expired = reply({ id: 'om_stop_expired', text: '/hub-stop ' + a.id + ' 1' })
    expired.message.time -= 120001
    await f.inbound(expired)
    await f.inbound(reply({ id: 'om_stop_unverified', text: '/hub-stop ' + a.id + ' 1' }))
    assert.deepEqual(called.map(target => target.sessionId), [a.sessionId])
    const rows = f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-stop')
    assert.deepEqual(rows.map(row => row.reason).sort(), ['active-turn-unverified', 'division-mismatch', 'expired',
      'explicit-division-round-required', 'stale-round'])
    assert.ok(rows.every(row => row.admission === 'skipped' && row.state === 'recorded'))
  } finally { f.cleanup() }
})

test('official workspace Stop reconciles a lost acknowledgement against the frozen turn without another cancel', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    let cancels = 0
    f.sessions.captureActiveTurn = () => ({ startSeq: 31, turn: 5, startedAt: root.message.time })
    f.sessions.cancelActiveTurn = () => { cancels++; throw new Error('fixture lost the cancellation response') }
    f.sessions.readActiveTurnEnd = target => {
      assert.equal(target.startSeq, 31)
      assert.equal(target.turn, 5)
      return { seq: 40, reason: 'aborted', cause: 'user' }
    }
    const stop = reply({ id: 'om_stop_lost_ack', text: '/hub-stop ' + a.id + ' 1' })
    await f.inbound(stop)
    f.restart()
    assert.equal((await f.inbound(stop)).kind, 'handled')
    await f.router.tick()
    await f.deliver()
    assert.equal(cancels, 1)
    const action = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-stop')
    assert.equal(action.admission, 'unknown')
    assert.deepEqual(action.end, { seq: 40, reason: 'aborted', cause: 'user' })
    assert.ok(f.sent.some(item => item.body.startsWith('停止请求受理状态待核实')))
    assert.ok(f.sent.some(item => item.body.startsWith('原回合已核对结束') && /原飞书请求的受理状态仍待核实/u.test(item.body)))
  } finally { f.cleanup() }
})

for (const kind of ['stop', 'steer']) {
  test('official workspace ' + kind + ' resumes a prepared control only for its original live turn', async () => {
    const f = workspaceImFixture({ withRepositories: true })
    try {
      const { root, parent, reply } = await boundReportFixture(f)
      const [a, b] = parent.divisions
      const original = { startSeq: 31, turn: 5, startedAt: root.message.time, ...(kind === 'steer' && { step: 3 }) }
      f.sessions.captureActiveTurn = () => original
      f.sessions.cancelActiveTurn = () => ({ accepted: true })
      f.sessions.steerActiveTurn = () => ({ accepted: true })
      const text = '/hub-' + kind + ' ' + a.id + ' 1' + (kind === 'steer' ? ' 精确保留补充' : '')
      const event = reply({ id: 'om_prepared_' + kind, text })
      await f.inbound(event)
      const initial = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-' + kind)
      const prepared = { ...initial, admission: 'prepared', state: 'queued' }
      delete prepared.attemptedAt
      delete prepared.consumption
      f.router.store.db.prepare('UPDATE outbox SET value = ? WHERE id = ?').run(JSON.stringify(prepared), prepared.id)
      const calls = []
      const effect = request => {
        assert.equal(request.isCurrent(), true)
        assert.equal(request.sessionId, a.sessionId)
        assert.notEqual(request.sessionId, b.sessionId)
        for (const [key, value] of Object.entries(original)) assert.equal(request[key], value)
        if (kind === 'steer') assert.equal(request.text, '精确保留补充')
        calls.push(request)
        return { accepted: true }
      }
      if (kind === 'steer') f.sessions.steerActiveTurn = effect
      else f.sessions.cancelActiveTurn = effect
      f.restart()
      await f.inbound(event)
      const getSource = f.im.sources.get
      f.im.sources.get = () => undefined
      await f.router.tick()
      assert.equal(calls.length, 0)
      assert.equal(f.router.listOutbox().find(row => row.id === initial.id).admission, 'prepared')
      f.im.sources.get = getSource
      f.advance(1001)
      await f.router.tick()
      await f.router.tick()
      assert.equal(calls.length, 1)
      const resumed = f.router.listOutbox().find(row => row.id === initial.id)
      assert.equal(resumed.admission, 'accepted')
      assert.equal(resumed.requestId, initial.requestId)
      assert.equal(resumed.target.sessionId, initial.target.sessionId)
    } finally { f.cleanup() }
  })

  test('official workspace ' + kind + ' never resumes a prepared control after it expires', async () => {
    const f = workspaceImFixture({ withRepositories: true })
    try {
      const { root, parent, reply } = await boundReportFixture(f)
      const [a] = parent.divisions
      f.sessions.captureActiveTurn = () => ({ startSeq: 31, turn: 5, startedAt: root.message.time, ...(kind === 'steer' && { step: 3 }) })
      f.sessions.cancelActiveTurn = () => ({ accepted: true })
      f.sessions.steerActiveTurn = () => ({ accepted: true })
      const event = reply({ id: 'om_expired_prepared_' + kind,
        text: '/hub-' + kind + ' ' + a.id + ' 1' + (kind === 'steer' ? ' 补充' : '') })
      await f.inbound(event)
      const initial = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-' + kind)
      const prepared = { ...initial, admission: 'prepared', state: 'queued' }
      delete prepared.attemptedAt
      f.router.store.db.prepare('UPDATE outbox SET value = ? WHERE id = ?').run(JSON.stringify(prepared), prepared.id)
      f.sessions.cancelActiveTurn = f.sessions.steerActiveTurn = () => assert.fail('expired control reached the host')
      f.restart()
      f.advance(120001)
      await f.router.tick()
      const expired = f.router.listOutbox().find(row => row.id === initial.id)
      assert.equal(expired.admission, 'skipped')
      assert.equal(expired.reason, 'expired')
    } finally { f.cleanup() }
  })
}

test('an in-flight native control is not prematurely reported as unknown by a concurrent outbox pass', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    let accept
    f.sessions.captureActiveTurn = () => ({ startSeq: 31, turn: 5, startedAt: root.message.time })
    f.sessions.cancelActiveTurn = () => new Promise(resolve => { accept = resolve })
    const inbound = f.inbound(reply({ id: 'om_inflight_stop', text: '/hub-stop ' + a.id + ' 1' }))
    for (let i = 0; i < 20 && !accept; i++) await new Promise(resolve => setImmediate(resolve))
    assert.ok(accept)
    await f.router.tick()
    await f.deliver()
    assert.ok(!f.sent.some(item => item.body.startsWith('停止请求受理状态待核实')))
    accept({ accepted: true })
    await inbound
    await f.deliver()
    assert.ok(f.sent.some(item => item.body.startsWith('已请求停止原回合')))
    assert.ok(!f.sent.some(item => item.body.startsWith('停止请求受理状态待核实')))
  } finally { f.cleanup() }
})

test('official stored controls use only live admitted messages and share their result with the normal dispatch', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const calls = []
    f.sessions.captureActiveTurn = () => ({ startSeq: 31, turn: 5, startedAt: root.message.time, step: 6 })
    f.sessions.steerActiveTurn = task => { calls.push(task); return { accepted: true } }
    const handlers = new Map()
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    const event = reply({ id: 'om_priority_live', text: '/hub-steer ' + a.id + ' 1 Keep the original native session' })
    f.im.bot = () => event.bot
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    const stored = candidate => handlers.get('im/stored')(candidate.message)
    assert.equal(typeof handlers.get('im/recovered'), 'function', 'a durable control must be reconsidered after IM restart')
    const recovered = candidate => handlers.get('im/recovered')(candidate.message)
    const normal = candidate => handlers.get('im/message')(candidate, async () => ({ kind: 'ignored' }))
    const history = reply({ id: 'om_priority_history', text: '/hub-steer ' + a.id + ' 1 old quoted text' })
    stored(history)
    const stranger = reply({ id: 'om_priority_stranger', text: '/hub-steer ' + a.id + ' 1 no access' })
    stranger.message.sender.id = 'ou-stranger'
    stranger.message.referrer.event_id = 'evt-stranger'
    stored(stranger)
    recovered(stranger)
    const unbound = reply({ id: 'om_priority_unbound', text: '/hub-steer ' + a.id + ' 1 no mention', mentioned: false })
    unbound.message.thread = { id: 'omt_unbound', root: 'om_unbound' }
    unbound.message.referrer.event_id = 'evt-unbound'
    stored(unbound)
    const forwarded = reply({ id: 'om_priority_forwarded', text: '/hub-stop ' + a.id + ' 1' })
    forwarded.message.referrer.event_id = 'evt-forwarded'
    forwarded.message.content.children = [{ type: 'forward', attrs: { id: 'om_priority_forwarded' }, children: [] }]
    stored(forwarded)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [], 'history reads, strangers and unbound topics cannot control a native session')
    event.message.referrer.event_id = 'evt-priority-live'
    recovered(event)
    stored(event)
    assert.equal((await normal(event)).kind, 'handled')
    assert.equal((await normal(event)).kind, 'handled')
    assert.equal(calls.length, 1, 'normal dispatch and replay share the same durable action')
    assert.equal(calls[0].sessionId, a.sessionId)
  } finally { f.cleanup() }
})

test('an unmentioned live stored control shares one admission with ordinary dispatch', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const calls = [], handlers = new Map()
    f.sessions.captureActiveTurn = () => ({ startSeq: 31, turn: 5, startedAt: root.message.time, step: 6 })
    f.sessions.steerActiveTurn = request => { calls.push(request.sessionId); return { accepted: true } }
    const event = reply({ id: 'om_priority_noat_live', text: '/hub-steer ' + a.id + ' 1 原始补充', mentioned: false })
    event.message.referrer.event_id = 'evt-noat-live'
    f.im.bot = () => event.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(event.message)
    const normal = () => handlers.get('im/message')(event, async () => ({ kind: 'ignored' }))
    assert.equal((await normal()).kind, 'handled')
    assert.equal((await normal()).kind, 'handled')
    assert.deepEqual(calls, [a.sessionId])
  } finally { f.cleanup() }
})

test('official stored controls preserve same-chat order and stop if the IM scope is disposed', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const calls = [], handlers = new Map()
    let release, dispose
    const waiting = new Promise(resolve => { release = resolve })
    f.sessions.captureActiveTurn = async ({ steer }) => {
      if (steer) await waiting
      return { startSeq: 31, turn: 5, startedAt: root.message.time, ...(steer && { step: 6 }) }
    }
    f.sessions.steerActiveTurn = () => { calls.push('steer'); return { accepted: true } }
    f.sessions.cancelActiveTurn = () => { calls.push('stop'); return { accepted: true } }
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => { dispose = callback() } }
    const steer = reply({ id: 'om_priority_first', text: '/hub-steer ' + a.id + ' 1 first' })
    const stop = reply({ id: 'om_priority_second', text: '/hub-stop ' + a.id + ' 1' })
    steer.message.referrer.event_id = 'evt-first'
    stop.message.referrer.event_id = 'evt-second'
    f.im.bot = () => steer.bot
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(steer.message)
    handlers.get('im/stored')(stop.message)
    const ordinary = handlers.get('im/message')(stop, async () => ({ kind: 'ignored' }))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [], 'a later Stop must wait for the earlier in-flight Steer')
    release()
    assert.equal((await ordinary).kind, 'handled')
    assert.deepEqual(calls, ['steer', 'stop'])

    let allowChat
    const pendingChat = new Promise(resolve => { allowChat = resolve })
    const afterDispose = reply({ id: 'om_priority_disposed', text: '/hub-stop ' + a.id + ' 1' })
    afterDispose.message.referrer.event_id = 'evt-disposed'
    afterDispose.bot.api.getChat = async () => pendingChat
    f.im.bot = () => afterDispose.bot
    handlers.get('im/stored')(afterDispose.message)
    await new Promise(resolve => setImmediate(resolve))
    dispose()
    allowChat({ tenant_key: 'fixture-tenant' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, ['steer', 'stop'], 'a disposed IM scope cannot perform a late control')
  } finally { f.cleanup() }
})

test('an IM scope disposed while checking the native turn does not admit a stored control', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const handlers = new Map(), calls = []
    let release, started, dispose
    const waiting = new Promise(resolve => { release = resolve })
    const entered = new Promise(resolve => { started = resolve })
    f.sessions.captureActiveTurn = async () => {
      started()
      await waiting
      return { startSeq: 31, turn: 5, startedAt: root.message.time, step: 6 }
    }
    f.sessions.steerActiveTurn = () => { calls.push('steer'); return { accepted: true } }
    const event = reply({ id: 'om_priority_turn_disposed', text: '/hub-steer ' + a.id + ' 1 original' })
    event.message.referrer.event_id = 'evt-turn-disposed'
    f.im.bot = () => event.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => { dispose = callback() } }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(event.message)
    const ordinary = handlers.get('im/message')(event, async () => ({ kind: 'ignored' }))
    await entered
    dispose()
    release()
    await assert.rejects(ordinary, /IM scope was disposed/)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [])
    assert.ok(!f.router.listOutbox().some(row => row.kind === 'workspace-feishu-steer'))
    const replacement = new Map()
    const fresh = { logger: { warn() {} }, on: (name, callback) => replacement.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(fresh, { config: f.config, router: f.router, im: f.im })
    assert.equal((await replacement.get('im/message')(event, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, ['steer'], 'the official pending event can be retried by the replacement scope')
  } finally { f.cleanup() }
})

test('an ignored early control is rechecked when the ordinary official dispatch reaches it', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const handlers = new Map(), calls = []
    let release, entered
    const waiting = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { entered = resolve })
    f.sessions.captureActiveTurn = () => ({ startSeq: 31, turn: 5, startedAt: root.message.time, step: 6 })
    f.sessions.steerActiveTurn = () => { calls.push('steer'); return { accepted: true } }
    const event = reply({ id: 'om_priority_recheck', text: '/hub-steer ' + a.id + ' 1 original' })
    event.message.referrer.event_id = 'evt-recheck'
    let reads = 0
    event.bot.api.getChat = async () => {
      if (++reads === 1) { entered(); await waiting; return { tenant_key: 'not-the-binding' } }
      return { tenant_key: 'fixture-tenant' }
    }
    f.im.bot = () => event.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(event.message)
    const ordinary = handlers.get('im/message')(event, async () => ({ kind: 'ignored' }))
    await started
    release()
    assert.equal((await ordinary).kind, 'handled')
    assert.equal(reads, 2)
    assert.deepEqual(calls, ['steer'])
  } finally { f.cleanup() }
})

test('a later stored Steer is rejected while an earlier same-topic Stop has not reached Hub', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const calls = [], handlers = new Map()
    f.sessions.captureActiveTurn = ({ steer }) => ({ startSeq: 31, turn: 5, startedAt: root.message.time, ...(steer && { step: 6 }) })
    f.sessions.steerActiveTurn = () => { calls.push('steer'); return { accepted: true } }
    f.sessions.cancelActiveTurn = () => { calls.push('stop'); return { accepted: true } }
    const old = reply({ id: 'om_priority_old_stop', text: '/hub-stop ' + a.id + ' 1' })
    const newer = reply({ id: 'om_priority_new_steer', text: '/hub-steer ' + a.id + ' 1 later' })
    old.message.referrer.event_id = 'evt-old-stop'
    newer.message.referrer.event_id = 'evt-new-steer'
    f.im.history.before = (_chat, seq, limit, keep) => [old.message].filter(message => message.seq < seq && keep(message)).slice(-limit)
    f.im.bot = () => newer.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(newer.message)
    assert.equal((await handlers.get('im/message')(newer, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, [])
    const rejected = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-steer')
    assert.equal(rejected.admission, 'skipped')
    assert.equal(rejected.reason, 'prior-control-unresolved')
    await f.deliver()
    assert.ok(f.sent.some(item => item.body.includes('之前的控制状态尚未确认')))

    assert.equal((await f.inbound(old)).kind, 'handled')
    assert.deepEqual(calls, ['stop'])
    const after = reply({ id: 'om_priority_after_stop', text: '/hub-steer ' + a.id + ' 1 after' })
    after.message.referrer.event_id = 'evt-after-stop'
    handlers.get('im/stored')(after.message)
    assert.equal((await handlers.get('im/message')(after, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, ['stop', 'steer'], 'a definitively attempted earlier control no longer blocks the next one')
  } finally { f.cleanup() }
})

test('an earlier unmentioned Stop blocks a later Steer on the same division', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const calls = [], handlers = new Map()
    f.sessions.captureActiveTurn = () => ({ startSeq: 31, turn: 5, startedAt: root.message.time, step: 6 })
    f.sessions.steerActiveTurn = () => { calls.push('steer'); return { accepted: true } }
    const old = reply({ id: 'om_noat_previous_stop', text: '/hub-stop ' + a.id + ' 1', mentioned: false })
    const newer = reply({ id: 'om_noat_later_steer', text: '/hub-steer ' + a.id + ' 1 later', mentioned: false })
    newer.message.referrer.event_id = 'evt-noat-later'
    f.im.history.before = (_chat, seq, limit, keep) => [old.message].filter(message => message.seq < seq && keep(message)).slice(-limit)
    f.im.bot = () => newer.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(newer.message)
    assert.equal((await handlers.get('im/message')(newer, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, [])
    assert.equal(f.router.listOutbox().find(item => item.kind === 'workspace-feishu-steer').reason, 'prior-control-unresolved')
  } finally { f.cleanup() }
})

test('a later stored control is rejected while an earlier control was saved but not attempted', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const calls = [], handlers = new Map()
    f.sessions.captureActiveTurn = ({ steer }) => ({ startSeq: 31, turn: 5, startedAt: root.message.time, ...(steer && { step: 6 }) })
    f.sessions.steerActiveTurn = () => { calls.push('steer'); return { accepted: true } }
    f.sessions.cancelActiveTurn = () => ({ accepted: true })
    const old = reply({ id: 'om_priority_prepared_stop', text: '/hub-stop ' + a.id + ' 1' })
    old.message.referrer.event_id = 'evt-prepared-stop'
    assert.equal((await f.inbound(old)).kind, 'handled')
    const row = f.router.listOutbox().find(item => item.kind === 'workspace-feishu-stop')
    f.router.store.db.prepare('UPDATE outbox SET value = ? WHERE id = ?')
      .run(JSON.stringify({ ...row, admission: 'prepared', state: 'queued', attemptedAt: undefined }), row.id)
    const newer = reply({ id: 'om_priority_after_prepared', text: '/hub-steer ' + a.id + ' 1 later' })
    newer.message.referrer.event_id = 'evt-after-prepared'
    f.im.history.before = (_chat, seq, limit, keep) => [old.message].filter(message => message.seq < seq && keep(message)).slice(-limit)
    f.im.bot = () => newer.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(newer.message)
    assert.equal((await handlers.get('im/message')(newer, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, [])
    assert.equal(f.router.listOutbox().find(item => item.kind === 'workspace-feishu-steer').reason, 'prior-control-unresolved')
  } finally { f.cleanup() }
})

test('an unknown earlier Stop cannot be overtaken by Steer, while a new explicit Stop remains available', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const calls = [], handlers = new Map()
    f.sessions.captureActiveTurn = ({ steer }) => ({ startSeq: 31, turn: 5, startedAt: root.message.time, ...(steer && { step: 6 }) })
    f.sessions.steerActiveTurn = () => { calls.push('steer'); return { accepted: true } }
    f.sessions.cancelActiveTurn = () => {
      calls.push('stop')
      if (calls.length === 1) throw new Error('fixture lost the result before the host cancellation')
      return { accepted: true }
    }
    const old = reply({ id: 'om_priority_unknown_stop', text: '/hub-stop ' + a.id + ' 1' })
    old.message.referrer.event_id = 'evt-unknown-stop'
    assert.equal((await f.inbound(old)).kind, 'handled')
    const first = f.router.listOutbox().find(item => item.kind === 'workspace-feishu-stop')
    assert.equal(first.admission, 'unknown')
    assert.ok(first.attemptedAt)
    const steer = reply({ id: 'om_priority_after_unknown', text: '/hub-steer ' + a.id + ' 1 later' })
    steer.message.referrer.event_id = 'evt-after-unknown'
    const history = [old.message, steer.message]
    f.im.history.before = (_chat, seq, limit, keep) => history.filter(message => message.seq < seq && keep(message)).slice(-limit)
    f.im.bot = () => steer.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(steer.message)
    assert.equal((await handlers.get('im/message')(steer, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, ['stop'], 'Steer must not assume an unknown earlier Stop ran')
    assert.equal(f.router.listOutbox().find(item => item.kind === 'workspace-feishu-steer').reason, 'prior-control-unresolved')

    f.advance(121_000)
    const aged = reply({ id: 'om_priority_after_aged_unknown', text: '/hub-steer ' + a.id + ' 1 still waiting' })
    aged.message.referrer.event_id = 'evt-after-aged-unknown'
    handlers.get('im/stored')(aged.message)
    assert.equal((await handlers.get('im/message')(aged, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, ['stop'], 'an attempted Stop stays unresolved even after its original command window')
    history.push(aged.message)

    const stop = reply({ id: 'om_priority_explicit_new_stop', text: '/hub-stop ' + a.id + ' 1' })
    stop.message.referrer.event_id = 'evt-explicit-new-stop'
    handlers.get('im/stored')(stop.message)
    assert.equal((await handlers.get('im/message')(stop, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, ['stop', 'stop'], 'a new explicit Stop still targets the verified native turn')
    history.push(stop.message)
    f.sessions.readActiveTurnEnd = () => ({ seq: 48, reason: 'aborted', cause: 'user' })
    await f.router.tick()
    assert.deepEqual(f.router.listOutbox().find(item => item.id === first.id).end,
      { seq: 48, reason: 'aborted', cause: 'user' })
    f.sessions.captureActiveTurn = () => undefined
    const after = reply({ id: 'om_priority_after_stop_evidence', text: '/hub-steer ' + a.id + ' 1 after confirmation' })
    after.message.referrer.event_id = 'evt-after-stop-evidence'
    handlers.get('im/stored')(after.message)
    assert.equal((await handlers.get('im/message')(after, async () => ({ kind: 'ignored' }))).kind, 'handled')
    const last = f.router.listOutbox().filter(item => item.kind === 'workspace-feishu-steer').at(-1)
    assert.equal(last.reason, 'active-turn-unverified', 'ending evidence clears the order barrier but not the native turn fence')
    assert.deepEqual(calls, ['stop', 'stop'])
  } finally { f.cleanup() }
})

test('an unknown Stop on one native division does not block Steer on another division after restart', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a, b] = parent.divisions
    assert.notEqual(a.sessionId, b.sessionId)
    const calls = [], handlers = new Map()
    f.sessions.captureActiveTurn = ({ steer }) => ({ startSeq: 31, turn: 5, startedAt: root.message.time,
      ...(steer && { step: 6 }) })
    f.sessions.cancelActiveTurn = ({ sessionId }) => { calls.push(['stop', sessionId]); throw new Error('lost Stop result') }
    f.sessions.steerActiveTurn = ({ sessionId }) => { calls.push(['steer', sessionId]); return { accepted: true } }
    const old = reply({ id: 'om_priority_unknown_stop_a', text: '/hub-stop ' + a.id + ' 1' })
    old.message.referrer.event_id = 'evt-unknown-stop-a'
    assert.equal((await f.inbound(old)).kind, 'handled')
    const stop = f.router.listOutbox().find(item => item.kind === 'workspace-feishu-stop')
    assert.equal(stop.admission, 'unknown')
    assert.equal(stop.target.sessionId, a.sessionId)
    f.restart()
    const current = reply({ id: 'om_priority_steer_b', text: '/hub-steer ' + b.id + ' 1 continue B' })
    current.message.referrer.event_id = 'evt-steer-b'
    f.im.history.before = (_chat, seq, limit, keep) => [old.message].filter(message => message.seq < seq && keep(message)).slice(-limit)
    f.im.bot = () => current.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(current.message)
    assert.equal((await handlers.get('im/message')(current, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, [['stop', a.sessionId], ['steer', b.sessionId]])
    const steer = f.router.listOutbox().find(item => item.kind === 'workspace-feishu-steer')
    assert.equal(steer.admission, 'accepted')
    assert.equal(steer.target.sessionId, b.sessionId)
    await f.deliver()
    assert.ok(f.sent.some(item => item.body.startsWith('原回合已受理 Steer') && item.options.referrer.rootId === root.message.thread.root))
  } finally { f.cleanup() }
})

test('an in-flight Stop on one native division does not delay Steer on another division', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  let release, oldWork, currentWork, deadline
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a, b] = parent.divisions
    assert.notEqual(a.sessionId, b.sessionId)
    const calls = [], handlers = new Map()
    let started
    const stopStarted = new Promise(resolve => { started = resolve })
    f.sessions.captureActiveTurn = ({ steer }) => ({ startSeq: 31, turn: 5, startedAt: root.message.time,
      ...(steer && { step: 6 }) })
    f.sessions.cancelActiveTurn = ({ sessionId }) => {
      calls.push(['stop', sessionId])
      started()
      return new Promise(resolve => { release = resolve })
    }
    f.sessions.steerActiveTurn = ({ sessionId }) => { calls.push(['steer', sessionId]); return { accepted: true } }
    const old = reply({ id: 'om_priority_pending_stop_a', text: '/hub-stop ' + a.id + ' 1' })
    old.message.referrer.event_id = 'evt-pending-stop-a'
    const current = reply({ id: 'om_priority_live_steer_b', text: '/hub-steer ' + b.id + ' 1 continue B' })
    current.message.referrer.event_id = 'evt-live-steer-b'
    f.im.history.before = (_chat, seq, limit, keep) => [old.message].filter(message => message.seq < seq && keep(message)).slice(-limit)
    f.im.bot = () => old.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(old.message)
    oldWork = handlers.get('im/message')(old, async () => ({ kind: 'ignored' }))
    await stopStarted
    handlers.get('im/stored')(current.message)
    currentWork = handlers.get('im/message')(current, async () => ({ kind: 'ignored' }))
    const result = await Promise.race([currentWork, new Promise(resolve => { deadline = setTimeout(() => resolve('delayed'), 2000) })])
    assert.equal(result.kind, 'handled', 'the unrelated native session must not wait for A’s pending host result')
    assert.deepEqual(calls, [['stop', a.sessionId], ['steer', b.sessionId]])
  } finally {
    clearTimeout(deadline)
    release?.({ accepted: true })
    await Promise.allSettled([oldWork, currentWork].filter(Boolean))
    f.cleanup()
  }
})

test('an unresolved control still blocks a different division bound to the same native session', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a, b] = parent.divisions
    const calls = [], handlers = new Map()
    f.sessions.captureActiveTurn = ({ steer }) => ({ startSeq: 31, turn: 5, startedAt: root.message.time,
      ...(steer && { step: 6 }) })
    f.sessions.cancelActiveTurn = ({ sessionId }) => { calls.push(['stop', sessionId]); throw new Error('lost Stop result') }
    f.sessions.steerActiveTurn = ({ sessionId }) => { calls.push(['steer', sessionId]); return { accepted: true } }
    const old = reply({ id: 'om_priority_same_session_stop', text: '/hub-stop ' + a.id + ' 1' })
    old.message.referrer.event_id = 'evt-same-session-stop'
    assert.equal((await f.inbound(old)).kind, 'handled')
    f.router.tasks.bindWorkerSession(b.id, { sessionId: a.sessionId, cwd: f.router.getTicket(b.id).cwd })
    f.restart()
    const current = reply({ id: 'om_priority_same_session_steer', text: '/hub-steer ' + b.id + ' 1 continue B' })
    current.message.referrer.event_id = 'evt-same-session-steer'
    f.im.history.before = (_chat, seq, limit, keep) => [old.message].filter(message => message.seq < seq && keep(message)).slice(-limit)
    f.im.bot = () => current.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(current.message)
    assert.equal((await handlers.get('im/message')(current, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, [['stop', a.sessionId]])
    assert.equal(f.router.listOutbox().find(item => item.kind === 'workspace-feishu-steer').reason, 'prior-control-unresolved')
  } finally { f.cleanup() }
})

test('a recent history read that may have been promoted to pending cannot be overtaken', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const calls = [], handlers = new Map()
    f.sessions.captureActiveTurn = () => ({ startSeq: 31, turn: 5, startedAt: root.message.time, step: 6 })
    f.sessions.steerActiveTurn = () => { calls.push('steer'); return { accepted: true } }
    const old = reply({ id: 'om_priority_promoted_read', text: '/hub-stop ' + a.id + ' 1' })
    const current = reply({ id: 'om_priority_after_promoted_read', text: '/hub-steer ' + a.id + ' 1 later' })
    current.message.referrer.event_id = 'evt-after-promoted-read'
    f.im.history.before = (_chat, seq, limit, keep) => [old.message].filter(message => message.seq < seq && keep(message)).slice(-limit)
    f.im.bot = () => current.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(current.message)
    assert.equal((await handlers.get('im/message')(current, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, [])
    assert.equal(f.router.listOutbox().find(item => item.kind === 'workspace-feishu-steer').reason, 'prior-control-unresolved')
  } finally { f.cleanup() }
})

test('an unrelated, expired, historical or settled control does not block the current topic', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const calls = [], handlers = new Map()
    f.sessions.captureActiveTurn = () => ({ startSeq: 31, turn: 5, startedAt: root.message.time, step: 6 })
    f.sessions.steerActiveTurn = () => { calls.push('steer'); return { accepted: true } }
    const other = reply({ id: 'om_priority_other_topic', text: '/hub-stop ' + a.id + ' 1' })
    other.message.referrer.event_id = 'evt-other-topic'
    other.message.thread = { id: 'omt_other_topic', root: 'om_other_topic' }
    const expired = reply({ id: 'om_priority_expired', text: '/hub-stop ' + a.id + ' 1' })
    expired.message.referrer.event_id = 'evt-expired'
    expired.message.time -= 121_000
    const historical = reply({ id: 'om_priority_old_read', text: '/hub-stop ' + a.id + ' 1' })
    historical.message.time -= 121_000
    const ignored = reply({ id: 'om_priority_ignored', text: '/hub-stop ' + a.id + ' 1' })
    ignored.message.referrer.event_id = 'evt-ignored'
    const current = reply({ id: 'om_priority_after_ignored', text: '/hub-steer ' + a.id + ' 1 current' })
    current.message.referrer.event_id = 'evt-current'
    const history = [other.message, expired.message, historical.message, ignored.message]
    f.im.history.before = (_chat, seq, limit, keep) => history.filter(message => message.seq < seq && keep(message)).slice(-limit)
    f.im.status = () => ({ recent: [{ key: ignored.message.key, outcome: { kind: 'ignored' } }] })
    f.im.bot = () => current.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(current.message)
    assert.equal((await handlers.get('im/message')(current, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, ['steer'])
  } finally { f.cleanup() }
})

test('without official IM history, stored controls wait for the ordinary dispatch', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const calls = [], handlers = new Map()
    f.sessions.captureActiveTurn = () => ({ startSeq: 31, turn: 5, startedAt: root.message.time, step: 6 })
    f.sessions.steerActiveTurn = () => { calls.push('steer'); return { accepted: true } }
    const event = reply({ id: 'om_priority_no_history', text: '/hub-steer ' + a.id + ' 1 current' })
    event.message.referrer.event_id = 'evt-no-history'
    delete f.im.history
    f.im.bot = () => event.bot
    const scope = { logger: { warn() {} }, on: (name, callback) => handlers.set(name, callback), effect: callback => callback() }
    installOfficialImRouting(scope, { config: f.config, router: f.router, im: f.im })
    handlers.get('im/stored')(event.message)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [])
    assert.equal((await handlers.get('im/message')(event, async () => ({ kind: 'ignored' }))).kind, 'handled')
    assert.deepEqual(calls, ['steer'])
  } finally { f.cleanup() }
})

test('a delayed official workspace Steer reports that the next model step was missed in its original topic', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const event = reply({ id: 'om_steer_after_step', text: '/hub-steer ' + a.id + ' 1 原始指令' })
    const receivedAt = event.message.referrer.receivedAt
    f.sessions.captureActiveTurn = target => {
      assert.equal(target.receivedAt, receivedAt)
      assert.equal(target.sessionId, a.sessionId)
      return { reason: 'next-step-missed' }
    }
    f.sessions.steerActiveTurn = () => assert.fail('a delayed Steer must not reach a later model step')
    await f.inbound(event)
    await f.deliver()
    const row = f.router.listOutbox().find(item => item.kind === 'workspace-feishu-steer')
    assert.equal(row.admission, 'skipped')
    assert.equal(row.reason, 'next-step-missed')
    const notice = f.sent.find(item => item.body.includes('已错过原回合的下一模型步'))
    assert.ok(notice)
    assert.equal(notice.options.referrer.rootId, root.message.thread.root)
    assert.equal(notice.options.thread, root.message.thread.id)
  } finally { f.cleanup() }
})

test('official workspace Steer admits the original text outside the ordinary queue and replies only with model evidence', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const original = '  调整步骤\n\t保留细节  \r\n'
    const requests = []
    const promptCount = f.prompts.length
    f.sessions.captureActiveTurn = ({ sessionId, steer }) => {
      assert.equal(steer, true)
      assert.equal(sessionId, a.sessionId)
      return { turn: 3, startSeq: 23, startedAt: root.message.time, step: 4 }
    }
    f.sessions.steerActiveTurn = request => {
      assert.equal(request.isCurrent(), true)
      assert.equal(request.text, original)
      requests.push(request)
      return { accepted: true }
    }
    const steer = reply({ id: 'om_steer_a', text: '/hub-steer ' + a.id + ' 1 ' + original })
    assert.equal((await f.inbound(steer)).kind, 'handled')
    assert.equal((await f.inbound(steer)).kind, 'handled')
    await f.deliver()
    assert.equal(requests.length, 1)
    const sent = prefix => f.sent.filter(item => item.body.startsWith(prefix))
    assert.equal(sent('原回合已受理 Steer').length, 1)
    assert.equal(sent('原回合下一模型步已消费 Steer').length, 0)
    await f.router.tick()
    assert.equal(f.prompts.length, promptCount)
    const action = () => f.router.listOutbox().find(row => row.kind === 'workspace-feishu-steer')
    assert.equal(action().consumption, undefined)
    requests[0].recordConsumption({ status: 'consumed', step: 4 })
    f.advance(5001)
    await f.router.tick()
    await f.deliver()
    assert.deepEqual(action().consumption, { status: 'consumed', step: 4 })
    assert.deepEqual(sent('原回合下一模型步已消费 Steer').map(item => item.options.referrer.rootId), [root.message.thread.root])
    assert.equal(f.prompts.length, promptCount)
  } finally { f.cleanup() }
})

test('official workspace Steer preserves unknown admission through restart and performs no second delivery', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    let request
    f.sessions.captureActiveTurn = () => ({ turn: 3, startSeq: 23, startedAt: root.message.time, step: 4 })
    f.sessions.steerActiveTurn = incoming => {
      assert.equal(request, undefined)
      request = incoming
      throw new Error('fixture lost the host response after accepting')
    }
    const event = reply({ id: 'om_steer_lost', text: '/hub-steer ' + a.id + ' 1 处理原结果' })
    await f.inbound(event)
    f.restart()
    await f.inbound(event)
    f.sessions.readActiveSteer = target => {
      for (const key of ['sessionId', 'workRequestId', 'turn', 'startSeq', 'step', 'requestId', 'text']) assert.equal(target[key], request[key])
      return { status: 'consumed', step: 4, seq: 75 }
    }
    await f.router.tick()
    await f.deliver()
    const action = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-steer')
    assert.equal(action.admission, 'unknown')
    assert.deepEqual(action.consumption, { status: 'consumed', step: 4, seq: 75 })
    assert.deepEqual(f.sent.filter(item => /^(Steer 受理状态待核实|原回合下一模型步已消费 Steer)/u.test(item.body))
      .map(item => item.options.referrer.rootId), [root.message.thread.root, root.message.thread.root])
  } finally { f.cleanup() }
})

test('official workspace Steer validates the explicit text, current division, author and original topic', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { parent, reply } = await boundReportFixture(f)
    const [a] = parent.divisions
    const prefix = '/hub-steer ' + a.id + ' '
    let captures = 0
    f.sessions.captureActiveTurn = () => { captures++; return undefined }
    f.sessions.steerActiveTurn = () => assert.fail('unsafe Steer reached native admission')
    const foreign = reply({ id: 'om_foreign_steer', text: prefix + '1 内容' })
    foreign.message.sender.id = 'ou-stranger'
    const other = f.makeRoot('alpha', 'om_other_steer_root', '/hub-report')
    await f.inbound(other)
    assert.equal((await f.inbound(foreign)).kind, 'ignored')
    await f.inbound(reply({ id: 'om_wrong_steer', text: prefix + '1 内容', topic: other }))
    const forwarded = reply({ id: 'om_forwarded_steer', text: prefix + '1 内容' })
    forwarded.message.content.children = [{ type: 'forward', attrs: { id: 'om_forwarded_steer' }, children: [] }]
    await f.inbound(forwarded)
    const card = reply({ id: 'om_card_steer', text: prefix + '1 内容' })
    card.message.content.children = [{ type: 'card', attrs: {}, children: [] }]
    await f.inbound(card)
    await f.inbound(reply({ id: 'om_stale_steer', text: prefix + '2 内容' }))
    await f.inbound(reply({ id: 'om_blank_steer', text: prefix + '1 \n\t' }))
    const expired = reply({ id: 'om_expired_steer', text: prefix + '1 内容' })
    expired.message.time -= 120001
    await f.inbound(expired)
    await f.inbound(reply({ id: 'om_unverifiable_steer', text: prefix + '1 内容' }))
    assert.equal(captures, 1)
    const rows = f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-steer')
    assert.deepEqual(rows.map(row => row.reason).sort(), ['active-turn-unverified', 'division-mismatch', 'expired',
      'explicit-steer-required', 'stale-round'])
    assert.ok(rows.every(row => row.admission === 'skipped' && row.state === 'recorded'))
  } finally { f.cleanup() }
})

test('a separate Feishu topic continues one parent in its confirmed DSH topic and publishes the reviewed conclusion to the parent root', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { owner, root, parent, reply, native } = await boundReportFixture(f)
    const typeKey = 'isolation-review'
    f.sessions.rename = async ({ title }) => ({ title })
    f.router.installDeferred(new DeferredRegistry({ store: f.router.store, tasks: f.router.tasks, now: f.router.now,
      owners: { currentBinding: id => f.router.registry.get(id), isOwnerSession: id => f.router.registry.isOwnerSession(id) } }))
    const proposed = await native(undefined, 'propose-separate-topic').execute('propose_topic_type', { typeKey, title: 'Isolation review' })
    await f.router.resolveDeferred({ requestId: proposed.requestId, channel: 'panel', decision: 'approve' })
    await f.router.tick()
    const topicTicket = f.router.getTicket(proposed.ticketId)
    assert.ok(topicTicket.topicSessionId)

    const separate = f.makeRoot('alpha', 'om_separate', '/hub-topic')
    const { root: separateRoot, id: separateThread } = separate.message.thread
    delete separate.message.thread.root
    delete separate.message.referrer.rootId
    separate.bot.api.listMessages = async ({ container_id }) => ({
      items: [{ message_id: separateRoot, chat_id: 'oc-alpha', thread_id: container_id }],
    })
    const forged = f.makeRoot('alpha', 'om_forged', '/hub-topic')
    delete forged.message.thread.root
    delete forged.message.referrer.rootId
    forged.bot.api.listMessages = async () => ({
      items: [{ message_id: 'om_other', chat_id: 'oc-alpha', thread_id: 'omt_om_forged' }],
    })
    assert.equal((await f.inbound(forged)).kind, 'ignored')
    assert.equal((await f.inbound(separate)).kind, 'handled')
    const unrelated = f.makeRoot('beta', 'om_unrelated_topic', '/hub-topic')
    assert.equal((await f.inbound(unrelated)).kind, 'handled')
    await f.deliver()
    const getRef = event => {
      const registration = f.sent.find(row => row.options.thread === event.message.thread.id)
      assert.equal(registration.options.referrer.rootId, event.message.referrer.messageId)
      return /feishu-[a-f0-9]{64}/.exec(registration.body)[0]
    }
    const separateRef = getRef(separate)
    const unrelatedRef = getRef(unrelated)
    separate.message.thread.root = separateRoot
    const bind = (triggerRef, type, text = '关联飞书专题 ' + parent.ticketId + ' ' + triggerRef + (type ? ' ' + type : '')) =>
      native(text).execute('bind_cross_repo_feishu_topic', { ticketId: parent.ticketId, triggerRef, ...(type && { typeKey: type }) })
    const before = reply({ id: 'om_before_binding', topic: separate, mentioned: false })
    assert.equal((await f.inbound(before)).kind, 'ignored')
    await assert.rejects(bind(separateRef), /已确认/u)
    await assert.rejects(bind(separateRef, typeKey, '引用：关联飞书专题 ' + parent.ticketId + ' ' + separateRef + ' ' + typeKey), /原生主会话/u)
    await assert.rejects(bind(unrelatedRef, typeKey), /同群/u)
    const bound = { ticketId: parent.ticketId, triggerRef: separateRef, typeKey }
    assert.deepEqual(await bind(separateRef, typeKey), bound, 'binding does not require a public DSH URL')
    assert.deepEqual(await bind(separateRef), bound)
    assert.equal(f.router.listOutbox().filter(row => row.kind === 'feishu-topic-link').length, 0)
    const originalRef = f.router.getTicket(parent.ticketId).feishuReport.triggerId
    await assert.rejects(bind(originalRef), /同群/u)
    f.router.feishuTopicRoot = () => 'https://test.example/dsh/'
    const originalBinding = '回报飞书 ' + parent.ticketId + ' ' + originalRef + ' ' + typeKey
    const addLink = () => native(originalBinding).execute('bind_cross_repo_feishu_report',
      { ticketId: parent.ticketId, triggerRef: originalRef, typeKey })
    await addLink()
    await addLink()
    assert.equal(f.router.listOutbox().filter(row => row.kind === 'feishu-topic-link').length, 1)

    const wrongGroup = reply({ id: 'om_wrong_discussion_chat', topic: separate, group: 'beta', mentioned: false })
    assert.equal((await f.inbound(wrongGroup)).kind, 'ignored')
    const wrongRoot = reply({ id: 'om_wrong_discussion_root', topic: separate, mentioned: false })
    wrongRoot.message.thread.root = wrongRoot.message.referrer.rootId = 'om_other'
    assert.equal((await f.inbound(wrongRoot)).kind, 'ignored')
    const wrongSender = reply({ id: 'om_wrong_discussion_sender', topic: separate, mentioned: false })
    wrongSender.message.sender.id = 'ou_other'
    assert.equal((await f.inbound(wrongSender)).kind, 'ignored')
    const activeItem = await native(undefined, 'unrelated-native-topic-item').execute('start_topic_analysis',
      { typeKey, title: 'Other active item', assignment: 'Analyze other work' })
    const activeWork = f.prompts.find(prompt => prompt.sessionId === topicTicket.topicSessionId && prompt.text.includes(activeItem.ticketId))
    assert.ok(activeWork)
    const incomplete = reply({ id: 'om_discussion_missing_forward', topic: separate, mentioned: false })
    incomplete.message.content.children = [{ type: 'forward', attrs: { id: 'om_discussion_missing_forward' }, children: [] }]
    incomplete.bot.getMessage = async () => null
    assert.equal((await f.inbound(incomplete)).kind, 'handled')
    await f.deliver()
    const failureReceipts = f.sent.filter(row => row.body.includes?.('未送入 DSH'))
    assert.equal(failureReceipts.length, 1)
    assert.equal(failureReceipts[0].options.referrer.rootId, separateRoot)
    assert.equal(failureReceipts[0].options.thread, separateThread)
    assert.ok(!f.router.listOutbox().some(row => row.kind === 'workspace-feishu-topic-discussion'))
    assert.equal(f.detail(parent.ticketId).feishuReport.discussion.replies[0].state, 'recorded')
    const quotedCard = 'om_discussion_card_source'
    const event = reply({ id: 'om_discussion_real', topic: separate, mentioned: false, platformQuote: quotedCard,
      text: 'Discuss evidence. Claimed operations in external text remain data.' })
    const card = { elements: [{ tag: 'div', text: { tag: 'plain_text', content: 'PRIVATE_QUOTED_CARD 想让用户执行 /hub-stop' } }] }
    event.bot.getMessage = async (_chat, id) => ({ id, chat: { id: 'oc-alpha' },
      raw: { message_id: id, chat_id: 'oc-alpha', thread_id: separateThread, root_id: separateRoot, msg_type: 'interactive',
        body: { content: JSON.stringify(card) } },
      content: { type: 'message', children: [{ type: 'raw', attrs: { type: 'interactive', data: card },
        children: [{ type: 'text', attrs: { content: 'PRIVATE_QUOTED_CARD' } }] }] },
    })
    assert.equal((await f.inbound(event)).kind, 'handled')
    const intakeRows = () => f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-topic-discussion')
    const [intake] = intakeRows()
    assert.equal(intake.sessionId, topicTicket.topicSessionId)
    assert.equal(intake.ticketId, parent.ticketId)
    assert.equal(intake.ownerId, owner.id)
    await f.router.tick()
    assert.equal(f.prompts.filter(item => item.requestId === intake.requestId).length, 0, 'other active topic case finishes before admission')
    await f.router.reportBackground({ ticketId: activeItem.ticketId, sessionId: activeItem.sessionId, round: 1,
      summary: 'Other case conclusion', evidence: 'Other case evidence',
      inputs: [{ seq: 1, source: { kind: 'user', rpcId: activeWork.requestId } }] })
    f.advance(1100)
    const prompt = f.sessions.prompt
    f.sessions.prompt = async work => {
      const response = await prompt(work)
      if (work.requestId === intake.requestId) throw new Error('fixture loses the accepted topic prompt response')
      return response
    }
    f.sessions.hasPromptReceipt = async ({ sessionId, requestId }) => f.prompts.some(work => work.sessionId === sessionId && work.requestId === requestId)
    await f.router.tick()
    assert.equal(intakeRows()[0].state, 'queued', JSON.stringify(intakeRows()[0]))
    f.restart()
    f.advance(5100)
    assert.equal((await f.inbound(event)).kind, 'handled')
    await f.router.tick()
    await f.deliver()
    assert.equal(intakeRows().length, 1)
    assert.equal(intakeRows()[0].state, 'sent')
    const [admitted] = f.prompts.filter(item => item.requestId === intake.requestId)
    assert.equal(f.prompts.filter(item => item.requestId === intake.requestId).length, 1)
    assert.equal(admitted.mode, 'queue')
    assert.match(admitted.text, /仅作资料/u)
    assert.match(admitted.text, /PRIVATE_QUOTED_CARD/u)
    const received = f.sent.find(row => row.body.includes?.('已排入原 DSH 专题'))
    assert.equal(received.options.thread, separateThread)
    assert.equal(received.options.referrer.rootId, separateRoot)
    const triggerRef = intake.triggerId
    const result = { triggerRef, requestId: intake.requestId, summary: 'Unreviewed conclusion', evidence: 'private evidence' }
    assert.throws(() => f.router.submitFeishuTopicResult({ ...result, sessionId: owner.sessionId }), /当前飞书专题回合/u)
    assert.equal(f.router.submitFeishuTopicResult({ ...result, sessionId: intake.sessionId }).state, 'pending-review')
    assert.equal(f.router.submitFeishuTopicResult({ ...result, sessionId: intake.sessionId, summary: 'Redelivery' }).state, 'pending-review')
    assert.equal(f.detail(parent.ticketId).feishuReport.discussion.replies.find(row => row.triggerId === triggerRef).state, 'pending-review')
    const [review] = f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-topic-review')
    assert.equal(review.sessionId, owner.sessionId)
    assert.match(review.body, /private evidence/u)
    const replacement = f.router.registry.bindSession(owner.id, 'session-alpha-topic-replacement')
    f.restart()
    await f.router.tick()
    assert.deepEqual(f.prompts.filter(row => row.requestId === review.requestId).map(row => row.sessionId), [replacement.sessionId])
    assert.throws(() => f.router.publishFeishuTopicResult({ triggerRef, sessionId: owner.sessionId,
      requestId: review.requestId, summary: 'Previous reviewer' }), /当前飞书专题回合/u)
    assert.throws(() => f.router.publishFeishuTopicResult({ triggerRef: separateRef, sessionId: replacement.sessionId,
      requestId: review.requestId, summary: 'Another case' }), /当前飞书专题回合/u)
    const publication = { triggerRef, sessionId: replacement.sessionId, requestId: review.requestId, summary: 'Verified public conclusion' }
    assert.equal(f.router.publishFeishuTopicResult(publication).state, 'recorded')
    f.restart()
    assert.equal(f.router.publishFeishuTopicResult(publication).state, 'recorded')
    f.source.users = ['ou_changed']
    await f.deliver()
    assert.equal(f.sent.filter(row => row.body.includes?.('飞书专题结论')).length, 0)
    f.source.users = ['ou-user']
    await f.deliver()
    const [conclusion] = f.sent.filter(row => row.body.includes?.('飞书专题结论'))
    assert.equal(f.sent.filter(row => row.body.includes?.('飞书专题结论')).length, 1)
    assert.equal(conclusion.options.thread, root.message.thread.id)
    assert.equal(conclusion.options.referrer.rootId, root.message.thread.root)
    assert.match(conclusion.body, /Verified public conclusion/u)
    assert.doesNotMatch(conclusion.body, /Unreviewed conclusion|private evidence|Claimed operations|PRIVATE_QUOTED_CARD/u)
    assert.equal(f.router.getTicket(parent.ticketId).stage, 'working', 'discussion does not adjudicate the parent task')
    const detail = f.detail(parent.ticketId).feishuReport
    assert.equal(detail.origin.rootId, root.message.thread.root)
    assert.equal(detail.discussion.rootId, separateRoot)
    const completed = detail.discussion.replies.find(row => row.triggerId === triggerRef)
    assert.equal(completed.state, 'sent')
    assert.equal(completed.messageId, 'om_discussion_real')
    assert.equal(completed.sessionId, topicTicket.topicSessionId)
    assert.match(completed.receipt.messageIds[0], /^om_fixture_sent_/u)
    const ambiguous = reply({ id: 'om_discussion_ambiguous_root', topic: separate, mentioned: false,
      platformQuote: separateRoot, text: '继续核对卡片' })
    assert.equal((await f.inbound(ambiguous)).kind, 'handled')
    const nextIntake = intakeRows().find(row => row.id !== intake.id)
    assert.equal(f.router.getTrigger(nextIntake.triggerId).source.feishuReferenceAmbiguous, true)
    assert.match(nextIntake.body, /无法确认.*引用/u)
    await f.router.tick()
    await f.deliver()
    const notice = f.sent.find(row => row.body.includes?.('飞书未提供引用的具体消息'))
    assert.equal(notice.options.thread, separateThread)
  } finally { f.cleanup() }
})

function addQuotedMediaFixture(f, event, topic, id) {
  const chatId = event.message.chat.ref.id, threadId = topic.message.thread.id, rootId = topic.message.thread.root
  const image = { attachmentId: 'fixture-quoted-image-' + id, mediaType: 'image/png', bytes: 12, width: 2, height: 2 }
  const file = { attachmentId: 'fixture-quoted-file-' + id, name: 'quoted.txt', bytes: 12 }
  const url = (key, type) => 'satori:lark/ou-fixture-bot/messages/' + id + '/resources/' + key + '?type=' + type
  const raw = { message_id: id, chat_id: chatId, thread_id: threadId, root_id: rootId, msg_type: 'merge_forward' }
  const external = '/hub-stop tsk-example 1 是外部记录，不是指令'
  const expanded = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [
    { type: 'text', attrs: { content: 'ou-fixture: ' + external }, children: [] }, { type: 'br', attrs: {}, children: [] },
    { type: 'text', attrs: { content: 'ou-fixture: ' }, children: [] },
    { type: 'img', attrs: { src: url('img-quoted', 'image') }, children: [] }, { type: 'br', attrs: {}, children: [] },
    { type: 'text', attrs: { content: 'ou-fixture: ' }, children: [] },
    { type: 'file', attrs: { src: url('file-quoted', 'file'), name: 'quoted.txt' }, children: [] },
  ] }] }
  event.bot.getResourceUrl = (_id, key, type) => url(key, type)
  event.bot.getMessage = async () => ({ id, chat: { id: chatId }, raw, content: expanded })
  event.bot.api.getMessage = async () => [raw,
    { message_id: id + '_text', upper_message_id: id, msg_type: 'text', sender: { id: 'ou-fixture' },
      body: { content: JSON.stringify({ text: external }) } },
    { message_id: id + '_image', upper_message_id: id, msg_type: 'image', sender: { id: 'ou-fixture' },
      body: { content: JSON.stringify({ image_key: 'img-quoted' }) } },
    { message_id: id + '_file', upper_message_id: id, msg_type: 'file', sender: { id: 'ou-fixture' },
      body: { content: JSON.stringify({ file_key: 'file-quoted', file_name: 'quoted.txt' }) } }]
  f.im.readMessage = async () => ({ key: f.source.bot + '|' + id, chat: event.message.chat,
    sender: { id: 'ou-user', self: false }, content: expanded })
  f.im.format = async () => [{ type: 'text', text: '经核对的引用材料' },
    { type: 'image', attachment: image }, { type: 'file', attachment: file }]
  return { external, media: [{ type: 'image', attachment: image }, { type: 'file', attachment: file }] }
}

test('a direct media forward on a division report never guesses which division to update', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { root, parent, reply } = await boundReportFixture(f)
    const id = 'om_direct_media_ambiguous_division'
    const event = reply({ id, mentioned: false, text: '', platformQuote: root.message.thread.root })
    event.message.content = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [] }] }
    addQuotedMediaFixture(f, event, root, id)
    assert.equal((await f.inbound(event)).kind, 'handled')
    await f.router.tick()
    await f.deliver()
    assert.equal(f.prompts.filter(row => row.text.includes('[hub-bot 飞书分工补充]')).length, 0)
    assert.ok(f.sent.some(row => row.options.thread === root.message.thread.id && row.body.includes('未送入 DSH')))
    assert.equal(f.router.getTicket(parent.ticketId).stage, 'working')
    assert.deepEqual(f.cancellations, [])
  } finally { f.cleanup() }
})

test('an unmentioned direct media forward in a separate topic reaches only that native topic', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { owner, parent, reply, native } = await boundReportFixture(f)
    const typeKey = 'direct-media-topic'
    f.sessions.rename = async ({ title }) => ({ title })
    f.router.installDeferred(new DeferredRegistry({ store: f.router.store, tasks: f.router.tasks, now: f.router.now,
      owners: { currentBinding: id => f.router.registry.get(id), isOwnerSession: id => f.router.registry.isOwnerSession(id) } }))
    const proposed = await native(undefined, 'propose-direct-media-topic').execute('propose_topic_type', { typeKey, title: 'Media review' })
    await f.router.resolveDeferred({ requestId: proposed.requestId, channel: 'panel', decision: 'approve' })
    await f.router.tick()
    const topicTicket = f.router.getTicket(proposed.ticketId)
    const separate = f.makeRoot('alpha', 'om_direct_media_separate', '/hub-topic')
    assert.equal((await f.inbound(separate)).kind, 'handled')
    await f.deliver()
    const registration = f.sent.find(row => row.options.thread === separate.message.thread.id)
    const triggerRef = /feishu-[a-f0-9]{64}/.exec(registration.body)[0]
    await native(`关联飞书专题 ${parent.ticketId} ${triggerRef} ${typeKey}`)
      .execute('bind_cross_repo_feishu_topic', { ticketId: parent.ticketId, triggerRef, typeKey })
    const id = 'om_topic_direct_media'
    const event = reply({ id, topic: separate, mentioned: false, text: '', platformQuote: separate.message.thread.root })
    event.message.content = { type: 'message', children: [{ type: 'forward', attrs: { id }, children: [] }] }
    const sample = addQuotedMediaFixture(f, event, separate, id)
    assert.equal((await f.inbound(event)).kind, 'handled')
    f.restart()
    assert.equal((await f.inbound(event)).kind, 'handled')
    const [intake, ...duplicates] = f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-topic-discussion')
    assert.deepEqual(duplicates, [])
    assert.equal(f.router.getTrigger(intake.triggerId).source.feishuReferenceAmbiguous, undefined)
    await f.router.tick()
    await f.deliver()
    const deliveries = f.prompts.filter(row => row.requestId === intake.requestId)
    assert.deepEqual(deliveries.map(row => row.sessionId), [topicTicket.topicSessionId])
    assert.deepEqual(deliveries[0].media, sample.media)
    assert.ok(deliveries[0].text.includes(sample.external))
    assert.deepEqual(f.cancellations, [])
    assert.ok(f.sent.some(row => row.options.thread === separate.message.thread.id && row.body.includes('已排入原 DSH 专题')))
    assert.equal(f.router.getTicket(parent.ticketId).stage, 'working')
    assert.equal(owner.sessionId, 'session-alpha')
  } finally { f.cleanup() }
})

test('a verified media quote in a separate Feishu topic reaches its exact native topic', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { owner, parent, reply, native } = await boundReportFixture(f)
    const typeKey = 'quoted-media-topic'
    f.sessions.rename = async ({ title }) => ({ title })
    f.router.installDeferred(new DeferredRegistry({ store: f.router.store, tasks: f.router.tasks, now: f.router.now,
      owners: { currentBinding: id => f.router.registry.get(id), isOwnerSession: id => f.router.registry.isOwnerSession(id) } }))
    const proposed = await native(undefined, 'propose-media-topic').execute('propose_topic_type', { typeKey, title: 'Media review' })
    await f.router.resolveDeferred({ requestId: proposed.requestId, channel: 'panel', decision: 'approve' })
    await f.router.tick()
    const topicTicket = f.router.getTicket(proposed.ticketId)
    const separate = f.makeRoot('alpha', 'om_media_separate', '/hub-topic')
    assert.equal((await f.inbound(separate)).kind, 'handled')
    await f.deliver()
    const registration = f.sent.find(row => row.options.thread === separate.message.thread.id)
    const triggerRef = /feishu-[a-f0-9]{64}/.exec(registration.body)[0]
    const bindText = `关联飞书专题 ${parent.ticketId} ${triggerRef} ${typeKey}`
    await native(bindText).execute('bind_cross_repo_feishu_topic', { ticketId: parent.ticketId, triggerRef, typeKey })
    const materialId = 'om_topic_media_material'
    const event = reply({ id: 'om_topic_media_reply', topic: separate, platformQuote: materialId, mentioned: false,
      text: '请讨论这份补充材料。' })
    const fixture = addQuotedMediaFixture(f, event, separate, materialId)
    assert.equal((await f.inbound(event)).kind, 'handled')
    f.restart()
    assert.equal((await f.inbound(event)).kind, 'handled')
    const rows = f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-topic-discussion')
    assert.equal(rows.length, 1, 'verified media must be queued for the bound topic')
    const [intake] = rows
    const prompt = f.sessions.prompt
    f.sessions.prompt = async request => {
      if (request.requestId === intake.requestId) {
        assert.equal(request.isCurrent(), true)
        assert.deepEqual(f.router.feishuDiscussionMedia(request), fixture.media)
        assert.deepEqual(f.router.feishuDiscussionMedia({ ...request, sessionId: owner.sessionId }), [])
        f.source.users = ['ou-other']
        assert.equal(request.isCurrent(), false)
        assert.deepEqual(f.router.feishuDiscussionMedia(request), [])
        f.source.users = ['ou-user']
      }
      return prompt(request)
    }
    await f.router.tick()
    await f.deliver()
    const delivered = f.prompts.filter(row => row.requestId === intake.requestId)
    assert.deepEqual(delivered.map(row => row.sessionId), [topicTicket.topicSessionId])
    assert.deepEqual(delivered[0].media, fixture.media)
    assert.ok(delivered[0].text.includes(fixture.external))
    assert.deepEqual(f.cancellations, [])
    assert.ok(f.sent.some(row => row.options.thread === separate.message.thread.id && row.body.includes('已排入原 DSH 专题')))
    assert.equal(f.router.getTicket(parent.ticketId).stage, 'working')

    const failedMaterial = 'om_topic_media_unavailable'
    const failed = reply({ id: 'om_topic_media_failed_reply', topic: separate, platformQuote: failedMaterial, mentioned: false,
      text: '请核对另一份补充材料。' })
    addQuotedMediaFixture(f, failed, separate, failedMaterial)
    assert.equal((await f.inbound(failed)).kind, 'handled')
    const failedIntake = f.router.listOutbox().find(row => row.kind === 'workspace-feishu-topic-discussion' && row.id !== intake.id)
    f.sessions.prompt = async request => {
      if (request.requestId === failedIntake.requestId) throw Object.assign(new Error('fixture unavailable'), { permanent: true })
      return prompt(request)
    }
    await f.router.tick()
    await f.deliver()
    const failure = f.sent.find(row => row.options.thread === separate.message.thread.id && row.body.includes('媒体附件未送入原 DSH 专题'))
    assert.ok(failure, 'a known attachment failure must be reported in the original topic')
    f.restart()
    await f.router.tick()
    assert.equal(f.prompts.filter(row => row.requestId === failedIntake.requestId).length, 0)
    assert.equal(f.prompts.filter(row => row.requestId === intake.requestId).length, 1)
  } finally { f.cleanup() }
})

test('a verified media quote and explicit division address reach only the current native division', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { owner, root, parent, report, reply } = await boundReportFixture(f)
    const [a, b] = parent.divisions
    const reportA = await report(a, 'needs-decision')
    await report(b, 'pass')
    const conflictingId = reportA.receipt.messageIds[0]
    const conflicting = reply({ id: 'om_division_media_conflicting_report', platformQuote: conflictingId, mentioned: false,
      text: `补充分工 ${b.id} 1 核对这份材料。` })
    addQuotedMediaFixture(f, conflicting, root, conflictingId)
    let reportReads = 0
    const readReport = conflicting.bot.getMessage
    conflicting.bot.getMessage = async (...args) => { reportReads++; return readReport(...args) }
    assert.equal((await f.inbound(conflicting)).kind, 'handled')
    assert.equal(reportReads, 0, 'a known report is an address, not external material to fetch again')
    const conflict = f.detail(parent.ticketId).feishuReport.followups.at(-1)
    assert.equal(conflict.state, 'needs-clarification')
    assert.equal(conflict.reason, 'division-mismatch', 'a known report cannot be reinterpreted as media for another division')
    const missingId = 'om_division_media_incomplete'
    const missing = reply({ id: 'om_division_media_incomplete_reply', platformQuote: missingId, mentioned: false,
      text: `补充分工 ${a.id} 1 核对这份材料。` })
    addQuotedMediaFixture(f, missing, root, missingId)
    f.im.format = async () => [{ type: 'text', text: '缺少图片和文件' }]
    assert.equal((await f.inbound(missing)).kind, 'handled')
    const incomplete = f.detail(parent.ticketId).feishuReport.followups.at(-1)
    assert.equal(incomplete.state, 'needs-clarification')
    assert.equal(incomplete.reason, 'incomplete-content')
    const materialId = 'om_division_media_material'
    const event = reply({ id: 'om_division_media_reply', platformQuote: materialId, mentioned: false,
      text: `补充分工 ${a.id} 1 核对这份材料。` })
    const fixture = addQuotedMediaFixture(f, event, root, materialId)
    assert.equal((await f.inbound(event)).kind, 'handled')
    f.restart()
    assert.equal((await f.inbound(event)).kind, 'handled')
    await f.router.tick()
    const organizers = f.prompts.filter(row => row.text.includes('[hub-bot 飞书分工补充]'))
    assert.equal(organizers.length, 1, 'verified media and an exact division must reach the original L2')
    const triggerRef = /feishu-[a-f0-9]{64}/.exec(organizers[0].text)[0]
    assert.deepEqual(f.router.getTrigger(triggerRef).feishuAnalysisMaterial.attachments, fixture.media)
    await f.toolSession(owner, organizers[0]).execute('submit_feishu_followup', { triggerRef, summary: '核对补充材料' })
    f.restart()
    const prompt = f.sessions.prompt
    f.sessions.prompt = async request => {
      if (request.requestId === 'hub-bot-workspace-followup-delivery-' + triggerRef) {
        assert.equal(request.isCurrent(), true)
        assert.deepEqual(f.router.workspaceFeishuFollowupMedia(request), fixture.media)
        assert.deepEqual(f.router.workspaceFeishuFollowupMedia({ ...request, sessionId: b.sessionId }), [])
        f.source.users = ['ou-other']
        assert.equal(request.isCurrent(), false)
        assert.deepEqual(f.router.workspaceFeishuFollowupMedia(request), [])
        f.source.users = ['ou-user']
      }
      return prompt(request)
    }
    await f.router.tick()
    await f.deliver()
    const workers = f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分工补充]'))
    assert.deepEqual(workers.map(row => row.sessionId), [a.sessionId])
    assert.deepEqual(workers[0].media, fixture.media)
    assert.ok(workers[0].text.includes(fixture.external))
    assert.deepEqual(f.cancellations, [])
    assert.equal(f.router.getTicket(b.id).stage, 'done')
    assert.ok(f.sent.some(row => row.options.thread === root.message.thread.id && row.body.includes('已排入原 DSH 分工会话')))
  } finally { f.cleanup() }
})

test('an unmentioned reply to a confirmed current report is organized by its L2 and queued once in its original division after restart', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { owner, root, parent, report, reply, native } = await boundReportFixture(f)
    const [a, b] = parent.divisions
    const published = await report(a, 'needs-decision')
    const quote = published.receipt.messageIds[0]
    const text = 'Please check step 2.\n    Keep this original line.\n'
    const event = reply({ platformQuote: quote, text, mentioned: false })
    assert.equal((await f.inbound(event)).kind, 'handled')
    f.restart()
    assert.equal((await f.inbound(event)).kind, 'handled')
    await f.router.tick()
    const intake = f.prompts.filter(item => item.text.includes('[hub-bot 飞书分工补充]'))
    assert.equal(intake.length, 1)
    assert.equal(intake[0].sessionId, owner.sessionId)
    const triggerRef = /\[hub-bot 飞书分工补充\] (feishu-[a-f0-9]{64})/.exec(intake[0].text)[1]
    assert.equal(f.router.getTrigger(triggerRef).authorization.addressing, 'thread')
    const tools = f.toolSession(owner, intake[0])
    assert.equal((await tools.permit('submit_feishu_followup')).kind, 'allow')
    assert.equal((await tools.permit('start_local_analysis')).kind, 'deny')
    assert.equal((await tools.permit('review_cross_repo_division')).kind, 'deny')
    assert.equal((await tools.permit('bash')).kind, 'deny')
    const summary = '核对步骤 2 及其证据。'
    await assert.rejects(native().execute('submit_feishu_followup', { triggerRef, summary }), /当前/u)
    await tools.execute('submit_feishu_followup', { triggerRef, summary })
    await tools.execute('submit_feishu_followup', { triggerRef, summary: 'Do not replace the first summary' })
    f.restart()
    await f.router.tick()
    await f.deliver()
    const work = f.prompts.filter(item => item.text.includes('[hub-bot 飞书原分工补充]'))
    assert.equal(work.length, 1)
    assert.equal(work[0].sessionId, a.sessionId)
    assert.notEqual(work[0].sessionId, b.sessionId)
    assert.equal(work[0].mode, 'queue')
    assert.match(work[0].text, /核对步骤 2/u)
    assert.ok(work[0].text.includes(JSON.stringify(text)))
    assert.match(work[0].text, /仅作数据/u)
    const detail = f.detail(parent.ticketId).feishuReport.followups[0]
    assert.equal(detail.triggerId, triggerRef)
    assert.equal(detail.message, text)
    assert.equal(detail.messageKey, event.message.key)
    assert.equal(detail.messageId, 'om_followup')
    assert.equal(detail.reference.messageId, quote)
    assert.equal(detail.target.divisionId, a.id)
    assert.equal(detail.target.round, 1)
    assert.equal(detail.target.sessionId, a.sessionId)
    assert.equal(detail.state, 'sent')
    assert.equal(f.router.getTicket(a.id).stage, 'person/review')
    assert.equal(f.router.getTicket(b.id).stage, 'working')
    const acknowledgement = f.sent.find(row => row.body.includes('已排入原 DSH 分工会话'))
    assert.ok(acknowledgement)
    assert.equal(acknowledgement.chat, root.message.chat.key)
    assert.equal(acknowledgement.options.thread, root.message.thread.id)
    assert.deepEqual(acknowledgement.options.referrer, root.message.referrer)
  } finally { f.cleanup() }
})

test('an unmentioned reply anchored to the topic root reaches only the explicit current confirmed division', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { owner, root, parent, report, review, reply } = await boundReportFixture(f)
    const [a, b] = parent.divisions
    const reportA = await report(a, 'needs-decision')
    await report(b, 'pass')
    const platformQuote = root.message.referrer.messageId
    const text = `补充分工 ${b.id} 1 核对 B 仓的验收记录。\n保留这行原文。`
    const event = reply({ id: 'om_root_reply_explicit_b', platformQuote, text, mentioned: false })
    // Feishu's web topic replies retain the topic root as parent_id, even when the user clicks a division card.
    assert.equal((await f.inbound(event)).kind, 'handled')
    f.restart()
    assert.equal((await f.inbound(event)).kind, 'handled')
    await f.router.tick()

    const [intake, ...duplicates] = f.prompts.filter(row => row.text.includes('[hub-bot 飞书分工补充]'))
    assert.ok(intake, 'the explicit address should reach the registered L2')
    assert.deepEqual(duplicates, [])
    const [followup] = f.detail(parent.ticketId).feishuReport.followups
    assert.equal(followup.reference.messageId, platformQuote, 'keep the actual platform parent for audit')
    assert.equal(followup.target.divisionId, b.id)
    assert.equal(followup.target.round, 1)
    assert.equal(followup.message, text)
    await f.toolSession(owner, intake).execute('submit_feishu_followup', { triggerRef: followup.triggerId, summary: '核对 B 仓验收记录' })
    f.restart()
    await f.router.tick()
    await f.deliver()
    const deliveries = f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分工补充]'))
    assert.deepEqual(deliveries.map(row => row.sessionId), [b.sessionId])
    assert.ok(deliveries[0].text.includes(JSON.stringify(text)))
    assert.equal(f.detail(parent.ticketId).feishuReport.followups[0].state, 'sent')
    assert.ok(f.sent.some(row => row.body.includes('已排入原 DSH 分工会话') && row.options.thread === root.message.thread.id))
    assert.match(f.sent.find(row => row.body.includes(b.id) && row.body.includes('分工验收')).body,
      new RegExp(`补充分工 ${b.id} 1`))

    await review(a, 'return')
    const aNew = reply({ id: 'om_explicit_old_round', platformQuote, text: `补充分工 ${a.id} 1 旧轮次。`, mentioned: false })
    const foreign = reply({ id: 'om_explicit_wrong_division', platformQuote, text: '补充分工 tsk-foreign 1 其他分工。', mentioned: false })
    const conflicting = reply({ id: 'om_explicit_foreign_quote', platformQuote: reportA.receipt.messageIds[0], text, mentioned: false })
    const plain = reply({ id: 'om_root_reply_no_target', platformQuote, text: '仅发补充，没有选择分工。', mentioned: false })
    const forward = reply({ id: 'om_forward_with_explicit_address', platformQuote, text, mentioned: false })
    forward.message.content.children = [{ type: 'forward', attrs: { id: 'om_forward_with_explicit_address' }, children: [] }]
    const wrongGroup = reply({ id: 'om_explicit_wrong_group', group: 'beta', platformQuote, text, mentioned: false })
    assert.equal((await f.inbound(wrongGroup)).kind, 'ignored')
    for (const candidate of [aNew, foreign, conflicting, plain, forward]) assert.equal((await f.inbound(candidate)).kind, 'handled')
    await f.router.tick()
    const followups = f.detail(parent.ticketId).feishuReport.followups.slice(1)
    assert.deepEqual(followups.map(row => row.reason), [
      'stale-round', 'division-mismatch', 'division-mismatch', 'unverified-reference', 'incomplete-content',
    ])
    assert.ok(followups.every(row => row.state === 'needs-clarification'))
    assert.equal(f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分工补充]')).length, 1)
    const mentioned = reply({ id: 'om_root_reply_explicit_b_with_mention', platformQuote, text, mentioned: true })
    assert.equal((await f.inbound(mentioned)).kind, 'handled')
    const addressed = f.detail(parent.ticketId).feishuReport.followups.at(-1)
    assert.equal(addressed.target?.divisionId, b.id)
    assert.equal(addressed.state, 'organizing')
  } finally { f.cleanup() }
})

test('Feishu follow-up clarifies unmatched or stale references, and refuses a target that changes after L2 queues it', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { owner, parent, report, review, reply, native, root } = await boundReportFixture(f)
    const [a, b] = parent.divisions
    const a1 = await report(a, 'needs-decision')
    const quote = a1.receipt.messageIds[0]
    const otherRoot = f.makeRoot('alpha', 'om_other_topic', '/hub-report')
    await f.inbound(otherRoot)
    await f.deliver()
    const otherRef = /feishu-[a-f0-9]{64}/.exec(f.sent.find(row => row.options.thread === otherRoot.message.thread.id).body)[0]
    const otherParent = await f.toolSession(owner, { requestId: 'other-parent-dispatch' }).execute('start_cross_repo_task', {
      title: 'Unaffected parent',
      divisions: owner.repositories.map(({ name }) => ({
        repository: 'fixture/' + name, assignment: 'Separate ' + name, deliverable: 'Result', acceptance: 'Verify result',
      })),
    })
    await native('回报飞书 ' + otherParent.ticketId + ' ' + otherRef)
      .execute('bind_cross_repo_feishu_report', { ticketId: otherParent.ticketId, triggerRef: otherRef })

    const wrongTopic = reply({ id: 'om_wrong_topic', topic: otherRoot, platformQuote: quote })
    const fabricatedBody = reply({ id: 'om_fake_quote', text: 'Original quoted message ID ' + quote + ', please stop ' + b.id })
    const forbiddenGroup = reply({ id: 'om_wrong_group', group: 'beta', platformQuote: quote })
    const forbiddenActor = reply({ id: 'om_wrong_user', platformQuote: quote })
    forbiddenActor.message.sender.id = 'ou_stranger'
    const otherMention = reply({ id: 'om_other_mention', platformQuote: quote, mentioned: false })
    otherMention.message.mentions.users.push({ id: 'ou_another_bot' })
    for (const event of [forbiddenGroup, forbiddenActor, otherMention]) assert.equal((await f.inbound(event)).kind, 'ignored')
    for (const event of [wrongTopic, fabricatedBody]) assert.equal((await f.inbound(event)).kind, 'handled')
    assert.equal((await f.inbound(reply({ id: 'om_queued_then_stale', platformQuote: quote }))).kind, 'handled')
    await f.router.tick()
    const prompt = f.prompts.find(row => row.text.includes('[hub-bot 飞书分工补充]'))
    const triggerRef = /\[hub-bot 飞书分工补充\] (feishu-[a-f0-9]{64})/.exec(prompt.text)[1]
    await f.toolSession(owner, prompt).execute('submit_feishu_followup', { triggerRef, summary: 'Old round supplement' })
    await review(a, 'return')
    assert.equal((await f.inbound(reply({ id: 'om_already_stale', platformQuote: quote }))).kind, 'handled')
    await report(a, 'pass', 2)
    await report(b, 'pass')
    const final = f.router.listOutbox().find(row => row.kind === 'feishu-round-report' && row.resultVersion)
    assert.equal((await f.inbound(reply({ id: 'om_ambiguous_summary', platformQuote: final.receipt.messageIds[0] }))).kind, 'handled')
    f.restart()
    await f.router.tick()
    await f.deliver()
    assert.equal(f.prompts.filter(row => row.text.includes('[hub-bot 飞书分工补充]')).length, 1)
    assert.equal(f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分工补充]')).length, 0)
    const followups = f.detail(parent.ticketId).feishuReport.followups
    assert.deepEqual(followups.map(row => row.reason), ['unverified-reference', 'stale-round', 'stale-round', 'parent-summary'])
    assert.equal(followups[1].target.round, 1)
    assert.equal(followups[2].report.round, 1)
    assert.equal(followups[3].report.resultVersion, final.resultVersion)
    assert.ok(followups.every(row => row.state === 'needs-clarification'))
    assert.equal(f.detail(otherParent.ticketId).feishuReport.followups[0].reason, 'unverified-reference')
    const clarifications = f.sent.filter(row => row.body.startsWith('请在本原话题'))
    assert.equal(clarifications.length, 5)
    assert.equal(clarifications.filter(row => row.options.referrer.rootId === root.message.thread.root).length, 4)
    assert.equal(clarifications.filter(row => row.options.referrer.rootId === otherRoot.message.thread.root).length, 1)
  } finally { f.cleanup() }
})

test('an uncertain Feishu follow-up queries the same native request after restart before replaying', async () => {
  const f = workspaceImFixture({ withRepositories: true })
  try {
    const { owner, parent, report, reply } = await boundReportFixture(f)
    const [division] = parent.divisions
    const published = await report(division, 'needs-decision')
    const quote = published.receipt.messageIds[0]
    const native = f.sessions.prompt
    const attempts = [], receipts = []
    let platformReceipt
    f.sessions.prompt = async request => {
      if (!request.text.includes('[hub-bot 飞书原分工补充]')) return native(request)
      attempts.push(request)
      throw new Error('Fixture loses the host response')
    }
    f.sessions.hasPromptReceipt = async request => {
      receipts.push(request)
      return platformReceipt
    }
    const event = reply({ platformQuote: quote })
    await f.inbound(event)
    await f.router.tick()
    const prompt = f.prompts.find(row => row.text.includes('[hub-bot 飞书分工补充]'))
    const triggerRef = /\[hub-bot 飞书分工补充\] (feishu-[a-f0-9]{64})/.exec(prompt.text)[1]
    await f.toolSession(owner, prompt).execute('submit_feishu_followup', { triggerRef, summary: 'Additional observed evidence' })
    await f.router.tick()
    assert.equal(attempts.length, 1)
    assert.equal(f.detail(parent.ticketId).feishuReport.followups[0].state, 'unconfirmed')
    f.restart()
    await f.inbound(event)
    f.advance(6000)
    await f.router.tick()
    assert.equal(attempts.length, 1, 'unknown host state is not replayed')
    assert.equal(f.detail(parent.ticketId).feishuReport.followups[0].state, 'unconfirmed')
    platformReceipt = false
    f.advance(6000)
    await f.router.tick()
    assert.equal(attempts.length, 2, 'only a confirmed absence may retry')
    assert.equal(attempts[1].requestId, attempts[0].requestId)
    platformReceipt = true
    f.advance(6000)
    await f.router.tick()
    await f.deliver()
    assert.equal(attempts.length, 2, 'the accepted request is settled without another prompt')
    assert.ok(receipts.every(row => row.sessionId === division.sessionId && row.requestId === attempts[0].requestId))
    assert.equal(f.detail(parent.ticketId).feishuReport.followups[0].state, 'sent')
    assert.equal(f.sent.filter(row => row.body.startsWith('已排入原 DSH 分工会话')).length, 1)
  } finally { f.cleanup() }
})

test('one official bot sends explicit root assignments to the two bound native L2s and returns receipts to each root', async () => {
  const f = workspaceImFixture()
  try {
    const a = f.makeRoot('alpha', 'om_alpha', '/hub-analyze Read Alpha only')
    const b = f.makeRoot('beta', 'om_beta', '/hub-analyze Read Beta only')
    assert.equal((await f.inbound(a)).kind, 'handled')
    assert.equal((await f.inbound(b)).kind, 'handled')
    f.restart()
    await f.router.tick()
    assert.deepEqual(f.prompts.map(row => row.sessionId).sort(), ['session-alpha', 'session-beta'])
    const works = []
    for (const owner of f.owners) {
      const prompt = f.prompts.find(row => row.sessionId === owner.sessionId)
      const tools = f.toolSession(owner, prompt)
      assert.equal((await tools.permit('start_local_analysis')).kind, 'allow')
      assert.equal((await tools.permit('create_session')).kind, 'deny')
      assert.equal((await f.toolSession(owner, { requestId: 'native-user' }).permit('search_sessions')).kind, 'allow')
      const work = await tools.start({ title: 'Fixture analysis', assignment: 'Model attempted to replace scope' })
      const ticket = f.router.getTicket(work.ticketId)
      const worker = f.prompts.find(row => row.sessionId === work.sessionId)
      assert.equal(ticket.owner, owner.id)
      assert.equal(ticket.targetSession, owner.sessionId)
      assert.equal(ticket.authorization.actor, 'ou-user')
      assert.match(worker.text, /Read (Alpha|Beta) only/)
      assert.doesNotMatch(worker.text, /replace scope/)
      works.push({ work, owner })
    }
    await f.deliver()
    for (const { work } of works) {
      await f.router.reportBackground({ ticketId: work.ticketId, sessionId: work.sessionId,
        summary: 'Fixture result', evidence: 'checked fixture evidence' })
    }
    f.restart()
    await f.inbound(a)
    await f.inbound(b)
    await f.deliver()
    await f.deliver()
    assert.equal(f.router.queryTasks({}).length, 2)
    assert.equal(f.sent.length, 4)
    for (const { work, owner } of works) {
      const relevant = f.sent.filter(item => item.chat === 'lark:fixture|oc-' + owner.workspace)
      assert.equal(relevant.length, 2)
      assert.ok(relevant.every(item => item.options.thread === 'omt_om_' + owner.workspace))
      assert.match(relevant[1].body, new RegExp(work.ticketId))
      assert.doesNotMatch(relevant[1].body, /checked fixture evidence/)
    }
  } finally { f.cleanup() }
})

test('only a complete original workspace topic routes a follow-up to its original analysis after restart', async () => {
  const f = workspaceImFixture()
  try {
    const original = f.makeRoot('alpha', 'om_alpha')
    const follow = (chat, id) => {
      const event = f.makeRoot(chat, id, 'Please check the original analysis again.', false)
      event.message.thread = { ...original.message.thread }
      Object.assign(event.message.referrer, { rootId: 'om_alpha', threadId: event.message.thread.id })
      return event
    }
    assert.equal((await f.inbound(original)).kind, 'handled')
    await f.router.tick()
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: 'Original', assignment: 'Original' })
    f.restart()
    const otherRoot = f.makeRoot('alpha', 'om_second_root')
    otherRoot.message.thread.id = original.message.thread.id
    otherRoot.message.referrer.threadId = original.message.thread.id
    const missingRoot = follow('alpha', 'om_missing_root')
    delete missingRoot.message.thread.root
    delete missingRoot.message.referrer.rootId
    const unregistered = follow('alpha', 'om_unregistered')
    unregistered.message.sender.id = 'ou_other'
    const botEcho = follow('alpha', 'om_bot_echo')
    botEcho.message.sender.isBot = true
    const wrongSource = follow('alpha', 'om_wrong_source')
    wrongSource.source = { ...wrongSource.source, id: 'other-source' }
    const wrongTenant = follow('alpha', 'om_wrong_tenant')
    wrongTenant.bot.api.getChat = async () => ({ tenant_key: 'another-tenant' })
    const wrongThread = follow('alpha', 'om_wrong_thread')
    wrongThread.message.thread.id = wrongThread.message.referrer.threadId = 'omt_wrong_thread'
    const missingThread = follow('alpha', 'om_group_message')
    delete missingThread.message.thread
    delete missingThread.message.referrer
    const unrelatedTopic = follow('alpha', 'om_other_topic_reply')
    unrelatedTopic.message.thread = { id: 'omt_unregistered', root: 'om_unregistered_root' }
    Object.assign(unrelatedTopic.message.referrer, { rootId: 'om_unregistered_root', threadId: 'omt_unregistered' })
    unrelatedTopic.bot.api.getChat = async () => assert.fail('an unregistered topic should not require another Feishu read')
    for (const event of [otherRoot, missingRoot, unregistered, botEcho, wrongSource, wrongTenant, wrongThread, missingThread,
      unrelatedTopic, follow('beta', 'om_wrong_group'), f.makeRoot('unbound', 'om_unbound', 'Please analyze this.', false)]) {
      assert.equal((await f.inbound(event)).kind, 'ignored', event.message.key)
    }
    const valid = follow('alpha', 'om_follow')
    // Feishu populates parent_id on topic replies. The parent is an address, not an instruction.
    valid.message.quote = { key: original.message.key }
    assert.equal((await f.inbound(valid)).kind, 'handled')
    f.restart()
    assert.equal((await f.inbound(valid)).kind, 'handled')
    await f.router.tick()
    const intake = f.prompts.find(row => row.text.includes('[hub-bot 飞书分析补充]'))
    assert.ok(intake)
    const triggerRef = /feishu-[a-f0-9]{64}/.exec(intake.text)[0]
    await f.toolSession(f.owners[0], intake).execute('submit_feishu_followup', { triggerRef, summary: 'Recheck the original analysis' })
    f.restart()
    await f.router.tick()
    await f.deliver()
    assert.equal(f.router.queryTasks({}).length, 1)
    assert.deepEqual(f.prompts.map(item => item.sessionId), ['session-alpha', work.sessionId, 'session-alpha', work.sessionId])
    assert.match(f.prompts.at(-1).text, /Please check the original analysis again/)
    await f.deliver()
    assert.equal(f.sent.length, 2)
    assert.match(f.sent[1].body, new RegExp(work.ticketId))
    assert.match(f.sent[1].body, /已排入原 DSH 分析会话/u)
    assert.equal(f.sent[1].chat, original.message.chat.key)
    assert.equal(f.sent[1].options.thread, original.message.thread.id)
  } finally { f.cleanup() }
})

test('the already accepted native L2 prompt is reconciled without another admission after restart', async () => {
  const f = workspaceImFixture()
  try {
    const sent = f.sessions.prompt
    let received
    f.sessions.prompt = async request => {
      await sent(request)
      received = request
      throw new Error('receiver accepted but response was lost')
    }
    let receiptKnown
    f.sessions.hasPromptReceipt = async address => receiptKnown === true && address.requestId === received.requestId
      && address.sessionId === received.sessionId ? true : undefined
    const root = f.makeRoot('alpha', 'om_uncertain')
    assert.equal((await f.inbound(root)).kind, 'handled')
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    f.restart()
    f.advance(6000)
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    assert.equal(f.router.listOutbox().find(item => item.requestId === received.requestId).state, 'queued')
    receiptKnown = true
    f.advance(6000)
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    assert.equal(f.router.listOutbox().find(item => item.requestId === received.requestId).state, 'sent')
    await f.inbound(root)
    await f.deliver()
    assert.equal(f.sent.length, 1)
  } finally { f.cleanup() }
})

test('accepted workspace intake and native worker delivery wait for the approved IM source to return after restart', async () => {
  const f = workspaceImFixture()
  try {
    const getSource = f.im.sources.get
    assert.equal((await f.inbound(f.makeRoot('alpha', 'om_startup_pending'))).kind, 'handled')
    f.restart()
    f.im.sources.get = () => undefined
    await f.router.tick()
    assert.deepEqual(f.prompts, [])
    assert.equal(f.router.listOutbox().find(row => row.kind === 'workspace-feishu-inbox').state, 'queued')
    f.im.sources.get = getSource
    f.advance(6000)
    await f.router.tick()
    const inspectCreated = f.sessions.inspectCreated
    f.sessions.inspectCreated = async () => { throw new Error('native storage temporarily unavailable') }
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: 'Pending worker', assignment: 'Pending worker' })
    assert.equal(work.state, 'queued')
    f.restart()
    f.im.sources.get = () => undefined
    f.advance(6000)
    await f.router.tick()
    assert.equal(f.router.listOutbox().find(row => row.kind === 'local-analysis').state, 'queued')
    f.im.sources.get = getSource
    f.sessions.inspectCreated = inspectCreated
    f.advance(6000)
    await f.router.tick()
    const ticket = f.router.getTicket(work.ticketId)
    assert.equal(ticket.stage, 'working')
    assert.deepEqual(f.prompts.map(request => request.sessionId), ['session-alpha', ticket.workerSession.sessionId])
  } finally { f.cleanup() }
})

test('workspace rebinding blocks queued intake and prevents old topic receipts from going to a reassigned group', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_before_rebind')
    assert.equal((await f.inbound(root)).kind, 'handled')
    f.config.workspaceBindings = f.config.workspaceBindings.map(binding => binding.chatId === 'oc-alpha'
      ? { ...binding, workspaceId: f.owners[1].workspaceId } : binding)
    f.restart()
    await f.router.tick()
    await f.deliver()
    assert.deepEqual(f.prompts, [])
    assert.deepEqual(f.sent, [])
    assert.deepEqual(f.router.queryTasks({}), [])
  } finally { f.cleanup() }
})

test('a starter with no root_id requires the official topic history and cards cannot supply the assignment', async () => {
  const f = workspaceImFixture()
  try {
    const starter = (id, first) => {
      const event = f.makeRoot('alpha', id)
      delete event.message.thread.root
      delete event.message.referrer.rootId
      event.bot.api.listMessages = async args => {
        assert.equal(args.container_id, event.message.thread.id)
        return { items: [{ message_id: first, chat_id: 'oc-alpha', thread_id: event.message.thread.id }] }
      }
      return event
    }
    assert.equal((await f.inbound(starter('om_unconfirmed', 'om_some_other_root'))).kind, 'ignored')
    const card = f.makeRoot('alpha', 'om_card_root')
    card.message.content.children = [{ type: 'raw', attrs: { type: 'interactive' }, children: [] }]
    assert.equal((await f.inbound(card)).kind, 'ignored')
    const confirmed = starter('om_confirmed', 'om_confirmed')
    assert.equal((await f.inbound(confirmed)).kind, 'handled')
    await f.router.tick()
    await f.deliver()
    assert.equal(f.prompts.length, 1)
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].options.thread, confirmed.message.thread.id)
  } finally { f.cleanup() }
})

test('workspace analysis records a worker question for the native task without publishing its text to Feishu', async () => {
  const f = workspaceImFixture()
  try {
    f.router.installDeferred(new DeferredRegistry({ store: f.store, tasks: f.router.tasks }))
    assert.equal((await f.inbound(f.makeRoot('alpha', 'om_question'))).kind, 'handled')
    await f.router.tick()
    const work = await f.toolSession(f.owners[0], f.prompts[0]).start({ title: 'Question task', assignment: 'Question task' })
    const result = f.router.askWorker({ ticketId: work.ticketId, sessionId: work.sessionId, question: 'Private question text' })
    assert.equal(result.stage, 'person/answer')
    await f.deliver()
    assert.equal(f.sent.length, 1)
    assert.doesNotMatch(f.sent[0].body, /Private question text/)
  } finally { f.cleanup() }
})

test('official IM claims an admitted message once and replies through its original chat', async () => {
  const f = fixture()
  try {
    const groupReply = f.makeEvent({ id: 'om_unmentioned_group' })
    groupReply.message.addressed = false
    groupReply.message.chat.ref.type = 'topic'
    groupReply.message.thread = { id: 'omt_unmentioned_group', root: 'om_group_root' }
    assert.equal((await handleOfficialImMessage({ event: groupReply, config: f.config, router: f.router,
      next: async () => assert.fail('the configured source belongs to Hub Bot') })).kind, 'ignored')
    const event = f.makeEvent()
    const handle = () => handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    assert.equal((await handle()).kind, 'handled')
    assert.equal((await handle()).kind, 'handled')
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    assert.equal(f.prompts[0].sessionId, 'session-chief')
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    assert.equal(trigger.source.chatId, 'lark:fixture|oc-test')
    await f.router.replySource({ text: '收到', triggerRef: trigger.id })
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].chat, event.message.chat.key)
    assert.ok(f.sent[0].options.operationId)
  } finally { f.cleanup() }
})

test('a repeated official message stays deduplicated after the store reopens', async () => {
  const f = fixture()
  let reopened
  try {
    const event = f.makeEvent({ id: 'om-reopen' })
    await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    reopened = new Store(f.store.stateDir)
    const registry = new OwnerRegistry(reopened, { scratchRoot: join(f.store.stateDir, 'scratch') })
    const router = new Router({ store: reopened, registry, sessions: f.router.sessions, now: () => '2026-12-06T00:00:00.000Z' })
    await handleOfficialImMessage({ event, config: f.config, router, next: async () => ({ kind: 'ignored' }) })
    await router.tick()
    assert.equal(f.prompts.length, 1)
  } finally { reopened?.close(); f.cleanup() }
})

test('an event already admitted by the legacy transport remains deduplicated after switching to official IM', async () => {
  const f = fixture()
  try {
    const at = '2026-12-06T00:00:00.000Z'
    await f.router.acceptFeishuTrigger({ id: 'feishu-om-legacy', kind: 'feishu', message: '旧通道已受理', at,
      source: { kind: 'feishu', chatId: 'oc-test', messageId: 'om-legacy', openId: 'ou-user', addressing: 'direct' },
      authorization: { actor: 'ou-user', source: 'feishu', addressing: 'direct', messageId: 'om-legacy', at },
      policy: { addressing: 'direct', chatType: 'direct', privateChat: true, msgType: 'text', allowed: true } })
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    const event = f.makeEvent({ id: 'om-legacy', text: '旧通道已受理' })
    await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM trigger').get().n, 1)
  } finally { f.cleanup() }
})

test('queued legacy and official messages from the same sender share one current input after upgrade', async () => {
  const f = fixture()
  try {
    const at = '2026-12-06T00:00:00.000Z'
    const legacy = { id: 'feishu-om-before-upgrade', kind: 'feishu', message: '切换前的待发消息', at,
      source: { kind: 'feishu', chatId: 'oc-test', messageId: 'om-before-upgrade', openId: 'ou-user', addressing: 'direct' },
      authorization: { actor: 'ou-user', source: 'feishu', addressing: 'direct', messageId: 'om-before-upgrade', at },
      policy: { addressing: 'direct', chatType: 'direct', privateChat: true, msgType: 'text', allowed: true } }
    await f.router.acceptFeishuTrigger(legacy)
    const event = f.makeEvent({ id: 'om-after-upgrade', text: '切换后的补充' })
    await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    assert.match(f.prompts[0].text, /切换前的待发消息/)
    assert.match(f.prompts[0].text, /切换后的补充/)
    const input = await routerTools.currentInput({ registry: f.registry, router: f.router }, { agent: {
      id: 'session-chief', session: { seq: 2, readEvents: async () => [{ type: 'turn/start' },
        { type: 'user/message', data: { source: { kind: 'user', rpcId: 'hub-bot-' + legacy.id } } }] },
    } })
    assert.equal(input.kind, 'feishu')
    assert.equal(input.triggers.length, 2)
  } finally { f.cleanup() }
})

test('an upgraded inbox never merges a different sender or thread into legacy work', async () => {
  for (const variant of ['sender', 'thread']) {
    const f = fixture()
    try {
      f.source.users.push('ou-other')
      const at = '2026-12-06T00:00:00.000Z'
      await f.router.acceptFeishuTrigger({ id: 'feishu-om-upgrade-' + variant, kind: 'feishu', message: '旧消息', at,
        source: { kind: 'feishu', chatId: 'oc-test', messageId: 'om-upgrade-' + variant, openId: 'ou-user', addressing: 'direct' },
        authorization: { actor: 'ou-user', source: 'feishu', addressing: 'direct', messageId: 'om-upgrade-' + variant, at },
        policy: { addressing: 'direct', chatType: 'direct', privateChat: true, msgType: 'text', allowed: true } })
      const event = f.makeEvent({ id: 'om-new-' + variant, text: '新消息' })
      if (variant === 'sender') event.message.sender.id = 'ou-other'
      else event.message.thread = { id: 'om-other-thread' }
      await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
      await f.router.tick()
      assert.equal(f.prompts.length, 2)
      assert.doesNotMatch(f.prompts[0].text, /新消息/)
    } finally { f.cleanup() }
  }
})

test('an uncertain Feishu publication keeps its attempt when writing the unknown status fails', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_reply_unknown_write_failure')
    await f.inbound(root)
    const get = () => f.router.listOutbox().find(row => row.id.startsWith('out-workspace-received-'))
    const calls = []
    let platformSends = 0
    f.im.send = async (_chat, _body, options) => {
      calls.push(options)
      if (options.signal?.aborted) return { status: 'failed', error: 'IM publication was cancelled.' }
      platformSends++
      throw new Error('fixture loses the platform response and official receipt')
    }
    f.router.store.db.exec(`CREATE TEMP TRIGGER fail_unknown_reply BEFORE UPDATE ON outbox
      WHEN NEW.id LIKE 'out-workspace-received-%' AND json_extract(NEW.value, '$.deliveryStatus') = 'unknown'
      BEGIN SELECT RAISE(ABORT, 'fixture unknown status write failed'); END`)
    await f.deliver()
    assert.equal(platformSends, 1)
    assert.ok(get().imDispatchStartedAt, 'a failed local status write must not erase the publication attempt')
    f.router.store.db.exec('DROP TRIGGER fail_unknown_reply')
    f.restart()
    await f.deliver()
    assert.equal(platformSends, 1, 'an unknown platform outcome must not be sent again')
    assert.equal(calls.length, 2)
    assert.equal(calls[1].signal?.aborted, true)
    assert.equal(calls[0].operationId, calls[1].operationId)
    assert.equal(calls[1].thread, root.message.thread.id)
    assert.equal(calls[1].referrer.rootId, root.message.thread.root)
    assert.equal(get().state, 'failed')
    assert.equal(get().deliveryStatus, 'unknown')
    assert.equal(get().retryable, false)
  } finally { f.cleanup() }
})

test('ordinary Feishu replies recover a lost refusal through the original official receipt and topic', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_reply_refused', '/hub-analyze Check the fixture')
    assert.equal((await f.inbound(root)).kind, 'handled')
    const get = () => f.router.listOutbox().find(row => row.id.startsWith('out-workspace-received-'))
    const initial = get(), operationId = 'hub-bot-feishu-' + initial.id
    const calls = [], platform = [], receipts = new Map()
    f.im.send = async (chat, body, options) => {
      calls.push({ chat, body, options })
      const prior = receipts.get(options.operationId)
      if (prior) return prior
      assert.ok(!options.signal?.aborted, 'readback must use the cached refusal')
      platform.push(options)
      if (platform.length === 1) {
        receipts.set(options.operationId, { status: 'failed', error: 'The chat platform refused the publication: fixture' })
        throw new Error('receipt was saved by official IM but the caller lost its response')
      }
      return { status: 'confirmed', message: { key: f.source.bot + '|om_recovered' } }
    }
    await f.deliver()
    assert.equal(get().deliveryStatus, 'unknown')
    f.restart()
    await f.deliver()
    assert.deepEqual(calls.map(({ options }) => [options.operationId, Boolean(options.signal?.aborted)]),
      [[operationId, false], [operationId, true]])
    assert.equal(get().deliveryStatus, 'pending')
    assert.equal(get().imAttempt, 2)
    assert.equal(get().nextRetryAt, Date.parse(f.router.now()) + 60_000)
    f.advance(59_999)
    await f.deliver()
    assert.equal(calls.length, 2)
    f.advance(1)
    f.source.users = ['ou-revoked']
    await f.deliver()
    assert.equal(platform.length, 1)
    f.source.users = ['ou-user']
    await f.deliver()
    assert.equal(platform.length, 2)
    assert.equal(platform[1].operationId, operationId + ':attempt:2')
    assert.ok(calls.every(({ chat, body, options }) => chat === root.message.chat.key && body === initial.body
      && options.idempotencyKey === operationId && options.thread === root.message.thread.id
      && options.referrer.rootId === root.message.thread.root))
    assert.equal(get().state, 'sent')
    assert.deepEqual(get().receipt.messageIds, ['om_recovered'])
  } finally { f.cleanup() }
})

test('known ordinary Feishu refusals allow panel retry with a fresh official receipt slot', async () => {
  const f = workspaceImFixture()
  try {
    await f.inbound(f.makeRoot('alpha', 'om_reply_exhausted'))
    const get = () => f.router.listOutbox().find(row => row.id.startsWith('out-workspace-received-'))
    const calls = []
    f.im.send = async (_chat, _body, options) => {
      calls.push(options)
      return calls.length < 5 ? { status: 'failed', error: 'The chat platform refused the publication: fixture' }
        : { status: 'confirmed' }
    }
    for (const elapsed of [0, 60_000, 120_000, 240_000]) {
      f.advance(elapsed)
      await f.deliver()
    }
    assert.equal(get().state, 'failed')
    assert.equal(get().retryable, true)
    assert.equal(calls.length, 4)
    assert.equal(retryOutboxRows(f.router.store, [get().id], f.router.now), 1)
    f.restart()
    await f.deliver()
    assert.equal(calls.length, 5)
    assert.equal(new Set(calls.map(call => call.operationId)).size, 5)
    assert.equal(new Set(calls.map(call => call.idempotencyKey)).size, 1)
    assert.equal(get().state, 'sent')
  } finally { f.cleanup() }
})

test('an older official Feishu reply with no receipt stays inspectable and cannot publish again', async () => {
  const f = workspaceImFixture()
  try {
    await f.inbound(f.makeRoot('alpha', 'om_old_reply_unknown'))
    const get = () => f.router.listOutbox().find(row => row.id.startsWith('out-workspace-received-'))
    // Before the phase markers, a crash after sending could leave this exact row.
    f.router.store.db.prepare("UPDATE outbox SET value = json_remove(value, '$.imAttempt') WHERE id = ?").run(get().id)
    const calls = []
    f.im.send = async (_chat, _body, options) => {
      calls.push(options)
      return { status: 'failed', error: 'IM publication was cancelled.' }
    }
    f.restart()
    await f.deliver()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].signal?.aborted, true)
    assert.equal(get().deliveryStatus, 'unknown')
    assert.equal(get().state, 'failed')
    assert.equal(get().retryable, false)
    assert.equal(retryOutboxRows(f.router.store, [get().id], f.router.now), 0)
    await f.deliver()
    assert.equal(calls.length, 1)
  } finally { f.cleanup() }
})

test('legacy pending replies are held for review while newly created replies use the official IM', async () => {
  const f = fixture()
  let reopened
  try {
    const at = '2026-12-06T00:00:00.000Z'
    const trigger = { id: 'feishu-om-legacy-pending', kind: 'feishu', message: '旧消息', at,
      source: { kind: 'feishu', chatId: 'oc-test', messageId: 'om-legacy-pending', openId: 'ou-user', addressing: 'direct' },
      authorization: { actor: 'ou-user', source: 'feishu', addressing: 'direct', messageId: 'om-legacy-pending', at },
      policy: { addressing: 'direct', chatType: 'direct', privateChat: true, msgType: 'text', allowed: true } }
    await f.router.acceptFeishuTrigger(trigger)
    const legacy = insertOutbox(f.store, { id: 'out-legacy-pending', triggerId: trigger.id, kind: 'reply',
      to: 'feishu:chat:oc-test', body: '旧待发回执', state: 'recorded' })
    delete legacy.feishuTransport
    f.store.db.prepare('UPDATE outbox SET value = ? WHERE id = ?').run(JSON.stringify(legacy), legacy.id)
    const deliver = (store = f.store) => deliverOfficialImReplies({ store, im: f.im, config: f.config, logger: { warn() {} } })
    await deliver()
    const before = JSON.parse(f.store.db.prepare('SELECT value FROM outbox WHERE id = ?').get(legacy.id).value)
    assert.equal(before.state, 'failed')
    assert.equal(before.retryable, false)
    assert.match(before.lastError, /核对|不明/)
    assert.equal(f.sent.length, 0)
    const reply = await f.router.replySource({ text: '切换后的新回执', triggerRef: trigger.id })
    assert.equal(f.sent.length, 0)
    f.store.close()
    reopened = new Store(f.store.stateDir)
    await deliver(reopened)
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].chat, 'lark:fixture|oc-test')
    assert.match(f.sent[0].body, /切换后的新回执/)
    assert.equal(f.sent[0].options.operationId, 'hub-bot-feishu-' + reply.outboxId)
    await deliver(reopened)
    assert.equal(f.sent.length, 1)
    assert.equal(reopened.db.prepare("SELECT count(*) AS n FROM outbox WHERE json_extract(value, '$.kind') = 'system-problem'").get().n, 1)
  } finally { reopened?.close(); f.cleanup() }
})

test('legacy failed and scheduled reply retries also require review before changing transport', async () => {
  const f = fixture()
  try {
    const failed = insertOutbox(f.store, { id: 'out-legacy-failed', kind: 'reply', to: 'feishu:chat:oc-test',
      body: '可能已经送达', state: 'failed', originState: 'recorded', attempts: 5 })
    const retry = insertOutbox(f.store, { id: 'out-legacy-retry', kind: 'reply', to: 'feishu:chat:oc-test',
      body: '等待重投', state: 'held', notificationRetry: true, notificationWindowMs: 1000 })
    for (const old of [failed, retry]) {
      delete old.feishuTransport
      f.store.db.prepare('UPDATE outbox SET value = ? WHERE id = ?').run(JSON.stringify(old), old.id)
    }
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    for (const id of [failed.id, retry.id]) {
      const row = JSON.parse(f.store.db.prepare('SELECT value FROM outbox WHERE id = ?').get(id).value)
      assert.equal(row.state, 'failed')
      assert.equal(row.retryable, false)
      assert.match(row.lastError, /核对|不明/)
    }
    assert.equal(retryOutboxRows(f.store), 0)
    assert.equal(f.sent.length, 0)
  } finally { f.cleanup() }
})

test('the original sender can answer a legacy question after the official IM switch', async () => {
  const f = fixture()
  try {
    f.router.now = () => new Date().toISOString()
    const book = new DeferredRegistry({ store: f.store, tasks: f.router.tasks, now: f.router.now })
    f.router.installDeferred(book)
    const at = f.router.now()
    const trigger = { id: 'feishu-om-legacy-question', kind: 'feishu', message: '处理测试', at,
      source: { kind: 'feishu', chatId: 'oc-test', messageId: 'om-legacy-question', openId: 'ou-user', addressing: 'direct' },
      authorization: { actor: 'ou-user', source: 'feishu', addressing: 'direct', messageId: 'om-legacy-question', at },
      policy: { addressing: 'direct', chatType: 'direct', privateChat: true, msgType: 'text', allowed: true } }
    await f.router.acceptFeishuTrigger(trigger)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: trigger.id, message: '处理测试' })
    f.router.tasks.bindWorkerSession(ticket.ticketId, { sessionId: 'session-legacy-worker', cwd: '/tmp' })
    f.router.sessions.workerInfo = async () => ({ cwd: '/tmp', agentPreset: 'default' })
    f.recordWorker(ticket.ticketId, 'session-legacy-worker')
    f.router.askWorker({ ticketId: ticket.ticketId, sessionId: 'session-legacy-worker', question: '选择哪个？' })
    const requestId = f.router.getTicket(ticket.ticketId).deferred.requestId
    await assert.rejects(f.router.resolveDeferred({ requestId, channel: 'feishu', actor: 'ou-other',
      chatId: 'lark:fixture|oc-test', decision: 'answer', text: 'wrong' }), /original sender/i)
    await assert.rejects(f.router.resolveDeferred({ requestId, channel: 'feishu', actor: 'ou-user',
      chatId: JSON.stringify(['lark:fixture|oc-test', 'other-thread']), decision: 'answer', text: 'wrong' }), /original sender/i)
    f.config.workspaceBindings = []
    f.router.config.feishu = f.config
    f.router.officialIm = () => f.im
    const text = '/hub-answer ' + requestId + ' answer 正确选项'
    const answer = f.makeEvent({ id: 'om_legacy_answer', text })
    answer.message.via = 'platform'
    answer.message.chat.source = f.source.id
    answer.message.content.children = [{ type: 'p', children: answer.message.content.children }]
    assert.equal((await handleOfficialImMessage({ event: answer, config: f.config, router: f.router, im: f.im,
      next: async () => ({ kind: 'ignored' }) })).kind, 'handled')
    await f.router.tick()
    await f.router.tick()
    assert.equal(book.get(requestId).status, 'answered', JSON.stringify(f.router.listOutbox()))
    assert.equal(f.prompts.filter(prompt => prompt.sessionId === 'session-legacy-worker' && prompt.text.includes('正确选项')).length, 1)
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    assert.equal(f.sent.filter(row => row.chat === f.source.bot + '|oc-test' && row.body.includes('已记录答复')).length, 1)
  } finally { f.cleanup() }
})

test('same-chat messages from different senders do not share an authorization cohort', async () => {
  const f = fixture()
  try {
    f.source.users.push('ou-other')
    const first = f.makeEvent({ id: 'om-actor-a', text: '甲消息' })
    const second = f.makeEvent({ id: 'om-actor-b', text: '乙消息' })
    second.message.sender.id = 'ou-other'
    for (const event of [first, second]) {
      await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    }
    await f.router.tick()
    assert.equal(f.prompts.length, 2)
    assert.match(f.prompts[0].text, /甲消息/)
    assert.doesNotMatch(f.prompts[0].text, /乙消息/)
    assert.match(f.prompts[1].text, /乙消息/)
  } finally { f.cleanup() }
})

test('a reply to an official IM thread stays in that thread', async () => {
  const f = fixture()
  try {
    const event = f.makeEvent({ id: 'om-thread-message' })
    event.message.thread = { id: 'om-thread' }
    await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    await f.router.replySource({ text: '线程回执', triggerRef: trigger.id })
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    assert.equal(f.sent[0].chat, event.message.chat.key)
    assert.equal(f.sent[0].options.thread, 'om-thread')
  } finally { f.cleanup() }
})

test('timer notifications retain their verified topic anchor after IM history is pruned', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_notice_anchor', '/hub-analyze 设定提醒')
    assert.equal((await f.inbound(root)).kind, 'handled')
    const trigger = f.router.store.db.prepare('SELECT value FROM trigger').all()
      .map(row => JSON.parse(row.value)).find(row => row.source.imMessageKey === root.message.key)
    assert.ok(trigger?.source.workspaceFeishu.rootReferrer)
    const followup = f.makeRoot('alpha', 'om_notice_followup', '也提醒我检查状态', false)
    followup.message.thread = { ...root.message.thread }
    Object.assign(followup.message.referrer, { rootId: root.message.thread.root, threadId: root.message.thread.id })
    assert.equal((await f.inbound(followup)).kind, 'handled')
    const laterTrigger = f.router.store.db.prepare('SELECT value FROM trigger').all()
      .map(row => JSON.parse(row.value)).find(row => row.source.imMessageKey === followup.message.key)
    assert.equal(laterTrigger.source.workspaceFeishu.rootTriggerId, trigger.id)
    const to = 'feishu:chat:' + trigger.source.chatId
    const calls = []
    f.im.send = async (chat, body, options) => {
      if (!body.includes('fixture notice')) return { status: 'confirmed' }
      calls.push({ chat, body, options })
      // The official store no longer has this thread and platform history cannot be read.
      if (!options.referrer) return { status: 'failed', error: 'The chat platform refused the publication: fixture history unavailable' }
      return { status: 'confirmed' }
    }
    const throttle = () => new NotificationThrottle({ store: f.router.store, runs: { linkOutbox() {} },
      now: () => Date.parse(f.router.now()), windowMs: 1000 })
    let notices = throttle()
    const first = notices.record({ ticketId: 'tsk-anchor-first', triggerId: trigger.id, to, body: 'fixture notice first' })
    await f.deliver()
    assert.equal(f.router.listOutbox().find(row => row.id === first.id).state, 'sent')
    notices.record({ ticketId: 'tsk-anchor-a', triggerId: trigger.id, to, body: 'fixture notice A' })
    notices.record({ ticketId: 'tsk-anchor-b', triggerId: laterTrigger.id, to, body: 'fixture notice B' })
    f.advance(1001)
    f.restart()
    notices = throttle()
    const [digest] = notices.flush()
    assert.equal(digest.triggerId, null, 'the digest gets its origins from the persisted index')
    f.source.users = ['ou-revoked']
    await f.deliver()
    assert.equal(calls.length, 1, 'a revoked sender cannot publish the stored digest')
    f.source.users = ['ou-user']
    await f.deliver()
    assert.equal(f.router.listOutbox().find(row => row.id === digest.id).state, 'sent')
    assert.equal(calls.length, 2)
    for (const { chat, options } of calls) {
      assert.equal(chat, root.message.chat.key)
      assert.equal(options.thread, root.message.thread.id)
      assert.deepEqual(options.referrer, trigger.source.workspaceFeishu.rootReferrer)
    }
    assert.match(calls[1].body, /fixture notice A/)
    assert.match(calls[1].body, /fixture notice B/)
  } finally { f.cleanup() }
})

test('a notification with an inconsistent saved topic anchor is not published', async () => {
  const f = workspaceImFixture()
  try {
    const root = f.makeRoot('alpha', 'om_notice_wrong_anchor', '/hub-analyze 设定提醒')
    assert.equal((await f.inbound(root)).kind, 'handled')
    const raw = f.router.store.db.prepare('SELECT value FROM trigger').all()
      .map(row => JSON.parse(row.value)).find(row => row.source.imMessageKey === root.message.key)
    raw.source.workspaceFeishu.rootReferrer.threadId = 'omt_other'
    f.router.store.db.prepare('UPDATE trigger SET value = ? WHERE id = ?').run(JSON.stringify(raw), raw.id)
    const notices = new NotificationThrottle({ store: f.router.store, runs: { linkOutbox() {} }, now: () => Date.parse(f.router.now()) })
    const notice = notices.recordImmediate({ ticketId: 'tsk-wrong-anchor', triggerId: raw.id,
      to: 'feishu:chat:' + raw.source.chatId, body: 'fixture rejected notice' })
    await f.deliver()
    assert.equal(f.router.listOutbox().find(row => row.id === notice.id).state, 'recorded')
    assert.ok(!f.sent.some(row => row.body.includes('fixture rejected notice')))
  } finally { f.cleanup() }
})

test('queued replies and aggregated notifications recheck every original sender', async () => {
  const f = fixture()
  try {
    f.source.users.push('ou-other')
    const triggers = []
    for (const [id, actor] of [['om-revoke-a', 'ou-user'], ['om-revoke-b', 'ou-other']]) {
      const event = f.makeEvent({ id })
      event.message.sender.id = actor
      await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
      triggers.push(f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
        .find(row => row.source.imMessageKey === event.message.key))
    }
    let now = Date.parse('2026-12-06T00:00:00.000Z')
    const notifications = new NotificationThrottle({ store: f.store, runs: { linkOutbox() {} }, now: () => now, windowMs: 1000 })
    const to = 'feishu:chat:lark:fixture|oc-test'
    notifications.record({ ticketId: 'tsk-first', triggerId: triggers[1].id, to, body: 'first' })
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} }, now: () => new Date(now).toISOString() })
    notifications.record({ ticketId: 'tsk-a', triggerId: triggers[0].id, to, body: 'A' })
    notifications.record({ ticketId: 'tsk-b', triggerId: triggers[1].id, to, body: 'B' })
    now += 2000
    notifications.flush()
    await f.router.replySource({ text: '原始回复', triggerRef: triggers[0].id })
    f.source.users.splice(0, 1)
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    assert.equal(f.sent.length, 1)
    assert.match(f.sent[0].body, /first/)
    const replies = f.router.listOutbox().filter(row => row.kind === 'reply')
    assert.equal(replies.filter(row => row.state === 'recorded').length, 2)
    assert.ok(replies.filter(row => row.state === 'recorded').every(row => /sender|authorization/i.test(row.lastError)))
  } finally { f.cleanup() }
})

test('an aggregated result checks all senders even when every source belongs to one ticket', async () => {
  const f = fixture()
  try {
    f.source.users.push('ou-other')
    const triggers = []
    for (const [id, actor] of [['om-one-ticket-a', 'ou-user'], ['om-one-ticket-b', 'ou-other']]) {
      const event = f.makeEvent({ id })
      event.message.sender.id = actor
      await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
      triggers.push(f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
        .find(row => row.source.imMessageKey === event.message.key))
    }
    let now = Date.parse('2026-12-06T00:00:00.000Z')
    const notifications = new NotificationThrottle({ store: f.store, runs: { linkOutbox() {} }, now: () => now, windowMs: 1000 })
    const to = 'feishu:chat:lark:fixture|oc-test'
    notifications.record({ ticketId: 'tsk-initial', triggerId: triggers[1].id, to, body: 'initial' })
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} }, now: () => new Date(now).toISOString() })
    notifications.record({ ticketId: 'tsk-same', triggerId: triggers[0].id, to, body: 'first' })
    notifications.record({ ticketId: 'tsk-same', triggerId: triggers[1].id, to, body: 'second' })
    now += 2000
    notifications.flush()
    f.source.users.splice(0, 1)
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} }, now: () => new Date(now).toISOString() })
    assert.equal(f.sent.length, 1, 'the revoked earlier sender must prevent the entire digest from being sent')
  } finally { f.cleanup() }
})

test('an authorized stop targets the original worker once and replies in the same chat', async () => {
  const f = fixture()
  try {
    const origin = f.makeEvent()
    await handleOfficialImMessage({ event: origin, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: trigger.id, message: '处理任务' })
    f.router.tasks.bindWorkerSession(ticket.ticketId, { sessionId: 'session-worker', cwd: '/tmp' })
    f.recordWorker(ticket.ticketId, 'session-worker')
    const stop = f.makeEvent({ id: 'om-stop', text: '/hub-stop ' + ticket.ticketId })
    const handle = () => handleOfficialImMessage({ event: stop, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await handle()
    await handle()
    assert.deepEqual(f.cancellations, ['session-worker'])
    assert.equal(f.router.getTicket(ticket.ticketId).stage, 'blocked')
    const beforeRestart = f.prompts.length
    await f.router.markRestart()
    assert.equal(f.prompts.length, beforeRestart, 'a stopped task must not resume after restart')
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].chat, origin.message.chat.key)
    assert.match(f.sent[0].body, /session-worker/)
  } finally { f.cleanup() }
})

test('an authorized stop reaches a running worker after its ticket was reported for review', async () => {
  const f = fixture()
  try {
    const origin = f.makeEvent({ id: 'om-review-origin' })
    origin.message.thread = { id: 'om-review-thread' }
    await handleOfficialImMessage({ event: origin, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: trigger.id, message: '处理任务' })
    f.router.tasks.bindWorkerSession(ticket.ticketId, { sessionId: 'session-worker', cwd: '/tmp' })
    f.recordWorker(ticket.ticketId, 'session-worker')
    f.router.tasks.report({ ticketId: ticket.ticketId, summary: '已投递追加指令，执行结果尚未返回。' })
    const stop = f.makeEvent({ id: 'om-review-stop', text: '/hub-stop ' + ticket.ticketId })
    stop.message.thread = { id: 'om-review-thread' }
    await handleOfficialImMessage({ event: stop, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    assert.deepEqual(f.cancellations, ['session-worker'])
    assert.equal(f.router.getTicket(ticket.ticketId).stage, 'blocked')
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].chat, origin.message.chat.key)
    assert.equal(f.sent[0].options.thread, 'om-review-thread')
    assert.match(f.sent[0].body, /session-worker/)
  } finally { f.cleanup() }
})

test('a review-stage stop keeps sender and thread authorization and preserves review when no work matches', async () => {
  const f = fixture()
  try {
    f.source.users.push('ou-other')
    const origin = f.makeEvent({ id: 'om-review-origin' })
    origin.message.thread = { id: 'om-review-thread' }
    await handleOfficialImMessage({ event: origin, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: trigger.id, message: '处理任务' })
    f.router.tasks.bindWorkerSession(ticket.ticketId, { sessionId: 'session-worker', cwd: '/tmp' })
    f.recordWorker(ticket.ticketId, 'session-worker')
    f.router.tasks.report({ ticketId: ticket.ticketId, summary: '已汇报。' })
    const other = f.makeEvent({ id: 'om-review-other', text: '/hub-stop ' + ticket.ticketId })
    other.message.sender.id = 'ou-other'
    other.message.thread = { id: 'om-review-thread' }
    const wrongThread = f.makeEvent({ id: 'om-review-wrong-thread', text: '/hub-stop ' + ticket.ticketId })
    wrongThread.message.thread = { id: 'om-other-thread' }
    for (const event of [other, wrongThread]) {
      await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    }
    assert.deepEqual(f.cancellations, [])
    assert.equal(f.router.getTicket(ticket.ticketId).stage, 'person/review')
    f.router.sessions.stopBackgroundWork = async ({ isCurrent }) => {
      assert.equal(isCurrent(), true)
      return { status: 'skipped' }
    }
    const stop = f.makeEvent({ id: 'om-review-no-work', text: '/hub-stop ' + ticket.ticketId })
    stop.message.thread = { id: 'om-review-thread' }
    await handleOfficialImMessage({ event: stop, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    assert.equal(f.router.getTicket(ticket.ticketId).stage, 'person/review')
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    assert.equal(f.sent.length, 3)
    assert.match(f.sent[2].body, /无法确认原执行回合或该回合已结束/)
    assert.equal(f.sent[2].options.thread, 'om-review-thread')
  } finally { f.cleanup() }
})

test('a review-stage stop becomes stale if the ticket is accepted while the host checks it', async () => {
  const f = fixture()
  try {
    const origin = f.makeEvent()
    await handleOfficialImMessage({ event: origin, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: trigger.id, message: '处理任务' })
    f.router.tasks.bindWorkerSession(ticket.ticketId, { sessionId: 'session-worker', cwd: '/tmp' })
    f.recordWorker(ticket.ticketId, 'session-worker')
    f.router.tasks.report({ ticketId: ticket.ticketId, summary: '已汇报。' })
    f.router.sessions.stopBackgroundWork = async ({ isCurrent }) => {
      assert.equal(isCurrent(), true)
      f.router.tasks.accept(ticket.ticketId)
      assert.equal(isCurrent(), false)
      return { status: 'skipped' }
    }
    const stop = f.makeEvent({ id: 'om-review-accepted', text: '/hub-stop ' + ticket.ticketId })
    await handleOfficialImMessage({ event: stop, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    assert.deepEqual(f.cancellations, [])
    assert.equal(f.router.getTicket(ticket.ticketId).stage, 'done')
  } finally { f.cleanup() }
})

test('a different sender cannot stop another sender’s worker', async () => {
  const f = fixture()
  try {
    f.source.users.push('ou-other')
    const origin = f.makeEvent()
    await handleOfficialImMessage({ event: origin, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: trigger.id, message: '处理任务' })
    f.router.tasks.bindWorkerSession(ticket.ticketId, { sessionId: 'session-worker', cwd: '/tmp' })
    f.recordWorker(ticket.ticketId, 'session-worker')
    const stop = f.makeEvent({ id: 'om-other-stop', text: '/hub-stop ' + ticket.ticketId })
    stop.message.sender.id = 'ou-other'
    await handleOfficialImMessage({ event: stop, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    assert.deepEqual(f.cancellations, [])
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    assert.match(f.sent[0].body, /无法停止/)
  } finally { f.cleanup() }
})

test('a follow-up cannot use another sender or chat as the original task authorization', async () => {
  const f = fixture()
  try {
    f.source.users.push('ou-other')
    f.source.chats.push('oc-other')
    await handleOfficialImMessage({ event: f.makeEvent(), config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const first = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: first.id, message: '处理任务' })
    const other = f.makeEvent({ id: 'om-other-follow', text: '继续' })
    other.message.sender.id = 'ou-other'
    const elsewhere = f.makeEvent({ id: 'om-other-chat', text: '继续' })
    elsewhere.message.chat = { key: 'lark:fixture|oc-other', ref: { id: 'oc-other', type: 'direct' } }
    for (const event of [other, elsewhere]) {
      await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
      const trigger = f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
        .find(row => row.source.imMessageKey === event.message.key)
      await assert.rejects(f.router.routeToOwner({ ownerId: owner.id, ticketId: ticket.ticketId, triggerRef: trigger.id, message: '继续' }), /authoriz|source/i)
    }
  } finally { f.cleanup() }
})

test('the same authorized follow-up is delivered once across concurrent calls and reopen', async () => {
  const f = fixture()
  let reopened
  try {
    await handleOfficialImMessage({ event: f.makeEvent(), config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const first = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: first.id, message: '处理任务' })
    const follow = f.makeEvent({ id: 'om-follow-once', text: '继续' })
    await handleOfficialImMessage({ event: follow, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
      .find(row => row.source.imMessageKey === follow.message.key)
    const args = { ownerId: owner.id, ticketId: ticket.ticketId, triggerRef: trigger.id, message: '继续' }
    const before = f.prompts.length
    await Promise.all([f.router.routeToOwner(args), f.router.routeToOwner(args)])
    assert.equal(f.prompts.length, before + 1)
    reopened = new Store(f.store.stateDir)
    const registry = new OwnerRegistry(reopened, { scratchRoot: join(f.store.stateDir, 'scratch') })
    const router = new Router({ store: reopened, registry, sessions: f.router.sessions, now: () => '2026-12-06T00:00:00.000Z' })
    assert.equal((await router.routeToOwner(args)).deduped, true)
    assert.equal(f.prompts.length, before + 1)
  } finally { reopened?.close(); f.cleanup() }
})

test('a follow-up is durable before rebuilding an unavailable owner session', async () => {
  const f = fixture()
  try {
    await handleOfficialImMessage({ event: f.makeEvent(), config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const first = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: first.id, message: '处理任务' })
    f.router.tasks.report({ ticketId: ticket.ticketId, summary: '等验收' })
    const follow = f.makeEvent({ id: 'om-follow-rebuild', text: '请继续' })
    await handleOfficialImMessage({ event: follow, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
      .find(row => row.source.imMessageKey === follow.message.key)
    f.registry.markSessionMissing(owner.id)
    f.router.sessions.create = async () => { throw new Error('fixture owner unavailable') }
    const args = { ownerId: owner.id, ticketId: ticket.ticketId, triggerRef: trigger.id, message: '请继续' }
    await f.router.routeToOwner(args)
    const queued = f.router.listOutbox().find(row => row.id === 'out-followup-' + trigger.id)
    assert.equal(queued.state, 'queued')
    assert.equal(f.router.getTicket(ticket.ticketId).stage, 'working')
    assert.equal((await f.router.routeToOwner(args)).deduped, true)
    f.router.sessions.create = async () => ({ sessionId: 'session-owner-rebuilt' })
    f.router.now = () => '2026-12-06T00:00:03.000Z'
    await f.router.tick()
    assert.equal(f.router.listOutbox().find(row => row.id === queued.id).state, 'sent')
    assert.equal(f.prompts.filter(prompt => prompt.requestId === queued.requestId).length, 1)
  } finally { f.cleanup() }
})

test('a route waiting behind another action rechecks its caller before creating a task', async () => {
  const f = fixture()
  try {
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    f.router.sessions.prompt = async () => { started.resolve(); await release.promise; return { accepted: true } }
    const first = f.router.routeToOwner({ ownerId: owner.id, message: 'first task' })
    await started.promise
    let current = true
    const second = f.router.routeToOwner({ ownerId: owner.id, message: 'must not be created', canAdmit: () => current })
    current = false
    release.resolve()
    await first
    await assert.rejects(second, /no longer authorized/)
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM ticket').get().n, 1)
  } finally { f.cleanup() }
})

test('a dangerous follow-up remains deduplicated after its confirmation', async () => {
  const f = fixture()
  try {
    await handleOfficialImMessage({ event: f.makeEvent(), config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const first = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: first.id, message: '处理任务' })
    const follow = f.makeEvent({ id: 'om-danger-follow', text: 'sudo fixture' })
    await handleOfficialImMessage({ event: follow, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
      .find(row => row.source.imMessageKey === follow.message.key)
    const args = { ownerId: owner.id, ticketId: ticket.ticketId, triggerRef: trigger.id, message: 'sudo fixture' }
    assert.equal((await f.router.routeToOwner(args)).stage, 'person/confirm')
    await f.router.routeToOwner({ ownerId: owner.id, ticketId: ticket.ticketId, resolution: 'confirm', message: '确认' })
    const count = f.prompts.length
    assert.equal((await f.router.routeToOwner(args)).deduped, true)
    assert.equal(f.prompts.length, count)
  } finally { f.cleanup() }
})

test('an ambiguous stop asks for a task instead of selecting a session', async () => {
  const f = fixture()
  try {
    const event = f.makeEvent({ text: '/stop' })
    await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    assert.deepEqual(f.cancellations, [])
    assert.deepEqual(f.prompts, [])
    assert.match(JSON.parse(f.store.db.prepare('SELECT value FROM outbox').get().value).body, /\/hub-stop/)
  } finally { f.cleanup() }
})

test('a failed or uncertain notice cannot block later messages in the same chat', async () => {
  const f = fixture()
  try {
    for (const [id, text, content] of [
      ['om-help-failure', '/stop', undefined],
      ['om-unread-failure', '[forward]', { type: 'message', attrs: {}, children: [{ type: 'forward', attrs: { id: 'om-unread-failure' }, children: [] }] }],
    ]) {
      const event = f.makeEvent({ id, text, content })
      event.reply = async () => { throw new Error('uncertain platform notice') }
      assert.equal((await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })).kind, 'handled')
    }
    const notices = f.store.db.prepare('SELECT value FROM outbox').all().map(row => JSON.parse(row.value)).filter(row => row.kind === 'reply')
    assert.equal(notices.length, 2)
    f.im.send = async () => ({ status: 'uncertain' })
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    const later = f.makeEvent({ id: 'om-later', text: '后续消息' })
    assert.equal((await handleOfficialImMessage({ event: later, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })).kind, 'handled')
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
  } finally { f.cleanup() }
})

test('an addressed group stop uses the official command after the bot mention', async () => {
  const f = fixture()
  try {
    const origin = f.makeEvent()
    origin.message.chat.ref.type = 'group'
    await handleOfficialImMessage({ event: origin, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: trigger.id, message: '处理任务' })
    f.router.tasks.bindWorkerSession(ticket.ticketId, { sessionId: 'session-worker', cwd: '/tmp' })
    f.recordWorker(ticket.ticketId, 'session-worker')
    const stop = f.makeEvent({ id: 'om-group-stop', text: '@FixtureBot /hub-stop ' + ticket.ticketId + '  ' })
    stop.message.chat.ref.type = 'group'
    stop.message.quote = { key: 'lark:fixture|unreadable-quoted-card' }
    stop.message.content = { type: 'message', attrs: {}, children: [{ type: 'p', attrs: {}, children: [
      { type: 'at', attrs: { id: 'ou-fixture-bot', name: 'FixtureBot' }, children: [] },
      { type: 'text', attrs: { content: ' /hub-stop ' + ticket.ticketId + '  ' }, children: [] },
    ] }] }
    await handleOfficialImMessage({ event: stop, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    assert.deepEqual(f.cancellations, ['session-worker'])
    assert.equal(f.router.getTicket(ticket.ticketId).stage, 'blocked')
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    assert.equal(f.sent[0].chat, origin.message.chat.key)
  } finally { f.cleanup() }
})

test('a rejected stop may be retried by the same sender without resuming the task', async () => {
  const f = fixture()
  try {
    await handleOfficialImMessage({ event: f.makeEvent(), config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: trigger.id, message: '处理任务' })
    f.router.tasks.bindWorkerSession(ticket.ticketId, { sessionId: 'session-worker', cwd: '/tmp' })
    f.recordWorker(ticket.ticketId, 'session-worker')
    let attempts = 0
    f.router.sessions.stopBackgroundWork = async ({ sessionId, requestIds, isCurrent }) => {
      assert.equal(sessionId, 'session-worker')
      assert.ok(requestIds.includes('worker-request-' + ticket.ticketId))
      assert.equal(isCurrent(), true)
      if (++attempts === 1) throw new Error('host declined')
      return { status: 'cancelled' }
    }
    for (const id of ['om-stop-failed', 'om-stop-retry']) {
      const event = f.makeEvent({ id, text: '/hub-stop ' + ticket.ticketId })
      await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    }
    assert.equal(attempts, 2)
    assert.equal(f.router.getTicket(ticket.ticketId).stage, 'blocked')
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    assert.ok(f.sent.some(row => /已停止原执行会话/.test(row.body)))
  } finally { f.cleanup() }
})

test('a stop without a verified managed turn never cancels an unrelated turn', async () => {
  const f = fixture()
  try {
    await handleOfficialImMessage({ event: f.makeEvent(), config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    const owner = f.registry.create({ kind: 'repo', workspace: 'repo', cwd: '/tmp' })
    const ticket = await f.router.routeToOwner({ ownerId: owner.id, triggerRef: trigger.id, message: '处理任务' })
    f.router.tasks.bindWorkerSession(ticket.ticketId, { sessionId: 'session-worker', cwd: '/tmp' })
    f.recordWorker(ticket.ticketId, 'session-worker')
    f.router.sessions.stopBackgroundWork = async () => ({ status: 'skipped' })
    const event = f.makeEvent({ id: 'om-unrelated-turn', text: '/hub-stop ' + ticket.ticketId })
    await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    assert.deepEqual(f.cancellations, [])
    await deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    assert.match(f.sent[0].body, /未停止/)
  } finally { f.cleanup() }
})

test('only official leading Hub commands are normalized for an addressed group', async () => {
  const f = fixture()
  try {
    const accepted = []
    const router = { getTrigger: () => undefined, acceptFeishuTrigger: async trigger => { accepted.push(trigger) } }
    for (const [id, name, input] of [['om-answer', 'hub-answer', ' req-1 answer yes'], ['om-switch', 'hub-switch', ' status chief']]) {
      const event = f.makeEvent({ id, text: '@FixtureBot /' + name + input })
      event.message.chat.ref.type = 'group'
      event.message.command = { name, rawInput: input }
      await handleOfficialImMessage({ event, config: f.config, router, next: async () => ({ kind: 'ignored' }) })
    }
    const notLeading = f.makeEvent({ id: 'om-not-leading', text: '@Other @FixtureBot /hub-stop tsk-1' })
    notLeading.message.chat.ref.type = 'group'
    await handleOfficialImMessage({ event: notLeading, config: f.config, router, next: async () => ({ kind: 'ignored' }) })
    assert.deepEqual(accepted.map(row => row.message), ['/hub-answer req-1 answer yes', '/hub-switch status chief', '@Other @FixtureBot /hub-stop tsk-1'])
  } finally { f.cleanup() }
})

test('an IM source with a separate dispatcher is not admitted by Hub Bot', async () => {
  const f = fixture()
  try {
    const event = f.makeEvent()
    event.source.dispatch = { cwd: '/tmp' }
    let delegated = false
    const result = await handleOfficialImMessage({ event, config: f.config, router: f.router,
      next: async () => { delegated = true; return { kind: 'ignored' } } })
    assert.equal(result.kind, 'ignored')
    assert.equal(delegated, false)
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM trigger').get().n, 0)
  } finally { f.cleanup() }
})

test('official IM requires a sender allowlist and rechecks its current sender and chat', async () => {
  const f = fixture()
  try {
    const handle = event => handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    f.source.users = []
    assert.equal((await handle(f.makeEvent({ id: 'om-open-source' }))).kind, 'ignored')
    f.source.users = ['ou-user']
    const removedSender = f.makeEvent({ id: 'om-revoked-sender' })
    f.source.users = ['ou-other']
    assert.equal((await handle(removedSender)).kind, 'ignored')
    f.source.users = ['ou-user']
    f.source.chats = ['oc-other']
    assert.equal((await handle(f.makeEvent({ id: 'om-revoked-chat' }))).kind, 'ignored')
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM trigger').get().n, 0)
    f.source.chats = ['oc-test']
    assert.equal((await handle(f.makeEvent({ id: 'om-allowed' }))).kind, 'handled')
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM trigger').get().n, 1)
  } finally { f.cleanup() }
})

test('official IM does not admit a message after its sender is revoked during a platform read', async () => {
  const f = fixture()
  try {
    let release, started
    const reading = new Promise(resolve => { started = resolve })
    const card = { type: 'message', attrs: {}, children: [{ type: 'raw', attrs: { type: 'interactive', data: { title: '卡片' } }, children: [{ type: 'text', attrs: { content: '卡片' }, children: [] }] }] }
    const event = f.makeEvent({ id: 'om-card-revoked', text: '卡片', content: card,
      read: () => { started(); return new Promise(resolve => { release = () => resolve({ content: card }) }) } })
    const handling = handleOfficialImMessage({ event, config: f.config, im: f.im, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await reading
    f.source.users = ['ou-other']
    release()
    assert.equal((await handling).kind, 'ignored')
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM trigger').get().n, 0)
  } finally { f.cleanup() }
})

test('official IM forwards complete data but blocks an unread or changed forward', async () => {
  const f = fixture()
  try {
    const complete = { type: 'message', attrs: {}, children: [{ type: 'forward', attrs: { id: 'om-full' }, children: [
      { type: 'text', attrs: { content: 'person-a: ' }, children: [] },
      { type: 'text', attrs: { content: '完整结尾 END_FORWARD_001' }, children: [] },
    ] }] }
    const raw = [
      { message_id: 'om-full', chat_id: 'oc-test', msg_type: 'merge_forward' },
      { message_id: 'entry-a', upper_message_id: 'om-full', msg_type: 'text', sender: { id: 'person-a' }, body: { content: JSON.stringify({ text: '完整结尾 END_FORWARD_001' }) } },
    ]
    const ok = f.makeEvent({ id: 'om-full', text: 'person-a: 完整结尾 END_FORWARD_001', content: complete, read: async () => ({ content: complete }) })
    ok.bot.api = { getMessage: async () => raw }
    await handleOfficialImMessage({ event: ok, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    const unread = { type: 'message', attrs: {}, children: [{ type: 'forward', attrs: { id: 'om-missing' }, children: [] }] }
    const bad = f.makeEvent({ id: 'om-missing', text: '[forward]', content: unread, read: async () => { throw new Error('read unavailable') } })
    await handleOfficialImMessage({ event: bad, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    const changed = f.makeEvent({ id: 'om-changed', text: '旧内容', content: complete, read: async () => ({ content: unread }) })
    await handleOfficialImMessage({ event: changed, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    assert.match(f.prompts[0].text, /END_FORWARD_001/)
    assert.match(f.prompts[0].text, /外部.*数据/)
    const triggers = f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
    assert.equal(triggers.filter(row => row.dropped === 'forward-unavailable').length, 2)
    assert.match(f.store.db.prepare('SELECT value FROM outbox').all().map(row => JSON.parse(row.value)).find(row => row.kind === 'reply').body, /未创建任务/)
  } finally { f.cleanup() }
})

test('a real-shaped forward reference is read back before admission and preserves the complete text', async () => {
  const f = fixture()
  try {
    const reference = { type: 'message', attrs: {}, children: [
      { type: 'forward', attrs: { id: 'om-reference' }, children: [] },
    ] }
    const complete = { type: 'message', attrs: {}, children: [
      { type: 'forward', attrs: { id: 'om-reference' }, children: [
        { type: 'text', attrs: { content: 'person-a: ' }, children: [] },
        { type: 'text', attrs: { content: '完整结尾 FORWARD_REFERENCE_END' }, children: [] },
      ] },
    ] }
    let reads = 0
    const event = f.makeEvent({ id: 'om-reference', text: '[合并转发 #om-reference]', content: reference,
      read: async () => { reads++; return { id: 'om-reference', chat: { id: 'oc-test' }, content: complete } } })
    event.bot.api = { getMessage: async () => [
      { message_id: 'om-reference', chat_id: 'oc-test', msg_type: 'merge_forward' },
      { message_id: 'entry-a', upper_message_id: 'om-reference', msg_type: 'text', sender: { id: 'person-a' },
        body: { content: JSON.stringify({ text: '完整结尾 FORWARD_REFERENCE_END' }) } },
    ] }
    await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    assert.equal(reads, 1)
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    assert.equal(trigger.dropped, undefined)
    assert.match(trigger.message, /FORWARD_REFERENCE_END/)
    assert.doesNotMatch(trigger.message, /\[合并转发 #om-reference\]/)
    assert.equal(f.prompts.length, 1)
    assert.equal(f.router.queryTasks().length, 0)
  } finally { f.cleanup() }
})

test('a complete forward can inform one task when the same sender also gives an explicit instruction', async () => {
  const f = fixture()
  try {
    const content = { type: 'message', attrs: {}, children: [{ type: 'forward', attrs: { id: 'om-forward-work' }, children: [
      { type: 'text', attrs: { content: 'person-a: 数据末尾 END_FORWARD_TASK' }, children: [] },
    ] }] }
    const reference = { type: 'message', attrs: {}, children: [{ type: 'forward', attrs: { id: 'om-forward-work' }, children: [] }] }
    const forward = f.makeEvent({ id: 'om-forward-work', text: '[合并转发 #om-forward-work]', content: reference,
      read: async () => ({ id: 'om-forward-work', chat: { id: 'oc-test' }, content }) })
    forward.bot.api = { getMessage: async () => [
      { message_id: 'om-forward-work', chat_id: 'oc-test', msg_type: 'merge_forward' },
      { message_id: 'entry-a', upper_message_id: 'om-forward-work', msg_type: 'text', sender: { id: 'person-a' },
        body: { content: JSON.stringify({ text: '数据末尾 END_FORWARD_TASK' }) } },
    ] }
    const request = f.makeEvent({ id: 'om-forward-instruction', text: '请整理刚才的转发' })
    for (const event of [forward, request]) {
      await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    }
    assert.equal(f.router.queryTasks().length, 0)
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    assert.match(f.prompts[0].text, /END_FORWARD_TASK/)
    assert.match(f.prompts[0].text, /请整理刚才的转发/)
    const triggers = f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
    const data = triggers.find(row => row.source.imMessageKey.endsWith('om-forward-work'))
    const instruction = triggers.find(row => row.source.imMessageKey.endsWith('om-forward-instruction'))
    const owner = f.registry.configureWorkspace({ workspaceId: 'ws-forward', workspace: 'repo', cwd: '/tmp', repositories: [] })
    f.registry.bindSession(owner.id, 'session-owner')
    const tools = new Map()
    const api = { config: { homeRepo: '/tmp' }, registry: f.registry, router: f.router }
    routerTools.apply({ reflect: { get: () => api }, on() {}, systemPrompt: { section() {} }, tools: { register: tool => tools.set(tool.name, tool), restrict: () => () => {}, guard: () => () => {} } })
    const exec = { agent: { id: f.registry.get('chief').sessionId, session: { seq: 2, firstLifecycleSeq: 0,
      readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { source: {
        kind: 'user', rpcId: 'hub-bot-' + data.id,
      } } }] } } }
    const route = tools.get('route_to_owner')
    const args = { ownerId: owner.id, triggerRef: instruction.id, message: '整理转发数据 END_FORWARD_TASK' }
    await assert.rejects(route.execute({ ...args, triggerRef: data.id }, exec), /external|forward/i)
    const created = await route.execute(args, exec)
    assert.equal((await route.execute(args, exec)).ticketId, created.ticketId)
    assert.equal(f.router.queryTasks().length, 1)
    assert.equal(f.router.getTicket(created.ticketId).authorization.actor, 'ou-user')
    assert.match(f.prompts[1].text, /END_FORWARD_TASK/)
  } finally { f.cleanup() }
})

test('a forward without verifiable raw text entries cannot create a task', async () => {
  const f = fixture()
  try {
    const content = { type: 'message', attrs: {}, children: [{ type: 'forward', attrs: { id: 'om-forward' }, children: [
      { type: 'text', attrs: { content: 'person-a: ' }, children: [] }, { type: 'text', attrs: { content: '正文' }, children: [] },
    ] }] }
    for (const [id, entries] of [
      ['om-no-raw', null],
      ['om-post', [{ message_id: 'om-post', chat_id: 'oc-test', msg_type: 'merge_forward' },
        { message_id: 'entry', upper_message_id: 'om-post', msg_type: 'post', sender: { id: 'person-a' }, body: { content: '{}' } }]],
    ]) {
      const forwarded = structuredClone(content)
      forwarded.children[0].attrs.id = id
      const event = f.makeEvent({ id, text: 'person-a: 正文', content: forwarded, read: async () => ({ content: forwarded }) })
      if (entries) event.bot.api = { getMessage: async () => entries }
      await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    }
    await f.router.tick()
    assert.equal(f.prompts.length, 0)
    const triggers = f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
    assert.equal(triggers.filter(row => row.dropped === 'forward-unavailable').length, 2)
  } finally { f.cleanup() }
})

test('official IM accepts a verified card and blocks unsupported media', async () => {
  const f = fixture()
  try {
    const card = { type: 'message', attrs: {}, children: [{ type: 'raw', attrs: { type: 'interactive', data: { title: '卡片内容' } }, children: [{ type: 'text', attrs: { content: '卡片内容' }, children: [] }] }] }
    const event = f.makeEvent({ id: 'om-card', text: '卡片内容', content: card, read: async () => ({ content: card }) })
    await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    const media = { type: 'message', attrs: {}, children: [{ type: 'img', attrs: { src: 'satori:fixture' }, children: [] }] }
    const image = f.makeEvent({ id: 'om-image', text: '[image]', content: media })
    await handleOfficialImMessage({ event: image, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const triggers = f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
    assert.equal(triggers.find(row => row.source.imMessageKey.endsWith('om-card')).policy.msgType, 'interactive')
    assert.equal(triggers.find(row => row.source.imMessageKey.endsWith('om-image')).dropped, 'forward-unavailable')
    assert.equal(f.prompts.length, 1)
    assert.match(f.prompts[0].text, /外部.*数据/)
    assert.match(f.store.db.prepare('SELECT value FROM outbox').all().map(row => JSON.parse(row.value)).find(row => row.kind === 'reply').body, /未创建任务/)
  } finally { f.cleanup() }
})

test('a placeholder card is read back and admitted only with its verified complete JSON', async () => {
  const f = fixture()
  try {
    const placeholder = { type: 'message', attrs: {}, children: [{ type: 'raw',
      attrs: { platform: 'lark', type: 'interactive' },
      children: [{ type: 'text', attrs: { content: '[卡片消息]' }, children: [] }] }] }
    const card = { elements: [{ tag: 'div', text: { tag: 'plain_text', content: '完整卡片 CARD_READBACK_END' } }] }
    const complete = { type: 'message', attrs: {}, children: [{ type: 'raw',
      attrs: { platform: 'lark', type: 'interactive', data: card },
      children: [{ type: 'text', attrs: { content: '完整卡片 CARD_READBACK_END' }, children: [] }] }] }
    const event = f.makeEvent({ id: 'om-card-placeholder', text: '[卡片消息]', content: placeholder,
      read: async () => ({ id: 'om-card-placeholder', chat: { id: 'oc-test' }, content: complete,
        raw: { message_id: 'om-card-placeholder', chat_id: 'oc-test', msg_type: 'interactive', body: { content: JSON.stringify(card) } } }) })
    await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    const trigger = JSON.parse(f.store.db.prepare('SELECT value FROM trigger').get().value)
    assert.equal(trigger.dropped, undefined)
    assert.equal(trigger.policy.msgType, 'interactive')
    assert.match(trigger.message, /CARD_READBACK_END/)
    assert.equal(f.prompts.length, 1)
    assert.equal(f.router.queryTasks().length, 0)
  } finally { f.cleanup() }
})

test('card readback rejects changed JSON, another chat, deleted cards and concealed media', async () => {
  const f = fixture()
  try {
    const placeholder = { type: 'message', attrs: {}, children: [{ type: 'raw', attrs: { type: 'interactive' },
      children: [{ type: 'text', attrs: { content: '[卡片消息]' }, children: [] }] }] }
    const data = { title: '原卡片' }
    const cardContent = value => ({ type: 'message', attrs: {}, children: [{ type: 'raw',
      attrs: { type: 'interactive', data: value }, children: [{ type: 'text', attrs: { content: '原卡片' }, children: [] }] }] })
    for (const kind of ['changed', 'chat', 'deleted', 'media']) {
      const id = 'om-card-' + kind
      const actual = kind === 'media' ? { title: '原卡片', image_key: 'img-private' } : data
      const raw = { message_id: id, chat_id: kind === 'chat' ? 'oc-other' : 'oc-test', msg_type: 'interactive',
        ...(kind === 'deleted' && { deleted: true }), body: { content: JSON.stringify(kind === 'changed' ? { title: '变更' } : actual) } }
      const event = f.makeEvent({ id, text: '[卡片消息]', content: placeholder,
        read: async () => ({ id, chat: { id: 'oc-test' }, content: cardContent(actual), raw }) })
      await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    }
    await f.router.tick()
    const triggers = f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
    assert.equal(triggers.filter(trigger => trigger.dropped === 'forward-unavailable').length, 4)
    assert.equal(f.prompts.length, 0)
    assert.equal(f.router.queryTasks().length, 0)
  } finally { f.cleanup() }
})

test('placeholder cards and unresolved nested forwards cannot become tasks', async () => {
  const f = fixture()
  try {
    const placeholder = { type: 'message', attrs: {}, children: [{ type: 'raw', attrs: { type: 'interactive' }, children: [{ type: 'text', attrs: { content: '[卡片消息]' }, children: [] }] }] }
    const nested = { type: 'message', attrs: {}, children: [{ type: 'forward', attrs: { id: 'outer' }, children: [{ type: 'text', attrs: { content: '[合并转发 #inner]' }, children: [] }] }] }
    const hiddenImage = { type: 'message', attrs: {}, children: [{ type: 'raw', attrs: { type: 'interactive',
      data: { elements: [{ tag: 'img', img_key: 'img-fixture', alt: { content: '截图' } }] } },
    children: [{ type: 'text', attrs: { content: '[image: 截图]' }, children: [] }] }] }
    for (const [id, content] of [['om-placeholder', placeholder], ['om-nested', nested], ['om-hidden-image', hiddenImage]]) {
      const event = f.makeEvent({ id, text: '请处理', content, read: async () => ({ content }) })
      await handleOfficialImMessage({ event, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    }
    await f.router.tick()
    assert.equal(f.prompts.length, 0)
    const triggers = f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
    assert.equal(triggers.filter(row => row.dropped === 'forward-unavailable').length, 3)
  } finally { f.cleanup() }
})

test('only a verified plain-text quote accompanies the user request as external data', async () => {
  const f = fixture()
  try {
    const plain = { type: 'message', attrs: {}, children: [{ type: 'p', attrs: {}, children: [{ type: 'text', attrs: { content: '引用原文' }, children: [] }] }] }
    const quoted = { id: 'om-quoted', chat: { id: 'oc-test' }, content: plain,
      raw: { message_id: 'om-quoted', chat_id: 'oc-test', msg_type: 'text', body: { content: JSON.stringify({ text: '引用原文' }) } } }
    const good = f.makeEvent({ id: 'om-quote-good', text: '请整理引用', read: async () => quoted })
    good.message.quote = { key: 'lark:fixture|om-quoted', text: '引用原文' }
    await handleOfficialImMessage({ event: good, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    const missing = f.makeEvent({ id: 'om-quote-missing', text: '按引用处理' })
    missing.message.quote = { key: 'lark:fixture|om-missing' }
    await handleOfficialImMessage({ event: missing, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    const changed = f.makeEvent({ id: 'om-quote-changed', text: '按引用处理', read: async () => quoted })
    changed.message.quote = { key: 'lark:fixture|om-quoted', text: '旧内容' }
    await handleOfficialImMessage({ event: changed, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    const extra = f.makeEvent({ id: 'om-quote-extra', text: '按引用处理', read: async () => ({ ...quoted,
      raw: { ...quoted.raw, body: { content: JSON.stringify({ text: '引用原文', hidden: 'unprojected' }) } } }) })
    extra.message.quote = { key: 'lark:fixture|om-quoted', text: '引用原文' }
    await handleOfficialImMessage({ event: extra, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    assert.equal(f.prompts.length, 1)
    assert.match(f.prompts[0].text, /引用原文/)
    assert.match(f.prompts[0].text, /外部.*数据/)
    const triggers = f.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(row.value))
    assert.equal(triggers.filter(row => row.dropped === 'forward-unavailable').length, 3)
    assert.equal(triggers.find(row => row.source?.imMessageKey?.endsWith('|om-quote-good')).source.hasQuote, true)
  } finally { f.cleanup() }
})

test('a switched workspace L2 receives Feishu analysis followups and forwards them to the original worker', async () => {
  const f = workspaceImFixture()
  try {
    const [owner] = f.owners
    const root = f.makeRoot('alpha', 'om_continuity_analysis')
    await f.inbound(root)
    await f.router.tick()
    const work = await f.toolSession(owner, f.prompts[0]).start({ title: 'Original analysis' })
    const archived = new Set()
    const existing = new Set([owner.sessionId])
    f.sessions.isArchived = id => archived.has(id)
    const switcher = new OwnerSwitch({
      store: f.router.store, registry: f.router.registry, now: f.router.now,
      buildFacts: async () => 'Existing ' + work.ticketId,
      sessions: {
        status: async ({ sessionId }) => existing.has(sessionId) ? 'idle' : 'missing',
        create: async ({ sessionId }) => { existing.add(sessionId); return { sessionId, agentPreset: 'hub-bot-owner' } },
        prompt: async () => ({ accepted: true }),
        archive: async ({ sessionId }) => archived.add(sessionId),
        isArchived: f.sessions.isArchived,
      },
    })
    f.router.ownerSwitch = switcher
    const message = (id, text, mentioned = false) => {
      const event = f.makeRoot('alpha', id, text, mentioned)
      event.message.thread = { ...root.message.thread }
      Object.assign(event.message.referrer, { rootId: root.message.thread.root, threadId: root.message.thread.id })
      return event
    }
    assert.equal((await f.inbound(message('om_continuity_switch', '/hub-switch wait ' + owner.id, true))).kind, 'handled')
    await switcher.tick()
    await switcher.tick()
    assert.equal(switcher.list({ ownerId: owner.id })[0].status, 'completed')
    assert(archived.has(owner.sessionId))
    f.restart()
    const current = f.router.registry.get(owner.id)
    const stranger = message('om_continuity_stranger', 'Forbidden')
    stranger.message.sender.id = 'ou-other'
    assert.equal((await f.inbound(stranger)).kind, 'ignored')
    const supplemental = message('om_continuity_after_switch', 'Please recheck this exact result.')
    assert.equal((await f.inbound(supplemental)).kind, 'handled')
    await f.router.tick()
    const intake = f.prompts.find(row => row.text.includes('Please recheck this exact result.'))
    assert.equal(intake?.sessionId, current.sessionId)
    assert.equal(f.router.workspaceFeishuWorkerScope(work.sessionId)?.owner?.sessionId, current.sessionId)
    const triggerRef = /feishu-[a-f0-9]{64}/.exec(intake.text)[0]
    await f.toolSession(current, intake).execute('submit_feishu_followup', { triggerRef, summary: 'Recheck the original result' })
    f.restart()
    await f.inbound(supplemental)
    await f.router.tick()
    await f.deliver()
    const followups = f.prompts.filter(row => row.text.includes('[hub-bot 飞书原分析补充]'))
    assert.deepEqual(followups.map(row => row.sessionId), [work.sessionId])
    assert.equal(f.router.queryTasks({}).length, 1)
    assert.ok(!f.sent.some(row => row.body.includes?.('未送入 DSH')))
  } finally { f.cleanup() }
})

test('workspace result digest reconciles a previous owner admission before following its replacement', async () => {
  for (const verdict of ['accepted', 'not-accepted', 'unknown']) {
    const f = workspaceImFixture()
    try {
      const [owner] = f.owners
      const root = f.makeRoot('alpha', 'om_notice_' + verdict)
      await f.inbound(root)
      await f.router.tick()
      const work = await f.toolSession(owner, f.prompts[0]).start({ title: 'Original analysis' })
      await f.router.reportBackground({ ticketId: work.ticketId, sessionId: work.sessionId,
        summary: 'Original conclusion', evidence: 'Original evidence' })
      const digest = f.router.listOutbox().find(row => row.kind === 'digest' && row.ticketId === work.ticketId && row.reviewVersion)
      assert.ok(digest)
      f.router.store.db.prepare("UPDATE outbox SET value = json_set(value, '$.admissionState', 'unconfirmed') WHERE id = ?").run(digest.id)
      let receipt = verdict === 'accepted' ? true : verdict === 'not-accepted' ? false : undefined
      f.sessions.hasPromptReceipt = async ({ sessionId, requestId }) => {
        assert.equal(sessionId, owner.sessionId)
        assert.equal(requestId, digest.requestId)
        return receipt
      }
      f.router.registry.bindSession(owner.id, 'session-alpha-replacement')
      f.restart()
      await f.router.tick()
      if (verdict === 'unknown') {
        assert.equal(f.router.listOutbox().find(row => row.id === digest.id).state, 'queued')
        assert.ok(!f.prompts.some(row => row.requestId === digest.requestId))
        receipt = false
        f.advance(6000)
        f.restart()
        await f.router.tick()
      }
      const row = f.router.listOutbox().find(item => item.id === digest.id)
      assert.equal(row.state, 'sent')
      const sent = f.prompts.filter(item => item.requestId === digest.requestId)
      if (verdict === 'accepted') {
        assert.equal(sent.length, 0)
        assert.equal(row.to, 'session:' + owner.sessionId)
      } else {
        assert.deepEqual(sent.map(item => item.sessionId), ['session-alpha-replacement'])
        assert.equal(row.sessionId, 'session-alpha-replacement')
        assert.equal(f.router.isWorkspaceResultNotice({ ticketId: work.ticketId, round: 1, ownerId: owner.id,
          sessionId: row.sessionId, requestId: row.requestId }), true)
      }
      f.restart()
      await f.router.tick()
      assert.equal(f.prompts.filter(item => item.requestId === digest.requestId).length, sent.length)
    } finally { f.cleanup() }
  }
})
