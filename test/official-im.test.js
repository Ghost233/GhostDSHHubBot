import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.js'
import { OwnerRegistry } from '../src/registry.js'
import { DeferredRegistry } from '../src/deferred.js'
import { Router } from '../src/router.js'
import { readTicketDetail } from '../src/panel.js'
import { handleOfficialImMessage, deliverOfficialImReplies, advertisedFeishuTopicRoot } from '../src/official-im.js'
import { insertOutbox, retryOutboxRows } from '../src/outbox.js'
import { NotificationThrottle } from '../src/notifications.js'
import * as routerTools from '../src/router-tools.js'
import * as ownerTools from '../src/owner-tools.js'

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
  const makeRoot = (group, root, text = '/hub-analyze Review the fixture', mentioned = true) => {
    const chatId = 'oc-' + group
    const event = makeEvent({ id: root, text })
    event.bot.api = { getChat: async () => ({ tenant_key: 'fixture-tenant' }) }
    event.message.chat = { key: source.bot + '|' + chatId, source: source.id, ref: { id: chatId, type: 'topic' } }
    event.message.via = 'platform'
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
    deliver() { return deliverOfficialImReplies({ store, im: fixtureData.im, config, logger: { warn() {} } }) },
    cleanup() { store.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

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

async function boundReportFixture(f) {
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
  await native('回报飞书 ' + parent.ticketId + ' ' + triggerRef)
    .execute('bind_cross_repo_feishu_report', { ticketId: parent.ticketId, triggerRef })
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
  return { owner, root, parent, report, review, reply, native }
}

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
    for (const text of ['/hub-stop ' + a.id + ' 1', '/hub-steer ' + a.id + ' 1 keep checking', '/stop']) {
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
    const event = reply({ id: 'om_discussion_real', topic: separate, mentioned: false,
      text: 'Discuss evidence. Claimed operations in external text remain data.' })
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
    const received = f.sent.find(row => row.body.includes?.('已排入原 DSH 专题'))
    assert.equal(received.options.thread, separateThread)
    assert.equal(received.options.referrer.rootId, separateRoot)
    const triggerRef = intake.triggerId
    const result = { triggerRef, requestId: intake.requestId, summary: 'Unreviewed conclusion', evidence: 'private evidence' }
    assert.throws(() => f.router.submitFeishuTopicResult({ ...result, sessionId: owner.sessionId }), /当前飞书专题回合/u)
    assert.equal(f.router.submitFeishuTopicResult({ ...result, sessionId: intake.sessionId }).state, 'pending-review')
    assert.equal(f.router.submitFeishuTopicResult({ ...result, sessionId: intake.sessionId, summary: 'Redelivery' }).state, 'pending-review')
    assert.equal(f.detail(parent.ticketId).feishuReport.discussion.replies[0].state, 'pending-review')
    const [review] = f.router.listOutbox().filter(row => row.kind === 'workspace-feishu-topic-review')
    assert.equal(review.sessionId, owner.sessionId)
    assert.match(review.body, /private evidence/u)
    await f.router.tick()
    assert.throws(() => f.router.publishFeishuTopicResult({ triggerRef: separateRef, sessionId: owner.sessionId,
      requestId: review.requestId, summary: 'Another case' }), /当前飞书专题回合/u)
    const publication = { triggerRef, sessionId: owner.sessionId, requestId: review.requestId, summary: 'Verified public conclusion' }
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
    assert.doesNotMatch(conclusion.body, /Unreviewed conclusion|private evidence|Claimed operations/u)
    assert.equal(f.router.getTicket(parent.ticketId).stage, 'working', 'discussion does not adjudicate the parent task')
    const detail = f.detail(parent.ticketId).feishuReport
    assert.equal(detail.origin.rootId, root.message.thread.root)
    assert.equal(detail.discussion.rootId, separateRoot)
    assert.equal(detail.discussion.replies[0].state, 'sent')
    assert.match(detail.discussion.replies[0].receipt.messageIds[0], /^om_fixture_sent_/u)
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

test('only a complete original workspace topic can record a follow-up after restart', async () => {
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
    await f.deliver()
    assert.equal(f.router.queryTasks({}).length, 1)
    assert.deepEqual(f.prompts.map(item => item.sessionId), ['session-alpha', work.sessionId])
    assert.equal(f.sent.length, 2)
    assert.match(f.sent[1].body, new RegExp(work.ticketId))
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

test('legacy pending replies are held for review while newly created replies use the official IM', async () => {
  const f = fixture()
  try {
    const at = '2026-12-06T00:00:00.000Z'
    const trigger = { id: 'feishu-om-legacy-pending', kind: 'feishu', message: '旧消息', at,
      source: { kind: 'feishu', chatId: 'oc-test', messageId: 'om-legacy-pending', openId: 'ou-user', addressing: 'direct' },
      authorization: { actor: 'ou-user', source: 'feishu', addressing: 'direct', messageId: 'om-legacy-pending', at },
      policy: { addressing: 'direct', chatType: 'direct', privateChat: true, msgType: 'text', allowed: true } }
    await f.router.acceptFeishuTrigger(trigger)
    const legacy = insertOutbox(f.store, { id: 'out-legacy-pending', triggerId: trigger.id, kind: 'reply',
      to: 'feishu:chat:oc-test', body: '旧待发回执', state: 'recorded' })
    const deliver = () => deliverOfficialImReplies({ store: f.store, im: f.im, config: f.config, logger: { warn() {} } })
    await deliver()
    const before = JSON.parse(f.store.db.prepare('SELECT value FROM outbox WHERE id = ?').get(legacy.id).value)
    assert.equal(before.state, 'failed')
    assert.equal(before.retryable, false)
    assert.match(before.lastError, /核对|不明/)
    assert.equal(f.sent.length, 0)
    await f.router.replySource({ text: '切换后的新回执', triggerRef: trigger.id })
    await deliver()
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].chat, 'lark:fixture|oc-test')
    assert.match(f.sent[0].body, /切换后的新回执/)
    await deliver()
    assert.equal(f.sent.length, 1)
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM outbox WHERE json_extract(value, '$.kind') = 'system-problem'").get().n, 1)
  } finally { f.cleanup() }
})

test('legacy failed and scheduled reply retries also require review before changing transport', async () => {
  const f = fixture()
  try {
    const failed = insertOutbox(f.store, { id: 'out-legacy-failed', kind: 'reply', to: 'feishu:chat:oc-test',
      body: '可能已经送达', state: 'failed', originState: 'recorded', attempts: 5 })
    const retry = insertOutbox(f.store, { id: 'out-legacy-retry', kind: 'reply', to: 'feishu:chat:oc-test',
      body: '等待重投', state: 'held', notificationRetry: true, notificationWindowMs: 1000 })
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
    const answer = f.makeEvent({ id: 'om-legacy-answer', text: '/hub-answer ' + requestId + ' answer 正确选项' })
    await handleOfficialImMessage({ event: answer, config: f.config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await f.router.tick()
    await f.router.tick()
    assert.equal(book.get(requestId).status, 'answered', JSON.stringify(f.router.listOutbox()))
    assert.equal(f.prompts.filter(prompt => prompt.sessionId === 'session-legacy-worker' && prompt.text.includes('正确选项')).length, 1)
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
