/**
 * 负责人工具插件的观测面回归 (issue #34, v2 原生阶段一 · S03 stage01-fork)。
 *
 * RED first：fork 是重操作，切点（dsh-api-session-controller SessionForkRequest.atSeq，含边界）必须由代码可核验地
 * 交给模型 —— 证据 docs/evidence-task-7.md L63 记录过活实证缺陷：read_session 返回的消息不含事件 seq，L2 只能
 * 缺省 fork，拿不出「污染前」的精确切点。
 *
 * 本文件是本缺陷的第一条观测驱动回归：经真实插件边界（src/owner-tools.js 的 apply(ctx) 注册 read_session），
 * 对着一个假装的 Session Controller（page() 返回 DSH 真实转录页形状 record.event.{type,seq,data.message}，
 * seq 为真实数字）调用工具，断言工具结果里能观察到页面上真实的事件序号，且该序号可作为 buildForkAction 的
 * atSeq 被接受（合法含边界）。
 *
 * 只断言行为（事件序号可观测且可用作切点），不预设新的输出 schema —— 先让行为成立，形状后定。
 * 本文件同时承载同一批的身份收口回归（issue #34）：调用方必须是「当前绑定」的负责人会话、
 * 负责人实例（当前/历史/已回收）永远不是 L3 执行目标 —— 均为行为断言，不锁实现细节。
 *
 * RED first regression for issue #34: an owner reading a transcript page through the real registered
 * `read_session` tool must be able to observe the page's REAL event seq values and use one of them as the
 * inclusive fork boundary (`atSeq`) accepted by `buildForkAction`. The assertion is behavioral (the seq is
 * observable and usable), not a prescribed output schema.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.js'
import { OwnerRegistry } from '../src/registry.js'
import { Router } from '../src/router.js'
import { DeferredRegistry } from '../src/deferred.js'
import { readOwnerWorkspace, readTicketDetail } from '../src/panel.js'
import { listOwnerFactIndex, readOwnerFactDetail } from '../src/owner-facts.js'
import { insertOutbox } from '../src/outbox.js'
import { handleOfficialImMessage, deliverOfficialImReplies } from '../src/official-im.js'
import { buildForkAction, forkConfirmText, FORK_ACTION_TYPE } from '../src/fork.js'
import * as ownerTools from '../src/owner-tools.js'
import { runtimeRequire } from '../scripts/test-runtime.mjs'

/** registry+router over a fresh tmp store with a real owner (identity/cwd guards stay genuine). */
function fixture({ legacyWorker = false, workspaceOwner = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-bot-owner-tools-'))
  const store = new Store(dir)
  const registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
  registry.ensureChief({ cwd: '/Volumes/home', workspace: 'Ghost233HomeRepo' })
  const owner = workspaceOwner
    ? registry.configureWorkspace({ workspaceId: 'ws-native', workspace: 'W', cwd: '/Volumes/home/W',
      repositories: [{ name: 'Repo', cwd: '/Volumes/home/Repo' }] })
    : registry.create({ kind: 'repo', workspace: 'W', cwd: '/Volumes/home/W' })
  // 负责人身份 = 会话 id（dsh-agent 保持 agent.id === session.id）：必须有一条真实的「当前绑定」，
  // 否则 callerOwner 按设计拒绝一切调用。这里绑定的是注册表真身，不是测试假造的旁路。
  const ownerSessionId = 'session-owner-l2'
  registry.bindSession(owner.id, ownerSessionId)
  const archived = new Set()
  const forks = []
  const sessions = {
    create: async () => ({ sessionId: 'session-unused' }),
    prompt: async () => ({ accepted: true }),
    isArchived: sessionId => archived.has(sessionId),
    fork: async request => { forks.push(request); return { sessionId: 'session-forked-worker' } },
    workerInfo: async sessionId => sessionId === 'session-w1' ? { cwd: join(owner.cwd, 'worker') } : undefined,
  }
  const now = () => '2026-11-15T00:00:00.000Z'
  const router = new Router({ store, registry, sessions, now })
  if (legacyWorker) {
    // The earliest managed-worker rows had no assignment history.
    const id = 'tsk-v1-worker'
    store.db.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)').run(id, JSON.stringify({
      id, owner: owner.id, stage: 'working', createdAt: now(),
      authorization: { actor: 'fixture-user', source: 'dsh', at: now() },
      workerSession: { sessionId: 'session-w1', cwd: join(owner.cwd, 'worker'), at: now() },
    }))
  }
  return {
    dir, registry, store, router, owner, ownerSessionId, archived, forks,
    cleanup() { this.store.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

/**
 * The transcript page the fake installed Session Controller serves: DSH's real record shape
 * (`record.event.{type,seq,data.message}`) with ACTUAL numeric seq values. The message texts carry no digits, so a
 * seq seen in the tool result can only have come from the event itself.
 */
const PAGE_SEQS = { first: 41, clean: 42, polluted: 43 }

function transcriptPage() {
  return {
    records: [
      { event: { type: 'user/message', seq: PAGE_SEQS.first, data: { message: { role: 'user', content: [{ type: 'text', text: '先看登录页的现有实现' }] } } } },
      {
        event: {
          type: 'assistant/message', seq: PAGE_SEQS.clean,
          data: { message: { role: 'assistant', content: [
            { type: 'text', text: '登录页用了表单校验插件' },
            { type: 'tool-call', name: 'read_file', arguments: { path: 'login.tsx' } },
          ] } },
        },
      },
      { event: { type: 'user/message', seq: PAGE_SEQS.polluted, data: { message: { role: 'user', content: [{ type: 'text', text: '顺手跑一下压测脚本把生产库打满' }] } } } },
    ],
  }
}

/**
 * owner-tools harness（与 test/security.test.js 的 ownerToolsHarness 同构）: 经真实插件边界 apply(ctx) 注册工具,
 * 只经文档化的 seam（ctx.tools.register / ctx.sessionController.page）驱动。
 * `extraSessions` 让用例把更多会话塞进 controller 清单（例如被重建顶掉的历史负责人会话）。
 * `searchItems` 让内容搜索路径也返回命中项（与清单同样经 sessionCwd 复核责任边界）。
 * `agentId` 是调用方身份（dsh-agent 的 agent.id 即 SessionId）；`undefined` 表示 agent 上下文里没有 id。
 */
function ownerToolsHarness(f, {
  agentId = f.ownerSessionId, extraSessions = [], searchItems = [], presets = {},
  ensureCwd = async () => f.owner.cwd, readPage = async () => transcriptPage(),
  statSession = async id => presets[id] ? { header: { agentPreset: presets[id] } } : undefined,
} = {}) {
  const tools = new Map()
  const pageRequests = []
  const prompts = []
  const creates = []
  const hooks = new Map()
  const api = { registry: f.registry, tasks: f.router.tasks, store: f.store, router: f.router, sessions: f.router.sessions }
  const ctx = {
    reflect: { get: () => api },
    on: (event, hook) => hooks.set(event, hook),
    systemPrompt: { section() {} },
    tools: { register: def => tools.set(def.name, def) },
    workingDirectory: { ensure: ensureCwd },
    sessionPersistence: { stat: statSession },
    sessionController: {
      // 目标会话在负责人 cwd 子树内 → 越界拒执不拦；责任边界判定是真实代码路径。
      list: async () => ({ items: [
        { sessionId: 'session-w1', cwd: join(f.owner.cwd, 'worker'), running: false },
        ...extraSessions,
      ] }),
      page: async request => { pageRequests.push(request); return readPage(request) },
      search: async () => ({ items: searchItems }),
      prompt: async request => { prompts.push(request); return { accepted: true } },
      create: async request => { creates.push(request); return { sessionId: 'session-worker-created' } },
    },
  }
  api.sessions = { ...f.router.sessions, prompt: ({ signal, ...request }) => ctx.sessionController.prompt({ ...request, content: [{ type: 'text', text: request.text }] }, signal) }
  ownerTools.apply(ctx)
  let call = 0
  const exec = { agent: agentId === undefined ? {} : { id: agentId }, signal: new AbortController().signal,
    get callId() { return 'fixture-call-' + ++call } }
  return { ctx, tools, pageRequests, prompts, creates, exec, hooks }
}

test('native retries of an official IM turn keep its tool restrictions after its owner binding changes', async t => {
  const f = fixture({ workspaceOwner: true })
  t.after(() => f.cleanup())
  const { hooks } = ownerToolsHarness(f)
  const triggerId = 'feishu-fixture-retry', requestId = 'hub-bot-workspace-' + triggerId
  const trigger = { id: triggerId, ownerId: f.owner.id, source: { workspaceFeishu: { rootTriggerId: triggerId } },
    intakeAttemptSessionId: f.ownerSessionId }
  f.store.db.prepare('INSERT INTO trigger (id, value, at) VALUES (?, ?, ?)').run(triggerId, JSON.stringify(trigger), f.router.now())
  insertOutbox(f.store, { id: 'out-workspace-inbox-' + triggerId, kind: 'workspace-feishu-inbox', state: 'sent',
    triggerId, requestId, to: 'session:' + f.ownerSessionId, sessionId: f.ownerSessionId, body: 'synthetic read-only request' })
  f.router.config.feishu = { workspaceBindings: [] }
  const input = (seq, source) => ({ seq, type: 'user/message', data: { message: { source } } })
  const original = [{ seq: 1, type: 'turn/start' }, input(2, { kind: 'user', rpcId: requestId })]
  const run = (events, name = 'write') => hooks.get('tools/pre-execute')({ name,
    agent: { id: f.ownerSessionId, session: { seq: events.at(-1).seq + 1, readEvents: async () => events } } }, () => 'downstream')
  assert.equal((await run(original)).kind, 'deny')
  const retry = [...original, { seq: 3, type: 'turn/start' }, input(4, { kind: 'retry', rpcId: 'native-retry' })]
  assert.equal((await run(retry)).kind, 'deny')
  assert.equal(await run([...retry, { seq: 5, type: 'turn/start' }, input(6, { kind: 'user', rpcId: 'fresh-native' })]), 'downstream')
  f.registry.bindSession(f.owner.id, 'replacement-owner')
  delete f.router.config.feishu.workspaceBindings
  assert.equal((await run(retry, 'start_local_analysis')).kind, 'deny')
})

test('a workspace owner can create native sessions in both bound repositories but not a different repository', async () => {
  const f = fixture()
  try {
    f.registry.bindSession(f.owner.id, 'legacy-owner')
    f.owner = f.registry.configureWorkspace({ workspaceId: 'ws-a', workspace: 'Workspace A', cwd: '/Volumes/home/workspace-a',
      repositories: [{ name: 'Alpha', cwd: '/Volumes/home/Alpha' }, { name: 'Beta', cwd: '/Volumes/home/Beta' }] })
    f.registry.bindSession(f.owner.id, f.ownerSessionId)
    const h = ownerToolsHarness(f)
    await h.tools.get('create_session').execute({ cwd: '/Volumes/home/Alpha' }, h.exec)
    await h.tools.get('create_session').execute({ cwd: '/Volumes/home/Beta/subdir' }, h.exec)
    await assert.rejects(h.tools.get('create_session').execute({ cwd: '/Volumes/home/Other' }, h.exec), /outside this/)
    assert.deepEqual(h.creates.map(request => request.cwd), ['/Volumes/home/Alpha', '/Volumes/home/Beta/subdir'])
  } finally { f.cleanup() }
})

test('a direct native L2 instruction opens one tracked local analysis and its evidence returns to the originating session', async () => {
  const f = fixture({ workspaceOwner: true })
  try {
    const persisted = new Map(), prompts = []
    Object.assign(f.router.sessions, {
      defaultPreset: async () => 'standard',
      inspectCreated: async sessionId => persisted.get(sessionId) ?? null,
      async create({ sessionId, cwd }) {
        persisted.set(sessionId, { cwd, workspaceId: null, agentPreset: 'standard' })
        return { sessionId, agentPreset: 'standard' }
      },
      async prompt(request) { prompts.push(request); return { accepted: true } },
    })
    const h = ownerToolsHarness(f)
    const start = h.tools.get('start_local_analysis')
    const instruction = { title: 'Analyze fixture', assignment: 'Inspect the fixture repo in a separate session.', cwd: '/Volumes/home/Repo' }
    const source = rpcId => ({
      seq: 12, readEvents: async () => [{ type: 'turn/start', seq: 10 },
        { type: 'user/message', seq: 11, data: { source: { kind: 'user', rpcId } } }],
    })
    h.exec.agent.session = source('hub-bot-internal-fixture')
    await assert.rejects(start.execute(instruction, h.exec), /direct native|原生/)
    assert.equal(f.router.queryTasks({}).length, 0)
    h.exec.agent.session = source('native-fixture-request')
    await assert.rejects(start.execute({ ...instruction, cwd: '/Volumes/home/Other' }, h.exec), /outside the current workspace/)
    assert.equal(f.router.queryTasks({}).length, 0)
    assert.equal(persisted.size, 0)
    const first = await start.execute(instruction, h.exec)
    const duplicate = await start.execute(instruction, h.exec)
    assert.deepEqual(duplicate, first)
    assert.equal(f.router.queryTasks({}).length, 1)
    const ticket = f.router.getTicket(first.ticketId)
    assert.equal(ticket.owner, f.owner.id)
    assert.equal(ticket.stage, 'working')
    assert.equal(ticket.workerSession.sessionId, first.sessionId)
    assert.equal(persisted.size, 1)
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].sessionId, first.sessionId)
    assert.match(prompts[0].text, /Inspect the fixture repo in a separate session/)
    assert.equal(f.registry.get('chief').sessionId, null)
    assert.equal(f.router.getTrigger(ticket.triggerId).source.repo, undefined)

    const report = { ticketId: first.ticketId, summary: 'Fixture analyzed.', evidence: 'fixture.txt line 4' }
    await assert.rejects(f.router.reportBackground({ ...report, sessionId: f.ownerSessionId }), /bound worker/)
    await assert.rejects(f.router.reportBackground({ ...report, evidence: '', sessionId: first.sessionId }), /Provide evidence/)
    assert.equal(f.router.isReportWorker(first.sessionId), true)
    await f.router.reportBackground({ ...report, sessionId: first.sessionId })
    assert.equal(f.router.getTicket(first.ticketId).report.evidence, report.evidence)
    await f.router.tick()
    assert.deepEqual(prompts.map(item => item.sessionId), [first.sessionId, f.ownerSessionId])
    assert.match(prompts[1].text, /Fixture analyzed.*fixture\.txt line 4/s)
    assert.equal(f.registry.get('chief').sessionId, null)
  } finally { f.cleanup() }
})

test('a native L2 proposal opens one titled workspace session only after the original panel approval', async () => {
  const f = fixture({ workspaceOwner: true })
  try {
    const created = new Map()
    f.router.placer = { ownerWorkspace: async owner => ({ workspaceId: owner.workspaceId }) }
    f.router.installDeferred(new DeferredRegistry({ store: f.store, tasks: f.router.tasks, now: f.router.now, owners: f.registry }))
    Object.assign(f.router.sessions, {
      defaultPreset: async () => 'standard',
      inspectCreated: async sessionId => created.get(sessionId) ?? null,
      async create({ sessionId, workspaceId }) {
        created.set(sessionId, { cwd: f.owner.cwd, workspaceId, agentPreset: 'standard' })
        return { sessionId, agentPreset: 'standard' }
      },
      async rename({ sessionId, title }) {
        created.get(sessionId).title = title
        return { title }
      },
    })
    const h = ownerToolsHarness(f)
    h.exec.agent.session = { seq: 12, readEvents: async () => [{ type: 'turn/start', seq: 10 },
      { type: 'user/message', seq: 11, data: { source: { kind: 'user', rpcId: 'native-topic-proposal' } } }] }
    const propose = args => h.tools.get('propose_topic_type').execute(args, h.exec)
    const list = () => h.tools.get('list_topic_types').execute({}, h.exec)
    const proposal = await propose({ typeKey: 'ci-triage', title: 'CI 排查' })
    assert.equal(proposal.state, 'person/confirm')
    assert.deepEqual(await propose({ typeKey: 'ci-triage', title: 'CI 排查' }), proposal)
    assert.equal(f.router.queryTasks({}).length, 1)
    const pending = readTicketDetail({ store: f.store, registry: f.registry, ticketId: proposal.ticketId })
    assert.equal(pending.deferred.requestId, proposal.requestId)
    assert.match(pending.pendingConfirm.text, /CI 排查.*ci-triage/s)
    assert.equal(pending.workerSession, null)
    assert.deepEqual(await list(), { topics: [] })
    const decision = { ticketId: proposal.ticketId, requestId: proposal.requestId, decision: 'approve' }
    await assert.rejects(f.router.resolveDeferred({ ...decision, channel: 'feishu', actor: 'user' }), /authenticated panel/)
    const nativeSource = { sessionId: f.owner.sessionId, rpcId: 'native-topic-approval' }
    await assert.rejects(f.router.resolveDeferred({ ...decision, channel: 'native-topic', nativeSource }), /原.*(主会话|专题)/)
    await assert.rejects(f.router.resolveDeferred({ ...decision, decision: 'answer', text: '同意', channel: 'native-topic', nativeSource }),
      /原.*(主会话|专题)/)
    await assert.rejects(f.router.routeToOwner({ ownerId: f.owner.id, ticketId: proposal.ticketId,
      resolution: 'confirm', message: '确认' }), /deferred request ID/)
    assert.equal(created.size, 0)
    await f.router.resolveDeferred({ ...decision, channel: 'panel' })
    await f.router.tick()
    const [topic] = (await list()).topics
    assert.deepEqual(topic, { typeKey: 'ci-triage', title: 'CI 排查', sessionId: [...created.keys()][0] })
    assert.equal(created.get(topic.sessionId).title, 'CI 排查')
    assert.equal(created.get(topic.sessionId).workspaceId, f.owner.workspaceId)
    const detail = readTicketDetail({ store: f.store, registry: f.registry, ticketId: proposal.ticketId })
    assert.equal(detail.workerSession.sessionId, topic.sessionId)
    await f.router.resolveDeferred({ ...decision, channel: 'panel' })
    await f.router.tick()
    assert.equal(created.size, 1)
    assert.equal(f.registry.get('chief').sessionId, null)
  } finally { f.cleanup() }
})

test('same-type work stays in one native session, returns separate evidence, and survives a store reopen', async () => {
  const f = fixture({ workspaceOwner: true })
  try {
    let time = Date.now()
    const now = () => new Date(time).toISOString()
    const created = new Map(), prompts = [], running = new Set()
    let lostReply, receiptReadable = false
    const sessions = {
      ...f.router.sessions,
      defaultPreset: async () => 'standard',
      inspectCreated: async sessionId => created.get(sessionId) ?? null,
      async create({ sessionId, workspaceId }) {
        assert.equal(created.has(sessionId), false)
        const cwd = [f.owner, secondOwner].find(owner => owner.workspaceId === workspaceId).cwd
        created.set(sessionId, { cwd, workspaceId, agentPreset: 'standard' })
        return { sessionId, agentPreset: 'standard' }
      },
      async rename({ sessionId, title }) {
        created.get(sessionId).title = title
        return { title }
      },
      async isRunning(sessionId) { return running.has(sessionId) },
      async prompt(request) {
        prompts.push(request)
        if (!lostReply && request.sessionId === f.ownerSessionId && request.text.includes('证据 1')) {
          lostReply = request.requestId
          throw new Error('The original L2 admitted the result, but the response was lost.')
        }
        return { accepted: true }
      },
      async hasPromptReceipt({ requestId }) {
        if (requestId === lostReply) return receiptReadable ? true : undefined
        return false
      },
    }
    const secondOwner = f.registry.configureWorkspace({ workspaceId: 'ws-other', workspace: 'Other', cwd: '/Volumes/home/Other', repositories: [] })
    const secondOwnerSessionId = 'session-owner-other'
    f.registry.bindSession(secondOwner.id, secondOwnerSessionId)
    const openRouter = () => {
      f.router = new Router({ store: f.store, registry: f.registry, sessions, now,
        placer: { ownerWorkspace: async owner => ({ workspaceId: owner.workspaceId }) } })
      f.router.installDeferred(new DeferredRegistry({ store: f.store, tasks: f.router.tasks, now, owners: f.registry }))
    }
    const turn = (h, rpcId) => {
      h.exec.agent.session = { seq: 12, readEvents: async () => [{ type: 'turn/start', seq: 10 },
        { type: 'user/message', seq: 11, data: { source: { kind: 'user', rpcId } } }] }
    }
    const key = { typeKey: 'ci-triage' }
    const confirm = async (h, name) => {
      turn(h, 'propose-' + name)
      const proposal = await h.tools.get('propose_topic_type').execute({ ...key, title: 'CI 排查' }, h.exec)
      await f.router.resolveDeferred({ ticketId: proposal.ticketId, requestId: proposal.requestId, decision: 'approve', channel: 'panel' })
      await f.router.tick()
      return (await h.tools.get('list_topic_types').execute({}, h.exec)).topics[0].sessionId
    }
    const start = (h, n) => {
      turn(h, 'item-' + n)
      return h.tools.get('start_topic_analysis').execute({ ...key, title: '事项 ' + n, assignment: '检查样本 ' + n }, h.exec)
    }
    const report = (item, prompt, n, round = 1) => f.router.reportBackground({ ticketId: item.ticketId, sessionId: item.sessionId,
      ...(round !== null && { round }), summary: '结论 ' + n, evidence: '证据 ' + n,
      inputs: [{ seq: 12, source: { kind: 'user', rpcId: prompt.requestId } }] })
    const topicPrompts = () => prompts.filter(item => item.text.startsWith('[hub-bot 专题事项 '))
    openRouter()
    let h = ownerToolsHarness(f)
    await assert.rejects(start(h, 0), /confirmed topic/)
    const topic = await confirm(h, 'first')
    const other = ownerToolsHarness(f, { agentId: secondOwnerSessionId, ensureCwd: async () => secondOwner.cwd })
    const otherTopic = await confirm(other, 'second')
    assert.notEqual(topic, otherTopic)
    const first = await start(h, 1)
    running.add(topic)
    const second = await start(h, 2)
    assert.equal(first.sessionId, topic)
    assert.equal(second.sessionId, topic)
    assert.notEqual(first.ticketId, second.ticketId)
    assert.equal(second.state, 'queued')
    assert.deepEqual(topicPrompts().map(item => item.sessionId), [topic])
    await assert.rejects(report(second, topicPrompts()[0], 2), /active topic|current topic/)
    // A #71 dispatch and prompt can be in progress when the plugin upgrades, without a stored round.
    f.store.db.prepare("UPDATE ticket SET value = json_remove(value, '$.round') WHERE id = ?").run(first.ticketId)
    await report(first, topicPrompts()[0], 1, null)
    await f.router.tick()
    assert.equal(topicPrompts().length, 1)
    assert.ok(lostReply)
    f.store.close()
    f.store = new Store(f.dir)
    f.registry = new OwnerRegistry(f.store, { scratchRoot: join(f.dir, 'scratch') })
    openRouter()
    await f.router.markRestart()
    h = ownerToolsHarness(f)
    running.delete(topic)
    time += 10_000
    await f.router.tick()
    assert.equal(prompts.filter(item => item.requestId === lostReply).length, 1)
    assert.equal(f.router.listOutbox().find(row => row.requestId === lostReply).state, 'queued')
    assert.equal(topicPrompts().length, 2)
    receiptReadable = true
    time += 10_000
    await assert.rejects(report(second, topicPrompts()[0], 2), /active topic|current topic/)
    await report(second, topicPrompts()[1], 2)
    await f.router.tick()
    const details = [first, second].map(item => readTicketDetail({ store: f.store, registry: f.registry, ticketId: item.ticketId }))
    assert.deepEqual(details.map(item => item.report.evidence), ['证据 1', '证据 2'])
    assert.deepEqual(details.map(item => item.workerSession.sessionId), [topic, topic])
    const replies = prompts.filter(item => item.sessionId === f.ownerSessionId)
    assert.equal(replies.length, 2)
    assert.ok(replies[0].text.includes(first.ticketId) && replies[0].text.includes('证据 1') && !replies[0].text.includes(second.ticketId))
    assert.ok(replies[1].text.includes(second.ticketId) && replies[1].text.includes('证据 2') && !replies[1].text.includes(first.ticketId))
    assert.equal(prompts.some(item => item.sessionId === secondOwnerSessionId), false)
    assert.equal(f.router.listOutbox().find(row => row.requestId === lostReply).state, 'sent')
    const third = await start(h, 3)
    assert.equal(third.sessionId, topic)
    assert.equal(topicPrompts().at(-1).sessionId, topic)
    assert.deepEqual([...created.keys()], [topic, otherTopic])
    assert.equal(f.registry.get('chief').sessionId, null)
  } finally { f.cleanup() }
})

test('local analysis recovers lost creation and prompt acknowledgements without creating or accepting twice', async () => {
  const f = fixture({ workspaceOwner: true })
  let time = Date.now()
  const now = () => new Date(time).toISOString()
  try {
    const accepted = new Set(), persisted = new Map(), creates = [], prompts = [], checked = []
    let hideReceipt = true
    const sessions = {
      defaultPreset: async () => 'standard',
      inspectCreated: async sessionId => persisted.get(sessionId) ?? null,
      async create({ sessionId, cwd }) {
        creates.push(sessionId)
        if (persisted.has(sessionId)) throw new Error('fixture would allocate a second ID')
        persisted.set(sessionId, { cwd, workspaceId: null, agentPreset: 'standard' })
        throw new Error('creation response lost')
      },
      async prompt({ sessionId, requestId }) {
        prompts.push({ sessionId, requestId })
        accepted.add(requestId)
        throw new Error('prompt response lost')
      },
      async hasPromptReceipt({ sessionId, requestId }) {
        checked.push({ sessionId, requestId })
        return hideReceipt ? undefined : accepted.has(requestId)
      },
    }
    const createRouter = () => f.router = new Router({ store: f.store, registry: f.registry, sessions, now })
    createRouter()
    const h = ownerToolsHarness(f)
    h.exec.agent.session = { seq: 12, readEvents: async () => [{ type: 'turn/start', seq: 10 },
      { type: 'user/message', seq: 11, data: { source: { kind: 'user', rpcId: 'native-restart' } } }] }
    const start = await h.tools.get('start_local_analysis').execute({
      title: 'Recovery', assignment: 'Analyze local fixture.', cwd: '/Volumes/home/Repo',
    }, h.exec)
    assert.equal(start.state, 'queued')
    assert.equal(start.sessionId, undefined)
    assert.equal(persisted.size, 1)
    assert.deepEqual(prompts, [])
    const restart = async () => {
      time += 10_000
      const router = createRouter()
      await router.markRestart()
      await router.tick()
      return router
    }
    let router = await restart()
    assert.equal(router.getTicket(start.ticketId).workerSession.sessionId, creates[0])
    assert.equal(prompts.length, 1)
    assert.equal(router.getTicket(start.ticketId).lastDelivery.state, 'unconfirmed')
    router = await restart()
    assert.equal(router.listOutbox().find(row => row.ticketId === start.ticketId).state, 'queued')
    assert.deepEqual(checked, prompts)
    hideReceipt = false
    router = await restart()
    assert.equal(router.listOutbox().find(row => row.ticketId === start.ticketId).state, 'sent')
    assert.equal(router.getTicket(start.ticketId).lastDelivery.state, 'sent')
    assert.equal(router.getTicket(start.ticketId).recoveryPending, undefined)
    assert.equal(router.getTicket(start.ticketId).assignments.length, 1)
    assert.equal(creates.length, 1)
    assert.equal(prompts.length, 1)
    assert.ok(checked.every(item => item.sessionId === prompts[0].sessionId && item.requestId === prompts[0].requestId))
    assert.equal(f.registry.get('chief').sessionId, null)
  } finally { f.cleanup() }
})

function crossRepoFixture(f) {
  const repositories = ['RepoA', 'RepoB'].map(name => {
    const cwd = mkdtempSync(join(f.store.stateDir, name + '-'))
    execFileSync('git', ['init', '-q', cwd])
    execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'https://github.com/hub69-fixture/' + name + '.git'])
    return { name, cwd }
  })
  f.owner = f.registry.configureWorkspace({ ...f.owner, repositories })
  return {
    repositories,
    instruction: {
      title: 'One shared fixture request',
      divisions: repositories.map(({ name }) => ({
        repository: 'hub69-fixture/' + name, assignment: 'Implement ' + name,
        deliverable: 'A local fixture change for ' + name, acceptance: 'The ' + name + ' fixture passes',
      })),
    },
  }
}

function nativeInstruction(h, rpcId) {
  h.exec.agent.session = { seq: 12, readEvents: async () => [{ type: 'turn/start', seq: 10 },
    { type: 'user/message', seq: 11, data: { source: { kind: 'user', rpcId } } }] }
}

test('a native L2 instruction persists one parent ticket and independently dispatches two exact repositories', async () => {
  const f = fixture({ workspaceOwner: true })
  let unblock
  try {
    const { repositories, instruction } = crossRepoFixture(f)
    f.owner = f.registry.configureWorkspace({ ...f.owner, repositories: [
      { ...repositories[0], name: 'LocalAliasA' }, repositories[1],
    ] })
    f.router.config.concurrency = { slotsPerOwner: 1 }
    f.router.config.chief = { enabled: false }
    const admitted = await f.router.routeToOwner({ ownerId: f.owner.id, message: 'Existing owner work' })
    const queued = await f.router.routeToOwner({ ownerId: f.owner.id, message: 'Older backlog work' })
    assert.equal(admitted.stage, 'working')
    assert.equal(queued.stage, 'queued')
    const parentTickets = () => f.router.queryTasks({ owner: f.owner.id }).filter(ticket => ticket.id !== admitted.ticketId && ticket.id !== queued.ticketId)
    const persisted = new Map(), prompts = []
    let startA, startB
    const startedA = new Promise(resolve => { startA = resolve })
    const startedB = new Promise(resolve => { startB = resolve })
    const holdA = new Promise(resolve => { unblock = resolve })
    Object.assign(f.router.sessions, {
      defaultPreset: async () => 'standard',
      inspectCreated: async sessionId => persisted.get(sessionId) ?? null,
      async create({ sessionId, cwd }) {
        persisted.set(sessionId, { cwd, workspaceId: null, agentPreset: 'standard' })
        return { sessionId, agentPreset: 'standard' }
      },
      async prompt(request) {
        prompts.push(request)
        if (persisted.get(request.sessionId).cwd === realpathSync(repositories[0].cwd)) {
          startA()
          await holdA
        } else startB()
        return { accepted: true }
      },
    })
    const h = ownerToolsHarness(f)
    const start = h.tools.get('start_cross_repo_task')
    assert.ok(start, 'the bound L2 preset offers cross-repository dispatch')
    nativeInstruction(h, 'hub-bot-auto-fixture')
    await assert.rejects(start.execute(instruction, h.exec), /direct native/)
    nativeInstruction(h, 'native-cross-repo')
    await assert.rejects(start.execute({ ...instruction, divisions: [instruction.divisions[0],
      { ...instruction.divisions[1], repository: 'wrong-owner/RepoB' }] }, h.exec), /repository/i)
    assert.equal(parentTickets().length, 0)
    assert.equal(persisted.size, 0)

    const blocked = start.execute(instruction, h.exec)
    await Promise.race([blocked, Promise.all([startedA, startedB]), new Promise((_resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('RepoB waited for RepoA admission')), 2000)
      timeout.unref()
    })])
    assert.equal(prompts.length, 2)
    assert.equal(parentTickets().length, 1)
    assert.equal(f.router.getTicket(queued.ticketId).stage, 'queued')
    unblock()
    const first = await blocked
    const replay = await start.execute(instruction, h.exec)
    assert.deepEqual(replay, first)
    assert.equal(f.registry.get('chief').sessionId, null)
    assert.equal(persisted.size, 2)
    assert.equal(prompts.length, 2)
    const distinct = new Set(first.divisions.map(division => division.sessionId))
    assert.equal(distinct.size, 2)
    const view = readOwnerWorkspace({ store: f.store, registry: f.registry, ownerId: f.owner.id, timers: [], runs: { runs: [] } })
    assert.deepEqual(new Set(view.tickets.map(ticket => ticket.id)), new Set([first.ticketId, admitted.ticketId, queued.ticketId]))
    const detail = readTicketDetail({ store: f.store, registry: f.registry, ticketId: first.ticketId })
    assert.deepEqual(detail.divisions, first.divisions)
    for (const [index, division] of detail.divisions.entries()) {
      const { repository, assignment, deliverable, acceptance } = instruction.divisions[index]
      assert.deepEqual({ repository: division.repository, assignment: division.assignment, deliverable: division.deliverable,
        acceptance: division.acceptance, round: division.round, stage: division.stage, state: division.state },
      { repository, assignment, deliverable, acceptance, round: 1, stage: 'working', state: 'sent' })
      assert.equal(persisted.get(division.sessionId).cwd, realpathSync(repositories[index].cwd))
      const prompt = prompts.find(row => row.sessionId === division.sessionId)
      assert.ok([detail.id, division.id, repository, assignment, deliverable, acceptance].every(value => prompt.text.includes(value)))
      assert.ok(!prompt.text.includes(instruction.divisions[1 - index].assignment))
    }
  } finally { unblock?.(); f.cleanup() }
})

test('a worker ready report records evidence and wakes the original L2 for a scoped verdict', async () => {
  const f = fixture({ workspaceOwner: true })
  try {
    const { instruction } = crossRepoFixture(f)
    const sessions = new Map(), prompts = []
    Object.assign(f.router.sessions, {
      defaultPreset: async () => 'standard',
      inspectCreated: async sessionId => sessions.get(sessionId) ?? null,
      async create({ sessionId, cwd }) {
        sessions.set(sessionId, { cwd, workspaceId: null, agentPreset: 'standard' })
        return { sessionId, agentPreset: 'standard' }
      },
      async prompt(request) { prompts.push(request); return { accepted: true } },
    })
    const h = ownerToolsHarness(f)
    nativeInstruction(h, 'native-division-review')
    const started = await h.tools.get('start_cross_repo_task').execute(instruction, h.exec)
    const [a, b] = started.divisions
    const summary = 'The RepoA fixture is ready'
    const evidence = 'RepoA fixture transcript #54: 4 passed'
    const workerPrompt = prompts.find(row => row.sessionId === a.sessionId)
    await f.router.reportBackground({ ticketId: a.id, sessionId: a.sessionId, round: a.round, summary, evidence,
      inputs: [{ seq: 11, source: { kind: 'user', rpcId: workerPrompt.requestId } }] })
    const detail = () => readTicketDetail({ store: f.store, registry: f.registry, ticketId: started.ticketId })
    assert.equal(detail().divisions[0].stage, 'person/review')
    assert.equal(detail().divisions[0].report.evidence, evidence)
    assert.equal(detail().divisions[1].stage, 'working')
    await f.router.tick()
    const notice = prompts.find(row => row.sessionId === f.ownerSessionId && row.text.includes('[hub-bot 分工待验收'))
    assert.ok(notice?.text.includes(a.id))
    const review = h.tools.get('review_cross_repo_division')
    const verdict = { ticketId: a.id, round: a.round, decision: 'pass', reason: 'Independently checked transcript #54' }
    nativeInstruction(h, 'hub-bot-unrelated-fixture')
    await assert.rejects(review.execute(verdict, h.exec), /direct native|ready/i)
    nativeInstruction(h, notice.requestId)
    await assert.rejects(review.execute({ ...verdict, ticketId: b.id }, h.exec), /direct native|ready/i)
    const result = await review.execute(verdict, h.exec)
    assert.equal(result.stage, 'done')
    assert.equal(detail().divisions[0].verdict.decision, 'pass')
    assert.equal(detail().stage, 'working')
  } finally { f.cleanup() }
})

test('same-turn ready notices can pass B and return A to its original session, with one recoverable parent result', async () => {
  const f = fixture({ workspaceOwner: true })
  try {
    const { instruction } = crossRepoFixture(f)
    const persisted = new Map(), prompts = [], checked = []
    let time = Date.now()
    let reworkReceipt, summaryReceipt
    const isRework = prompt => prompt.text.includes('· 第 2 轮]')
    const isSummary = prompt => prompt.text.includes('[hub-bot 跨仓工单汇总')
    const sessions = {
      defaultPreset: async () => 'standard',
      inspectCreated: async sessionId => persisted.get(sessionId) ?? null,
      async create({ sessionId, cwd }) {
        assert.ok(!persisted.has(sessionId), 'rework must reuse the original host session')
        persisted.set(sessionId, { cwd, workspaceId: null, agentPreset: 'standard' })
        return { sessionId, agentPreset: 'standard' }
      },
      async prompt(request) {
        const attempt = prompts.filter(row => row.requestId === request.requestId).length
        prompts.push(request)
        if (!attempt && (isRework(request) || isSummary(request))) throw new Error('fixture loses the response')
        return { accepted: true }
      },
      async hasPromptReceipt(request) {
        checked.push(request)
        const attempted = prompts.find(row => row.sessionId === request.sessionId && row.requestId === request.requestId)
        return attempted ? isRework(attempted) ? reworkReceipt : isSummary(attempted) ? summaryReceipt : true : false
      },
    }
    function mount() {
      f.router = new Router({ store: f.store, registry: f.registry, sessions, now: () => new Date(time).toISOString() })
      return ownerToolsHarness(f)
    }
    let h = mount()
    nativeInstruction(h, 'native-verdict-rework')
    const started = await h.tools.get('start_cross_repo_task').execute(instruction, h.exec)
    const [a, b] = started.divisions
    const detail = () => readTicketDetail({ store: f.store, registry: f.registry, ticketId: started.ticketId })
    const report = async (division, summary, { round = division.round, sessionId = division.sessionId, prompt } = {}) => {
      prompt ??= prompts.find(row => row.sessionId === division.sessionId && row.text.includes('第 ' + round + ' 轮]'))
      return f.router.reportBackground({ ticketId: division.id, sessionId, round, summary,
        evidence: summary + ' evidence', inputs: [{ seq: 11, source: { kind: 'user', rpcId: prompt.requestId } }] })
    }
    assert.equal((await report(a, 'wrong worker', { sessionId: b.sessionId })).ignored, true)
    assert.equal(detail().divisions[0].stage, 'working')
    assert.equal((await report(a, 'A draft')).stage, 'person/review')
    assert.equal((await report(a, 'A draft')).duplicate, true)
    assert.equal((await report(a, 'different A draft')).ignored, true)
    assert.equal((await report(b, 'B verified')).stage, 'person/review')
    await f.router.tick()
    const notices = prompts.filter(row => row.sessionId === f.ownerSessionId && row.text.includes('[hub-bot 分工待验收'))
    assert.equal(notices.length, 2)
    h.exec.agent.session = { seq: 14, readEvents: async () => [{ type: 'turn/start', seq: 10 },
      ...notices.map(({ requestId }, index) => ({ type: 'user/message', seq: 11 + index, data: { source: { kind: 'user', rpcId: requestId } } })),
    ] }
    const review = args => h.tools.get('review_cross_repo_division').execute(args, h.exec)
    assert.equal((await review({ ticketId: b.id, round: 1, decision: 'pass', reason: 'Verified B output' })).stage, 'done')
    const bBeforeRework = detail().divisions[1]
    assert.equal((await review({ ticketId: a.id, round: 1, decision: 'needs-decision', reason: 'Check A requirement' })).stage, 'person/review')
    assert.equal(detail().divisions[0].verdict.decision, 'needs-decision')
    const returnA = { ticketId: a.id, round: 1, decision: 'return', reason: 'Verify fixture output A again' }
    assert.deepEqual(await review(returnA), { ticketId: a.id, round: 2, stage: 'working', duplicate: false })
    const rework = prompts.find(isRework)
    assert.equal(rework.sessionId, a.sessionId)
    assert.ok(rework.text.includes(returnA.reason))
    assert.equal(detail().divisions[0].state, 'unconfirmed')
    assert.deepEqual(detail().divisions[1], bBeforeRework)
    assert.equal(detail().stage, 'working')
    assert.equal(prompts.filter(isSummary).length, 0)

    const restart = async () => {
      time += 10_000
      h = mount()
      await f.router.markRestart()
      await f.router.tick()
    }
    await restart()
    nativeInstruction(h, 'native-rework-verdict-replay')
    assert.equal((await review(returnA)).duplicate, true)
    await assert.rejects(review({ ...returnA, reason: 'Different reason' }), /different recorded reason/i)
    assert.deepEqual(prompts.filter(isRework), [rework])
    assert.equal(detail().divisions[0].state, 'unconfirmed')
    assert.equal((await report(a, 'stale A')).ignored, true)
    assert.equal((await report(a, 'attempt to relabel stale A', {
      round: 2, prompt: prompts.find(row => row.sessionId === a.sessionId && row.text.includes('第 1 轮]')),
    })).ignored, true)
    assert.equal(detail().divisions[0].report, undefined)
    assert.ok(checked.some(row => row.requestId === rework.requestId && row.sessionId === a.sessionId))
    reworkReceipt = false
    await restart()
    assert.deepEqual(prompts.filter(isRework), [rework, rework])
    assert.equal(detail().divisions[0].state, 'sent')
    assert.deepEqual(detail().divisions[1], bBeforeRework)
    assert.equal(persisted.size, 2)
    assert.equal((await report(a, 'A verified on round 2', { round: 2 })).stage, 'person/review')

    await f.router.tick()
    const newNotice = prompts.find(row => row.sessionId === f.ownerSessionId && row.text.includes('[hub-bot 分工待验收')
      && row.text.includes('第 2 轮]'))
    nativeInstruction(h, newNotice.requestId)
    const passA = { ticketId: a.id, round: 2, decision: 'pass', reason: 'Verified new A output' }
    assert.equal((await review(passA)).stage, 'done')
    assert.equal((await review(passA)).duplicate, true)
    assert.equal(detail().stage, 'done')
    assert.ok(detail().report.summary.includes('A verified on round 2'))
    assert.ok(detail().report.summary.includes('B verified'))
    assert.ok(!detail().report.summary.includes('A draft'))
    assert.equal(detail().summaryDelivery.state, 'queued')
    await f.router.tick()
    const summary = prompts.find(isSummary)
    assert.equal(summary.sessionId, f.ownerSessionId)
    assert.equal(detail().summaryDelivery.state, 'unconfirmed')
    const resultVersion = detail().summaryDelivery.resultVersion
    await restart()
    assert.equal(detail().summaryDelivery.state, 'unconfirmed')
    assert.deepEqual(prompts.filter(isSummary), [summary])
    summaryReceipt = true
    await restart()
    assert.deepEqual(detail().summaryDelivery, { state: 'sent', resultVersion })
    assert.deepEqual(prompts.filter(isSummary), [summary])

    const reportRecords = listOwnerFactIndex({ store: f.store, ownerId: f.owner.id, section: 'reportRecords' })
    const audit = reportRecords.entries.map(row => readOwnerFactDetail({ store: f.store, ownerId: f.owner.id, kind: 'outbox', id: row.id }))
    assert.ok(audit.some(row => row.audit?.reason === 'worker-session-mismatch' && row.audit.sourceSessionId === b.sessionId))
    assert.ok(audit.some(row => row.audit?.reason === 'old-or-unknown-round' && row.audit.round === 1))
    assert.ok(audit.some(row => row.report?.summary === 'A draft' && row.report.evidence === 'A draft evidence'))
    assert.equal(audit.filter(row => row.kind === 'cross-repo-summary').length, 1)
  } finally { f.cleanup() }
})

test('cross-repository recovery checks each original session and request before retrying a division', async () => {
  const f = fixture({ workspaceOwner: true })
  let time = Date.now()
  try {
    const { repositories, instruction } = crossRepoFixture(f)
    const alias = join(f.store.stateDir, 'repo-alias')
    symlinkSync(repositories[0].cwd, alias)
    f.owner = f.registry.configureWorkspace({ ...f.owner, repositories: [{ ...repositories[0], cwd: alias }, repositories[1]] })
    const persisted = new Map(), accepted = new Set(), checked = [], prompts = []
    let aReceiptVisible = false
    const sessions = {
      defaultPreset: async () => 'standard',
      inspectCreated: async sessionId => persisted.get(sessionId) ?? null,
      async create({ sessionId, cwd }) {
        assert.ok(!persisted.has(sessionId), 'a restart should reuse the existing host session')
        persisted.set(sessionId, { cwd, workspaceId: null, agentPreset: 'standard' })
        return { sessionId, agentPreset: 'standard' }
      },
      async prompt({ sessionId, requestId }) {
        assert.ok(!accepted.has(requestId), 'an accepted division cannot be admitted again')
        const firstAttempt = !prompts.some(row => row.requestId === requestId)
        const repoA = persisted.get(sessionId).cwd === realpathSync(repositories[0].cwd)
        prompts.push({ sessionId, requestId })
        if (repoA || !firstAttempt) accepted.add(requestId)
        if (firstAttempt) throw new Error('prompt response lost')
        return { accepted: true }
      },
      async hasPromptReceipt({ sessionId, requestId }) {
        checked.push({ sessionId, requestId })
        return !aReceiptVisible && persisted.get(sessionId).cwd === realpathSync(repositories[0].cwd)
          ? undefined : accepted.has(requestId)
      },
    }
    const createRouter = () => f.router = new Router({ store: f.store, registry: f.registry, sessions,
      now: () => new Date(time).toISOString() })
    createRouter()
    const h = ownerToolsHarness(f)
    nativeInstruction(h, 'native-division-restart')
    const started = await h.tools.get('start_cross_repo_task').execute(instruction, h.exec)
    assert.deepEqual(started.divisions.map(division => division.state), ['unconfirmed', 'unconfirmed'])
    assert.deepEqual(started.divisions.map(division => persisted.get(division.sessionId).cwd), repositories.map(repository => realpathSync(repository.cwd)))
    const [firstA, firstB] = started.divisions.map(division => prompts.find(prompt => prompt.sessionId === division.sessionId))
    const restart = async () => {
      time += 10_000
      const router = createRouter()
      await router.markRestart()
      await router.tick()
      return readTicketDetail({ store: f.store, registry: f.registry, ticketId: started.ticketId })
    }
    const pending = await restart()
    assert.deepEqual(pending.divisions.map(division => division.state), ['unconfirmed', 'sent'])
    assert.deepEqual(prompts.filter(row => row.sessionId === firstB.sessionId), [firstB, firstB])
    assert.deepEqual(prompts.filter(row => row.sessionId === firstA.sessionId), [firstA])
    aReceiptVisible = true
    const confirmed = await restart()
    assert.deepEqual(confirmed.divisions.map(division => division.state), ['sent', 'sent'])
    assert.deepEqual(confirmed.divisions.map(division => [division.id, division.sessionId, division.round]),
      started.divisions.map(division => [division.id, division.sessionId, division.round]))
    assert.equal(persisted.size, 2)
    assert.equal(prompts.length, 3)
    assert.ok(checked.some(row => row.sessionId === firstA.sessionId && row.requestId === firstA.requestId))
    assert.ok(checked.some(row => row.sessionId === firstB.sessionId && row.requestId === firstB.requestId))
  } finally { f.cleanup() }
})

test('a retargeted registered checkout cannot resume a pending division in a different directory', async () => {
  const f = fixture({ workspaceOwner: true })
  let time = Date.now()
  try {
    const { repositories, instruction } = crossRepoFixture(f)
    const [first, second] = repositories
    const alias = join(f.store.stateDir, 'moved-repo')
    symlinkSync(first.cwd, alias)
    f.owner = f.registry.configureWorkspace({ ...f.owner, repositories: [{ ...first, cwd: alias }, second] })
    const persisted = new Map(), calls = []
    const sessions = {
      defaultPreset: async () => 'standard',
      inspectCreated: async sessionId => persisted.get(sessionId) ?? null,
      async create({ sessionId, cwd }) {
        if (cwd === realpathSync(first.cwd)) throw new Error('could not create RepoA yet')
        persisted.set(sessionId, { cwd, workspaceId: null, agentPreset: 'standard' })
        return { sessionId, agentPreset: 'standard' }
      },
      async prompt({ sessionId }) { calls.push(sessionId); return { accepted: true } },
    }
    const createRouter = () => f.router = new Router({ store: f.store, registry: f.registry, sessions,
      now: () => new Date(time).toISOString() })
    createRouter()
    const h = ownerToolsHarness(f)
    nativeInstruction(h, 'native-checkout-change')
    const started = await h.tools.get('start_cross_repo_task').execute(instruction, h.exec)
    assert.deepEqual(started.divisions.map(division => division.state), ['queued', 'sent'])
    unlinkSync(alias)
    symlinkSync(second.cwd, alias)
    time += 10_000
    await createRouter().tick()
    const detail = readTicketDetail({ store: f.store, registry: f.registry, ticketId: started.ticketId })
    assert.deepEqual(detail.divisions.map(division => division.state), ['failed', 'sent'])
    assert.deepEqual(calls, [started.divisions[1].sessionId])
    assert.equal(persisted.size, 1)
  } finally { f.cleanup() }
})

test('L2 tools register with the selected DSH runtime schema validator', async t => {
  let validate
  try {
    ;({ assertSupportedJsonSchema: validate } = await import(runtimeRequire.resolve('@deepseek-ai/dsh-tools')))
  } catch {
    t.skip('DSH tools runtime is unavailable')
    return
  }
  if (typeof validate !== 'function') {
    t.skip('selected DSH runtime does not expose its schema validator')
    return
  }
  const f = fixture()
  try {
    const h = ownerToolsHarness(f)
    for (const tool of h.tools.values()) {
      if (tool.output?.schema) validate(tool.output.schema)
    }
  } finally { f.cleanup() }
})

test('an explicit steer reaches the same managed worker without being queued', async () => {
  const f = fixture({ legacyWorker: true })
  try {
    const h = ownerToolsHarness(f)
    const tool = h.tools.get('inject_session')
    const result = await tool.execute({
      sessionId: 'session-w1', ticketId: 'tsk-v1-worker', text: '请立即调整方向',
      mode: 'steer', requestId: 'steer-1',
    }, h.exec)
    assert.equal(result.accepted, true)
    assert.deepEqual(h.prompts.map(({ sessionId, mode, requestId }) => ({ sessionId, mode, requestId })), [
      { sessionId: 'session-w1', mode: 'steer', requestId: 'steer-1' },
    ])
    assert.ok(tool.parameters.properties.mode.enum.includes('steer'))
  } finally { f.cleanup() }
})

async function feishuSteerFixture() {
  const f = fixture()
  try {
    const source = { id: 'hub-source', bot: 'lark:fixture', users: ['ou-user'], chats: ['oc-test'], writable: true }
    const config = { enabled: true, imSourceId: source.id }
    const event = (id, text) => ({ source, bot: { id: source.bot, selfId: 'ou-bot' },
      message: { key: source.bot + '|' + id, chat: { key: source.bot + '|oc-test', ref: { id: 'oc-test', type: 'direct' } },
        thread: { id: 'om-thread' }, sender: { id: 'ou-user', self: false }, addressed: true, text,
        content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: text }, children: [] }] } } })
    const handle = message => handleOfficialImMessage({ event: message, config, router: f.router, next: async () => ({ kind: 'ignored' }) })
    await handle(event('om-origin', '创建测试任务'))
    const origin = f.router.listOutbox().find(row => row.kind === 'inbox').triggerId
    const task = await f.router.routeToOwner({ ownerId: f.owner.id, triggerRef: origin, message: '测试任务' })
    f.router.tasks.bindWorkerSession(task.ticketId, { sessionId: 'session-w1', cwd: join(f.owner.cwd, 'worker') })
    await handle(event('om-follow', '请立即调整方向'))
    const triggerRef = f.router.listOutbox().find(row => row.kind === 'inbox' && row.body.includes('请立即调整方向')).triggerId
    await f.router.routeToOwner({ ownerId: f.owner.id, ticketId: task.ticketId, triggerRef, message: '请立即调整方向' })
    const follow = f.router.listOutbox().find(row => row.id === 'out-followup-' + triggerRef)
    const h = ownerToolsHarness(f)
    h.exec.agent.session = { seq: 1, firstLifecycleSeq: 0, readEvents: async () => [
      { type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: follow.requestId } } },
    ] }
    const sent = []
    const im = { sources: { get: () => source }, send: async (chat, body, options) => { sent.push({ chat, body, options }); return { status: 'confirmed' } } }
    return { f, h, task, triggerRef, follow, source, config, event, handle, sent, im }
  } catch (error) { f.cleanup(); throw error }
}

test('a Feishu steer acknowledges host admission in the original topic', async () => {
  const { f, h, task, config, sent, im } = await feishuSteerFixture()
  let reopened
  try {
    const args = { sessionId: 'session-w1', ticketId: task.ticketId, text: '请立即调整方向', mode: 'steer', requestId: 'steer-topic-1' }
    const result = await h.tools.get('inject_session').execute(args, h.exec)
    assert.equal(result.accepted, true)
    assert.equal((await h.tools.get('inject_session').execute(args, h.exec)).accepted, true)
    assert.equal(h.prompts.length, 1, 'the same request must not be injected twice')
    await deliverOfficialImReplies({ store: f.store, im, config, logger: { warn() {} } })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].chat, 'lark:fixture|oc-test')
    assert.equal(sent[0].options.thread, 'om-thread')
    assert.match(sent[0].body, /已送入原会话.*等待下一步/)
    assert.equal(f.router.getTicket(task.ticketId).stage, 'working')
    let consumed = false
    f.router.sessions.hasSteerConsumed = async ({ sessionId, requestId }) => {
      assert.equal(sessionId, 'session-w1')
      assert.equal(requestId, 'steer-topic-1')
      return consumed
    }
    await f.router.tick()
    await deliverOfficialImReplies({ store: f.store, im, config, logger: { warn() {} } })
    assert.equal(sent.length, 1, 'admission alone must not claim that the model consumed the steer')
    const stateDir = f.store.stateDir
    f.store.close()
    reopened = new Store(stateDir)
    const registry = new OwnerRegistry(reopened, { scratchRoot: join(stateDir, 'scratch') })
    const router = new Router({ store: reopened, registry, sessions: f.router.sessions, now: f.router.now })
    await router.markRestart()
    consumed = true
    await router.tick()
    await deliverOfficialImReplies({ store: reopened, im, config, logger: { warn() {} } })
    await router.tick()
    await deliverOfficialImReplies({ store: reopened, im, config, logger: { warn() {} } })
    assert.equal(sent.length, 2, 'consumption is acknowledged once')
    assert.match(sent[1].body, /已进入原会话.*下一模型步骤/)
    assert.equal(sent[1].options.thread, 'om-thread')
    assert.equal(router.getTicket(task.ticketId).stage, 'working')
  } finally { reopened?.close(); f.cleanup() }
})

test('a Feishu steer with a lost host response reports uncertainty without replay', async () => {
  const { f, h, task, config, sent, im } = await feishuSteerFixture()
  try {
    let calls = 0
    h.ctx.sessionController.prompt = async () => { calls++; throw new Error('host response lost') }
    const args = { sessionId: 'session-w1', ticketId: task.ticketId, text: '请立即调整方向', mode: 'steer', requestId: 'steer-lost-1' }
    await assert.rejects(h.tools.get('inject_session').execute(args, h.exec), /host response lost/)
    await deliverOfficialImReplies({ store: f.store, im, config, logger: { warn() {} } })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].options.thread, 'om-thread')
    assert.match(sent[0].body, /无法确认.*未自动重发/)
    assert.doesNotMatch(sent[0].body, /已送入|已进入/)
    await f.router.markRestart()
    await f.router.tick()
    await deliverOfficialImReplies({ store: f.store, im, config, logger: { warn() {} } })
    assert.equal(calls, 1)
    assert.equal(sent.length, 1)
    assert.equal(f.router.getTicket(task.ticketId).stage, 'blocked')
  } finally { f.cleanup() }
})

test('overlapping owner inputs require the current Feishu follow-up and cannot reuse it for another steer', async () => {
  const { f, h, task, triggerRef, follow, config, sent, im } = await feishuSteerFixture()
  try {
    h.exec.agent.session = { seq: 2, firstLifecycleSeq: 0, readEvents: async () => [
      { type: 'turn/start' },
      { type: 'user/message', data: { source: { kind: 'user', rpcId: 'other-input' } } },
      { type: 'user/message', data: { source: { kind: 'user', rpcId: follow.requestId } } },
    ] }
    const args = { sessionId: 'session-w1', ticketId: task.ticketId, text: '请立即调整方向', mode: 'steer', requestId: 'steer-overlap-1' }
    await assert.rejects(h.tools.get('inject_session').execute(args, h.exec), /unambiguous receipt/)
    await assert.rejects(h.tools.get('inject_session').execute({ ...args, triggerRef: 'feishu-old' }, h.exec), /does not authorize/)
    assert.equal(h.prompts.length, 0)
    await h.tools.get('inject_session').execute({ ...args, triggerRef }, h.exec)
    await assert.rejects(h.tools.get('inject_session').execute({ ...args, triggerRef, requestId: 'another-steer' }, h.exec), /already has a worker request/)
    await deliverOfficialImReplies({ store: f.store, im, config, logger: { warn() {} } })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].options.thread, 'om-thread')
    assert.equal(h.prompts.length, 1)
  } finally { f.cleanup() }
})

test('an initial authorized Feishu instruction can steer its bound worker and receive a topic receipt', async () => {
  const { f, h, task, triggerRef, config, sent, im } = await feishuSteerFixture()
  try {
    const initial = f.router.listOutbox().find(row => row.kind === 'inject' && row.ticketId === task.ticketId && row.triggerId !== triggerRef)
    h.exec.agent.session = { seq: 1, firstLifecycleSeq: 0, readEvents: async () => [
      { type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: initial.requestId } } },
    ] }
    await h.tools.get('inject_session').execute({ sessionId: 'session-w1', ticketId: task.ticketId,
      text: '调整当前任务', mode: 'steer', requestId: 'steer-origin-1' }, h.exec)
    await deliverOfficialImReplies({ store: f.store, im, config, logger: { warn() {} } })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].options.thread, 'om-thread')
    assert.match(sent[0].body, /已送入原会话/)
  } finally { f.cleanup() }
})

test('steer receipts recheck the original sender before each official IM delivery', async () => {
  const { f, h, task, source, config, sent, im } = await feishuSteerFixture()
  try {
    await h.tools.get('inject_session').execute({ sessionId: 'session-w1', ticketId: task.ticketId,
      text: '请立即调整方向', mode: 'steer', requestId: 'steer-revoke-1' }, h.exec)
    source.users.splice(0, 1)
    await deliverOfficialImReplies({ store: f.store, im, config, logger: { warn() {} } })
    assert.equal(sent.length, 0)
    source.users.push('ou-user')
    await deliverOfficialImReplies({ store: f.store, im, config, logger: { warn() {} } })
    assert.equal(sent.length, 1)
    f.router.sessions.hasSteerConsumed = async () => true
    await f.router.tick()
    source.users.splice(0, 1)
    await deliverOfficialImReplies({ store: f.store, im, config, logger: { warn() {} } })
    assert.equal(sent.length, 1)
    source.users.push('ou-user')
    await deliverOfficialImReplies({ store: f.store, im, config, logger: { warn() {} } })
    assert.equal(sent.length, 2)
    assert.ok(sent.every(item => item.options.thread === 'om-thread'))
  } finally { f.cleanup() }
})

test('pending steer confirmations continue beyond one bounded check batch', async () => {
  const { f, task, config, event, handle, sent, im } = await feishuSteerFixture()
  try {
    for (let index = 0; index < 9; index++) {
      const text = '批次测试 ' + index
      await handle(event('om-batch-' + index, text))
      const triggerId = f.router.listOutbox().find(row => row.kind === 'inbox' && row.body.includes(text)).triggerId
      insertOutbox(f.store, { id: 'out-batch-' + index, ticketId: task.ticketId, triggerId, kind: 'worker-prompt',
        sessionId: 'session-w1', requestId: 'steer-batch-' + index, mode: 'steer', to: 'session:session-w1', body: text, state: 'sent' })
    }
    f.router.sessions.hasSteerConsumed = async () => true
    await f.router.tick()
    await f.router.tick()
    await deliverOfficialImReplies({ store: f.store, im, config, logger: { warn() {} } })
    assert.equal(sent.length, 9)
    assert.ok(sent.every(item => item.options.thread === 'om-thread' && /下一模型步骤/.test(item.body)))
  } finally { f.cleanup() }
})

test('an uncertain worker admission blocks automatic replay and new requests', async () => {
  const f = fixture({ legacyWorker: true })
  try {
    const h = ownerToolsHarness(f)
    const calls = [], admitted = new Set()
    h.ctx.sessionController.prompt = async request => {
      calls.push(request)
      if (!admitted.has(request.requestId)) { admitted.add(request.requestId); throw new Error('host response lost') }
      return { accepted: false }
    }
    const exec = { ...h.exec, callId: 'same-tool-call' }
    const args = { sessionId: 'session-w1', ticketId: 'tsk-v1-worker', text: '调整方向', mode: 'steer' }
    await assert.rejects(h.tools.get('inject_session').execute(args, exec), /host response lost/)
    const failed = f.router.listOutbox().find(row => row.kind === 'worker-prompt')
    assert.equal(failed.state, 'failed')
    assert.equal(failed.retryable, false)
    assert.ok(f.router.listOutbox().some(row => row.kind === 'system-problem' && row.ticketId === args.ticketId))
    assert.equal(f.router.getTicket(args.ticketId).stage, 'blocked')
    await f.router.markRestart()
    assert.equal(f.router.getTicket(args.ticketId).stage, 'blocked')
    await assert.rejects(h.tools.get('inject_session').execute(args, exec), /blocked|结果不明/)
    await assert.rejects(h.tools.get('inject_session').execute(args, { ...exec, callId: 'another-call' }), /blocked|结果不明/)
    await assert.rejects(h.tools.get('inject_session').execute({ ...args, ticketId: undefined }, { ...exec, callId: 'unbound-call' }), /blocked|eligible|结果不明/)
    assert.equal(calls.length, 1)
    assert.equal(admitted.size, 1)
    assert.deepEqual(calls.map(call => [call.sessionId, call.mode]), [['session-w1', 'steer']])
  } finally { f.cleanup() }
})

test('an unresolved worker admission is visible for human review after restart', async () => {
  const f = fixture({ legacyWorker: true })
  try {
    insertOutbox(f.store, { id: 'out-worker-pending', ticketId: 'tsk-v1-worker', kind: 'worker-prompt',
      to: 'session:session-w1', sessionId: 'session-w1', requestId: 'worker-unknown', mode: 'steer',
      body: '待核对的输入', state: 'recorded' })
    await f.router.markRestart()
    const rows = f.router.listOutbox()
    const row = rows.find(item => item.id === 'out-worker-pending')
    assert.equal(row.state, 'failed')
    assert.equal(row.retryable, false)
    assert.match(row.lastError, /结果不明/)
    assert.equal(f.router.getTicket('tsk-v1-worker').stage, 'blocked')
    assert.equal(rows.filter(item => item.kind === 'inject' && item.ticketId === 'tsk-v1-worker').length, 0)
    assert.ok(rows.some(item => item.kind === 'system-problem' && item.ticketId === 'tsk-v1-worker'))
  } finally { f.cleanup() }
})

test('worker lookup completing after a stop cannot inject old input, even after a follow-up resumes the task', async () => {
  for (const [withTicket, resumed] of [[true, false], [false, false], [true, true], [false, true]]) {
    const f = fixture({ legacyWorker: true })
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    let pending
    try {
      const h = ownerToolsHarness(f)
      const list = h.ctx.sessionController.list
      h.ctx.sessionController.list = async (...args) => { started.resolve(); await release.promise; return list(...args) }
      pending = h.tools.get('inject_session').execute({ sessionId: 'session-w1', text: '迟到输入',
        ...(withTicket && { ticketId: 'tsk-v1-worker' }) }, h.exec)
      await started.promise
      f.router.tasks.escalate({ ticketId: 'tsk-v1-worker', reason: '用户请求停止原执行会话，等待进一步指示。', by: 'user' })
      if (resumed) f.router.tasks.resume('tsk-v1-worker', { by: 'user' })
      release.resolve()
      await assert.rejects(pending, /blocked|eligible|changed/)
      assert.equal(h.prompts.length, 0)
      assert.equal(f.router.listOutbox().filter(row => row.kind === 'worker-prompt').length, 0)
    } finally { release.resolve(); await Promise.allSettled([pending]); f.cleanup() }
  }
})

/** Every safe-integer number reachable in a tool result: bare numbers plus digit runs inside strings. */
function observedNumbers(value, out = new Set()) {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) out.add(value)
    return out
  }
  if (typeof value === 'string') {
    for (const match of value.matchAll(/\d+/g)) {
      const number = Number(match[0])
      if (Number.isSafeInteger(number)) out.add(number)
    }
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) observedNumbers(item, out)
    return out
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) observedNumbers(item, out)
    return out
  }
  return out
}

test('an existing L2 tool resolves the current Hub after the root plugin is replaced', async () => {
  const f = fixture({ legacyWorker: true })
  try {
    const h = ownerToolsHarness(f)
    const old = h.ctx.reflect.get()
    const replacement = { ...old }
    old.registry = { findByCurrentSession() { throw new Error('old database is closed') } }
    h.ctx.reflect.get = () => ({ store: { closed: true } })
    await assert.rejects(h.tools.get('read_session').execute({ sessionId: 'session-w1', maxMessages: 50 }, h.exec), /root plugin is not running/)
    h.ctx.reflect.get = () => replacement
    const result = await h.tools.get('read_session').execute({ sessionId: 'session-w1', maxMessages: 50 }, h.exec)
    assert.ok(result.seqs.length > 0)
    assert.equal(h.pageRequests.length, 1)
  } finally { f.cleanup() }
})

test('S03 regression: read_session exposes a verifiable event seq usable as fork atSeq', async () => {
  const f = fixture({ legacyWorker: true })
  try {
    const h = ownerToolsHarness(f)
    const tool = h.tools.get('read_session')
    assert.ok(tool && typeof tool.execute === 'function', 'read_session 经 apply(ctx) 真实注册')

    const result = await tool.execute({ sessionId: 'session-w1', maxMessages: 50 }, h.exec)
    assert.ok(result && typeof result === 'object', 'read_session 返回结果对象')

    // 只经文档化的 seam 取页：address 指向目标会话（真实插件路径，不是内部 helper）。
    assert.equal(h.pageRequests.length, 1, 'read_session 经 sessionController.page 读取真实转录页')
    assert.deepEqual(h.pageRequests[0].address, { kind: 'session', sessionId: 'session-w1' })

    // 行为断言一：转录页上真实的事件序号必须能在工具结果里被核验地观察到 —— 负责人才能表达「污染前」的切点
    // （docs/evidence-task-7.md L63 记录的活实证缺陷正是 read_session 不附带事件 seq）。
    // 模型能看到的两条通道都算数：结果值本身，以及 output.render 生成的模型可读文本（行为先立，形状后定）。
    const args = { sessionId: 'session-w1', maxMessages: 50 }
    const rendered = typeof tool.output?.render === 'function' ? tool.output.render(args, result) : undefined
    const observed = observedNumbers([result, rendered])
    // 只认页面上真实存在的序号（消息文本里不含数字，所以任何命中的序号只能来自事件本身，不可能蒙对）。
    const realSeqs = Object.values(PAGE_SEQS)
    const exposed = [...observed].filter(seq => realSeqs.includes(seq))
    assert.ok(
      exposed.length > 0,
      'read_session 结果必须暴露转录页上真实的事件序号（可核验的 fork 切点）；实际观察到: '
        + JSON.stringify([...observed]) + '；实际结果: ' + JSON.stringify(result)
        + '；模型可读文本: ' + JSON.stringify(rendered),
    )

    // 行为断言二：必须能在「污染事件之前」取到边界 —— 即存在一个可观察的、页面上真实的事件序号早于被污染的那条，
    // 否则上下文污染场景下的精确切点仍然表达不出来（只能缺省 fork）。
    const cutCandidates = exposed.filter(seq => seq < PAGE_SEQS.polluted)
    assert.ok(
      cutCandidates.length > 0,
      '必须能观察到早于污染事件（seq ' + PAGE_SEQS.polluted + '）的真实事件序号作为切点；实际可观察序号: ' + JSON.stringify(exposed),
    )

    // 行为断言三：可观察到的序号就是 fork 的含边界 atSeq —— 直接喂给 buildForkAction 不得抛错，且原样落进 action。
    const cwd = join(f.owner.cwd, 'worker')
    const reason = '会话尾巴被压测指令污染，从干净边界切出续作'
    for (const atSeq of exposed) {
      const action = buildForkAction({ sessionId: 'session-w1', cwd, reason, atSeq })
      assert.equal(action.type, FORK_ACTION_TYPE)
      assert.equal(action.atSeq, atSeq, '页面上观察到的事件序号可作为 buildForkAction 的 atSeq: ' + atSeq)
      assert.ok(forkConfirmText(action, 'tsk-s03-fork').includes(String(atSeq)), '确认文本向用户指明切点序号: ' + atSeq)
    }
  } finally { f.cleanup() }
})

/** Awaits one tool call that MUST be refused, returning the Error so the message can be asserted. */
async function rejection(promise, label) {
  try {
    await promise
  } catch (error) {
    return error
  }
  assert.fail(label + '：本应拒绝，但调用却成功了')
  return undefined
}

/**
 * 身份收口（issue #34）：调用方身份只能是「当前绑定」的负责人会话。
 * 执行会话（worker）也住在负责人目录里，所以 cwd 相同不足以证明身份 —— 会话 id 才是身份。
 *
 * Identity hardening (issue #34): the caller is the Session id on the agent context, and only the CURRENT binding of a
 * registered L2 owner row may act. A worker Session lives in the same directory, so a cwd match alone cannot prove
 * identity; every owner tool refuses a non-owner caller before touching anything.
 */
test('S03 regression: a worker Session caller is refused by the L2 owner tools', async () => {
  const f = fixture()
  try {
    // 调用方 = 执行会话 session-w1（真实存在于 controller 清单、cwd 就在负责人目录子树内）。
    const h = ownerToolsHarness(f, { agentId: 'session-w1' })
    const read = await rejection(
      h.tools.get('read_session').execute({ sessionId: 'session-w1', maxMessages: 10 }, h.exec),
      'read_session 必须拒绝执行会话调用方',
    )
    assert.ok(read instanceof Error, 'read_session 对执行会话调用方抛错')
    assert.match(read.message, /session-w1/, '拒绝信息必须点名调用方会话（便于排查是谁越权）')
    assert.match(read.message, /not the current binding of a registered owner/, '拒绝理由：不是任何负责人行的当前绑定')

    // 其余负责人工具同样在第一步就被拦下 —— 不存在「某些工具漏拦」的旁路。
    const search = await rejection(h.tools.get('search_sessions').execute({}, h.exec), 'search_sessions 必须拒绝执行会话调用方')
    assert.match(search.message, /not the current binding of a registered owner/, 'search_sessions 同样拒绝非负责人调用方')
    const inject = await rejection(
      h.tools.get('inject_session').execute({ sessionId: 'session-w1', text: '继续实现' }, h.exec),
      'inject_session 必须拒绝执行会话调用方',
    )
    assert.match(inject.message, /not the current binding of a registered owner/, 'inject_session 同样拒绝非负责人调用方')
    const fork = await rejection(
      h.tools.get('fork_session').execute({ sessionId: 'session-w1', ticketId: 'tsk-s03-fork', reason: '走偏' }, h.exec),
      'fork_session 必须拒绝执行会话调用方',
    )
    assert.match(fork.message, /not the current binding of a registered owner/, 'fork_session 同样拒绝非负责人调用方')

    // 无副作用：被拒绝的调用没有读页、没有注入、没有落到票面。
    assert.equal(h.pageRequests.length, 0, '被拒绝的 read_session 不得读取任何转录页')
    assert.equal(h.prompts.length, 0, '被拒绝的 inject_session 不得向任何会话注入')

    // agent 上下文连 Session id 都没有时，同样拒绝（不猜身份）。
    const anonymous = ownerToolsHarness(f, { agentId: null })
    const noId = await rejection(
      anonymous.tools.get('read_session').execute({ sessionId: 'session-w1' }, anonymous.exec),
      '没有 Session id 的调用方必须被拒绝',
    )
    assert.match(noId.message, /carries no Session id/, '缺 Session id 的拒绝理由必须明说，而不是静默放行')
  } finally { f.cleanup() }
})

/**
 * 负责人会话不是 L3 执行会话（issue #34）：当前绑定、被重建顶掉的历史 id、被回收负责人的会话，
 * 都不能被 read/inject/fork 当成执行目标 —— 注入进去等于跟另一个负责人说话，或对着重建留下的孤儿干活。
 *
 * An owner instance is never an L3 execution target: a current binding, an id displaced by a rebuild, and a recycled
 * owner's Session all count. read_session/inject_session/fork_session refuse them by name instead of no-oping.
 */
test('S03 regression: an owner Session is refused as an L3 target for read/inject/fork', async () => {
  const f = fixture({ legacyWorker: true })
  try {
    const h = ownerToolsHarness(f)
    // 当前绑定：负责人自己的会话。
    const read = await rejection(
      h.tools.get('read_session').execute({ sessionId: f.ownerSessionId }, h.exec),
      'read_session 必须拒绝负责人会话作为目标',
    )
    assert.ok(read.message.includes(f.ownerSessionId), '拒绝信息点名被拒的目标会话')
    assert.match(read.message, /is an owner session/, '拒绝理由：这是负责人实例，不是 L3 执行会话')
    const inject = await rejection(
      h.tools.get('inject_session').execute({ sessionId: f.ownerSessionId, text: '继续实现' }, h.exec),
      'inject_session 必须拒绝负责人会话作为目标',
    )
    assert.match(inject.message, /is an owner session/, 'inject_session 同样拒绝负责人会话')
    const fork = await rejection(
      h.tools.get('fork_session').execute({ sessionId: f.ownerSessionId, ticketId: 'tsk-s03-fork', reason: '走偏' }, h.exec),
      'fork_session 必须拒绝负责人会话作为目标',
    )
    assert.match(fork.message, /is an owner session/, 'fork_session 同样拒绝负责人会话')
    assert.equal(h.pageRequests.length, 0, '被拒绝的 read_session 不得读取负责人会话的转录')
    assert.equal(h.prompts.length, 0, '被拒绝的 inject_session 不得注入负责人会话')

    // 历史 id：负责人被重建后，旧会话仍然活着 —— 它依旧是负责人实例，不能当 L3 目标。
    const current = 'session-owner-rebuilt'
    f.registry.bindSession(f.owner.id, current)
    const h2 = ownerToolsHarness(f, { agentId: current })
    const displaced = await rejection(
      h2.tools.get('read_session').execute({ sessionId: f.ownerSessionId }, h2.exec),
      '被重建顶掉的历史负责人会话也必须被拒绝',
    )
    assert.match(displaced.message, /is an owner session/, '历史（被顶掉的）负责人会话同样不是 L3 执行目标')

    // 对照组：真正的执行会话照常可读 —— 收口只针对负责人实例，不误伤 worker。
    const worker = await h2.tools.get('read_session').execute({ sessionId: 'session-w1' }, h2.exec)
    assert.ok(Array.isArray(worker.lines), '普通执行会话仍可读取（收口不误伤 worker）')
  } finally { f.cleanup() }
})

/**
 * 历史绑定不得授权（issue #34）：负责人重建后，旧会话 id 只留在历史里，绝不能再当成身份用。
 *
 * A displaced binding never authorizes: after a rebuild the old Session id is history only. Acting on it must be
 * refused, while the new CURRENT binding keeps working.
 */
test('S03 regression: a stale displaced binding does not authorize the owner tools', async () => {
  const f = fixture({ legacyWorker: true })
  try {
    const staleSessionId = f.ownerSessionId
    const currentSessionId = 'session-owner-current'
    f.registry.bindSession(f.owner.id, currentSessionId)

    // 旧会话（历史绑定）自称负责人：拒绝。
    const stale = ownerToolsHarness(f, { agentId: staleSessionId })
    const refused = await rejection(
      stale.tools.get('read_session').execute({ sessionId: 'session-w1' }, stale.exec),
      '历史绑定不得授权',
    )
    assert.match(refused.message, /not the current binding of a registered owner/, '历史绑定被拒的正是「不是当前绑定」')
    assert.equal(stale.pageRequests.length, 0, '被拒绝的历史绑定调用不得读取任何转录页')

    // 新绑定（当前绑定）照常工作：收口不是把工具关死。
    const live = ownerToolsHarness(f, { agentId: currentSessionId })
    const result = await live.tools.get('read_session').execute({ sessionId: 'session-w1' }, live.exec)
    assert.ok(Array.isArray(result.lines) && result.lines.length > 0, '当前绑定照常可用（只拒绝历史绑定）')
  } finally { f.cleanup() }
})

/** Owner metadata is labeled in inventory. Content search returns only authorized workers. */
test('S03 regression: search_sessions tags current and displaced owner Sessions as owner', async () => {
  const f = fixture({ legacyWorker: true })
  try {
    const displacedSessionId = 'session-owner-displaced'
    const currentSessionId = 'session-owner-current'
    f.registry.bindSession(f.owner.id, displacedSessionId)
    f.registry.bindSession(f.owner.id, currentSessionId)
    const extraSessions = [
      { sessionId: currentSessionId, cwd: join(f.owner.cwd, 'live'), running: false },
      { sessionId: displacedSessionId, cwd: join(f.owner.cwd, 'displaced'), running: false },
    ]
    const h = ownerToolsHarness(f, { agentId: currentSessionId, extraSessions, searchItems: extraSessions.map(s => ({ sessionId: s.sessionId, snippet: '登录页' })) })

    // 清单路径。
    const listed = await h.tools.get('search_sessions').execute({}, h.exec)
    const roles = new Map(listed.sessions.map(s => [s.sessionId, s.role]))
    assert.equal(roles.get(currentSessionId), 'owner', '当前负责人会话在清单里标 role=owner')
    assert.equal(roles.get(displacedSessionId), 'owner', '被顶掉的历史负责人会话在清单里同样标 role=owner（否则会被误当 worker 注入）')
    assert.equal(roles.get('session-w1'), 'session', '普通执行会话不被误标为负责人')

    const searched = await h.tools.get('search_sessions').execute({ query: '登录' }, h.exec)
    assert.deepEqual(searched.sessions, [])
  } finally { f.cleanup() }
})

test('legacy owner presets are not exposed as workers when old bindings were never stored', async () => {
  const f = fixture()
  try {
    const sessionId = 'session-v1-displaced-owner'
    assert.equal(f.registry.isOwnerSession(sessionId), false)
    const h = ownerToolsHarness(f, {
      extraSessions: [{ sessionId, cwd: f.owner.cwd, running: false }],
      searchItems: [{ sessionId, snippet: 'old owner' }],
      presets: { [sessionId]: 'hub-bot-owner' },
    })
    const search = h.tools.get('search_sessions')
    const { sessions } = await search.execute({}, h.exec)
    assert.equal(sessions.find(item => item.sessionId === sessionId).role, 'owner')
    assert.deepEqual(await search.execute({ query: 'old owner' }, h.exec), { sessions: [] })
    await assert.rejects(h.tools.get('read_session').execute({ sessionId }, h.exec), /is an owner session/)
    await assert.rejects(h.tools.get('inject_session').execute({ sessionId, text: 'fixture' }, h.exec), /is an owner session/)
    await assert.rejects(h.tools.get('fork_session').execute({ sessionId, ticketId: 'fixture', reason: 'fixture' }, h.exec), /is an owner session/)
    assert.equal(h.pageRequests.length, 0)
    assert.equal(h.prompts.length, 0)
  } finally { f.cleanup() }
})

test('create_session checks ticket ownership before creating a worker', async () => {
  const f = fixture()
  try {
    const h = ownerToolsHarness(f)
    const tool = h.tools.get('create_session')
    await assert.rejects(tool.execute({ ticketId: 'missing-ticket' }, h.exec), /unknown ticket/)
    assert.equal(h.creates.length, 0)
  } finally { f.cleanup() }
})

test('create_session refuses a displaced owner after directory lookup', { timeout: 2000 }, async () => {
  const f = fixture()
  const lookupStarted = Promise.withResolvers()
  const directory = Promise.withResolvers()
  try {
    const h = ownerToolsHarness(f, { ensureCwd() {
      lookupStarted.resolve()
      return directory.promise
    } })
    const creation = h.tools.get('create_session').execute({}, h.exec)
    await lookupStarted.promise
    f.registry.bindSession(f.owner.id, 'session-new-owner')
    directory.resolve(f.owner.cwd)
    await assert.rejects(creation, /no longer the current owner binding/)
    assert.equal(h.creates.length, 0)
  } finally { directory.resolve(f.owner.cwd); f.cleanup() }
})

test('create_session validates the normalized absolute worker directory', async () => {
  const f = fixture()
  try {
    const h = ownerToolsHarness(f)
    const tool = h.tools.get('create_session')
    const adjacentDirectory = f.owner.cwd + '/sandbox/../../another-project'
    await assert.rejects(tool.execute({ cwd: adjacentDirectory }, h.exec), /outside this/)
    assert.equal(h.creates.length, 0)
  } finally { f.cleanup() }
})

test('read_session requests the chosen history page and exposes its continuation', async () => {
  const f = fixture({ legacyWorker: true })
  try {
    const h = ownerToolsHarness(f)
    const page = await h.tools.get('read_session').execute({ sessionId: 'session-w1', maxMessages: 12, beforeSeq: 800 }, h.exec)
    assert.deepEqual(h.pageRequests[0], {
      address: { kind: 'session', sessionId: 'session-w1' }, maxMessages: 12, beforeSeq: 800,
    })
    assert.equal(page.hasMore, false)
  } finally { f.cleanup() }
})

test('a discovered worker forks at the observed event only after approval', async () => {
  const f = fixture()
  try {
    const { ticketId } = await f.router.routeToOwner({ ownerId: f.owner.id, message: 'fixture work' })
    const cwd = join(f.owner.cwd, 'worker')
    f.router.tasks.bindWorkerSession(ticketId, { sessionId: 'session-w1', cwd })
    const forkedId = 'session-forked-worker'
    const h = ownerToolsHarness(f, { extraSessions: [{ sessionId: forkedId, cwd }] })
    const { sessions } = await h.tools.get('search_sessions').execute({}, h.exec)
    const [worker] = sessions
    assert.equal(worker.sessionId, 'session-w1')
    const { seqs } = await h.tools.get('read_session').execute({ sessionId: worker.sessionId }, h.exec)
    const atSeq = seqs.find(seq => seq === PAGE_SEQS.clean)
    const tool = h.tools.get('fork_session')
    const args = { sessionId: worker.sessionId, ticketId, reason: 'fixture clean boundary' }
    await assert.rejects(tool.execute({ ...args, atSeq: 800 }, h.exec), /fork-atseq-not-found/)
    assert.equal(f.router.getTicket(ticketId).stage, 'working')
    await tool.execute({ ...args, atSeq }, h.exec)
    assert.deepEqual(h.pageRequests.slice(1).map(request => request.throughSeq), [800, PAGE_SEQS.clean])
    const saved = f.router.getTicket(ticketId).pendingConfirm?.action
    assert.equal(saved.sessionId, worker.sessionId)
    assert.equal(saved.atSeq, PAGE_SEQS.clean)
    assert.deepEqual(f.forks, [])

    const approved = await f.router.routeToOwner({ ownerId: f.owner.id, ticketId, resolution: 'confirm', message: 'Approve fixture fork' })
    assert.equal(approved.confirmed, true)
    assert.deepEqual(f.forks, [{ sessionId: worker.sessionId, atSeq: PAGE_SEQS.clean }])
    assert.equal(f.router.getTicket(ticketId).workerSession.sessionId, forkedId)
    const inject = h.tools.get('inject_session')
    const text = 'Continue fixture work'
    assert.equal((await inject.execute({ sessionId: forkedId, ticketId, text }, h.exec)).accepted, true)
    await assert.rejects(inject.execute({ sessionId: worker.sessionId, text }, h.exec), /not an eligible managed worker/)
    const original = await h.tools.get('read_session').execute({ sessionId: worker.sessionId }, h.exec)
    assert.deepEqual(original.seqs, seqs)
  } finally { f.cleanup() }
})

test('the worker tools refuse out-of-scope sessions before host effects', async () => {
  const f = fixture()
  try {
    const sessionId = 'fixture-sibling-worker'
    const h = ownerToolsHarness(f, { extraSessions: [{ sessionId, cwd: '/Volumes/home/sibling' }] })
    await assert.rejects(h.tools.get('read_session').execute({ sessionId }, h.exec), /outside this/)
    await assert.rejects(h.tools.get('inject_session').execute({ sessionId, text: 'fixture' }, h.exec), /outside this/)
    await assert.rejects(h.tools.get('fork_session').execute({ sessionId, ticketId: 'fixture', reason: 'fixture' }, h.exec), /outside this/)
    assert.equal(h.pageRequests.length, 0)
    assert.equal(h.prompts.length, 0)
  } finally { f.cleanup() }
})

test('inject_session requires the owned ticket to reference the exact worker', async () => {
  const f = fixture()
  try {
    const { ticketId } = await f.router.routeToOwner({ ownerId: f.owner.id, message: 'fixture work' })
    const cwd = join(f.owner.cwd, 'worker')
    f.router.tasks.bindWorkerSession(ticketId, { sessionId: 'session-w1', cwd })
    const sessionId = 'fixture-unrelated-session'
    const h = ownerToolsHarness(f, {
      extraSessions: [{ sessionId, cwd }],
      searchItems: [{ sessionId, snippet: 'Unrelated fixture text' }, { sessionId: 'session-w1', snippet: 'Managed fixture text' }],
    })
    const inject = h.tools.get('inject_session')
    const text = 'Continue fixture work'
    await assert.rejects(inject.execute({ sessionId, ticketId, text }, h.exec), /not the worker assigned to ticket/)
    await assert.rejects(inject.execute({ sessionId, text }, h.exec), /not an eligible managed worker/)
    await assert.rejects(h.tools.get('read_session').execute({ sessionId }, h.exec), /not an eligible managed worker/)
    await assert.rejects(h.tools.get('fork_session').execute({ sessionId, ticketId, reason: text, atSeq: PAGE_SEQS.clean }, h.exec), /not the worker assigned to ticket/)
    assert.equal(h.prompts.length, 0)
    assert.equal(h.pageRequests.length, 0)
    assert.equal(f.router.getTicket(ticketId).stage, 'working')

    const search = h.tools.get('search_sessions')
    const inventory = await search.execute({}, h.exec)
    assert.deepEqual(inventory.sessions.map(item => item.sessionId), ['session-w1'])
    const matches = await search.execute({ query: 'fixture text', limit: 1 }, h.exec)
    assert.deepEqual(matches.sessions.map(item => item.snippet), ['Managed fixture text'])
    const managed = await inject.execute({ sessionId: 'session-w1', ticketId, text }, h.exec)
    assert.equal(managed.accepted, true)
    assert.match(h.prompts[0].content[0].text, /授权：/)
  } finally { f.cleanup() }
})

for (const [name, fields] of [
  ['report', { summary: 'Fixture result' }],
  ['escalate', { reason: 'Fixture blocker' }],
]) {
  test(name + ' refuses an owner displaced during directory lookup', { timeout: 2000 }, async () => {
    const f = fixture()
    const lookupStarted = Promise.withResolvers()
    const directory = Promise.withResolvers()
    try {
      const { ticketId } = await f.router.routeToOwner({ ownerId: f.owner.id, message: 'fixture work' })
      const h = ownerToolsHarness(f, { ensureCwd() {
        lookupStarted.resolve()
        return directory.promise
      } })
      const call = h.tools.get(name).execute({ ticketId, ...fields }, h.exec)
      await lookupStarted.promise
      f.registry.bindSession(f.owner.id, 'session-new-owner')
      directory.resolve(f.owner.cwd)
      const [attempt] = await Promise.allSettled([call])
      assert.deepEqual({ status: attempt.status, stage: f.router.getTicket(ticketId).stage }, { status: 'rejected', stage: 'working' })
      assert.deepEqual(f.router.listOutbox().filter(row => ['digest', 'escalation'].includes(row.kind)), [])
    } finally { directory.resolve(f.owner.cwd); f.cleanup() }
  })
}

test('report cannot mark a ticket complete while its managed worker request is still running', async () => {
  const f = fixture()
  try {
    const { ticketId } = await f.router.routeToOwner({ ownerId: f.owner.id, message: 'fixture work' })
    f.router.tasks.bindWorkerSession(ticketId, { sessionId: 'session-w1', cwd: join(f.owner.cwd, 'worker') })
    insertOutbox(f.store, { ticketId, sessionId: 'session-w1', requestId: 'managed-worker-request', kind: 'worker-prompt',
      to: 'session:session-w1', body: 'fixture', state: 'sent' })
    const h = ownerToolsHarness(f)
    let running = true
    h.ctx.reflect.get().sessions.hasActiveBackgroundWork = async request => {
      assert.deepEqual(request, { sessionId: 'session-w1', requestIds: ['managed-worker-request'] })
      return running
    }
    const report = h.tools.get('report')
    await assert.rejects(report.execute({ ticketId, summary: '追加指令已投递，结果尚未返回。' }, h.exec), /still running/i)
    assert.equal(f.router.getTicket(ticketId).stage, 'working')
    running = undefined
    await assert.rejects(report.execute({ ticketId, summary: '无法确认执行结果。' }, h.exec), /cannot verify/i)
    assert.equal(f.router.getTicket(ticketId).stage, 'working')
    running = false
    assert.equal((await report.execute({ ticketId, summary: '执行结果已返回。' }, h.exec)).stage, 'person/review')
  } finally { f.cleanup() }
})

test('report rechecks the owner and worker binding after checking active work', async () => {
  for (const changed of ['owner', 'worker']) {
    const f = fixture()
    try {
      const { ticketId } = await f.router.routeToOwner({ ownerId: f.owner.id, message: 'fixture work' })
      f.router.tasks.bindWorkerSession(ticketId, { sessionId: 'session-w1', cwd: join(f.owner.cwd, 'worker') })
      insertOutbox(f.store, { ticketId, sessionId: 'session-w1', requestId: 'managed-worker-request', kind: 'worker-prompt',
        to: 'session:session-w1', body: 'fixture', state: 'sent' })
      const h = ownerToolsHarness(f)
      h.ctx.reflect.get().sessions.hasActiveBackgroundWork = async () => {
        if (changed === 'owner') f.registry.bindSession(f.owner.id, 'session-new-owner')
        else f.router.tasks.bindWorkerSession(ticketId, { sessionId: 'session-new-worker', cwd: join(f.owner.cwd, 'worker') })
        return false
      }
      await assert.rejects(h.tools.get('report').execute({ ticketId, summary: '执行结果已返回。' }, h.exec), /no longer|changed/i)
      assert.equal(f.router.getTicket(ticketId).stage, 'working')
    } finally { f.cleanup() }
  }
})

test('standalone L2 creation remains usable without a ticket after the store reopens and the owner rebinds', async () => {
  const f = fixture()
  let reopened
  try {
    const h = ownerToolsHarness(f)
    const created = await h.tools.get('create_session').execute({}, h.exec)
    assert.deepEqual(h.creates, [{ cwd: f.owner.cwd }])
    f.store.close()
    reopened = new Store(f.store.stateDir)
    const registry = new OwnerRegistry(reopened, { scratchRoot: join(f.store.stateDir, 'scratch') })
    const agentId = 'session-fresh-owner'
    registry.bindSession(f.owner.id, agentId)
    const router = new Router({ store: reopened, registry, sessions: f.router.sessions, now: f.router.now })
    const live = ownerToolsHarness({ ...f, store: reopened, registry, router }, { agentId, extraSessions: [created] })
    const { sessions } = await live.tools.get('search_sessions').execute({}, live.exec)
    assert.deepEqual(sessions.map(item => [item.sessionId, item.readOnly]), [[created.sessionId, false]])
    const read = await live.tools.get('read_session').execute({ sessionId: created.sessionId }, live.exec)
    assert.deepEqual(read.seqs, Object.values(PAGE_SEQS))
    const result = await live.tools.get('inject_session').execute({ sessionId: created.sessionId, text: 'Continue' }, live.exec)
    assert.equal(result.accepted, true)
    assert.equal(live.prompts.length, 1)
  } finally { reopened?.close(); f.cleanup() }
})

test('worker provenance is isolated between owners whose directories overlap', async () => {
  const f = fixture()
  try {
    const cwd = join(f.owner.cwd, 'worker')
    const sessionId = 'session-w1'
    const nested = f.registry.create({ kind: 'dir', cwd })
    const nestedSessionId = 'session-nested-owner'
    f.registry.bindSession(nested.id, nestedSessionId)
    const { ticketId: nestedTicket } = await f.router.routeToOwner({ ownerId: nested.id, message: 'Nested fixture' })
    f.router.tasks.bindWorkerSession(nestedTicket, { sessionId, cwd })
    const parent = ownerToolsHarness(f, { searchItems: [{ sessionId, snippet: 'nested work' }] })
    assert.deepEqual((await parent.tools.get('search_sessions').execute({ query: 'nested work' }, parent.exec)).sessions, [])
    await assert.rejects(parent.tools.get('read_session').execute({ sessionId }, parent.exec), /not an eligible managed worker/)
    const { ticketId } = await f.router.routeToOwner({ ownerId: f.owner.id, message: 'Parent fixture' })
    f.router.tasks.bindWorkerSession(ticketId, { sessionId, cwd })
    await assert.rejects(parent.tools.get('inject_session').execute({ sessionId, ticketId, text: 'Continue' }, parent.exec), /not an eligible managed worker/)
    const child = ownerToolsHarness({ ...f, owner: nested, ownerSessionId: nestedSessionId }, { extraSessions: [{ sessionId, cwd }] })
    await assert.rejects(child.tools.get('read_session').execute({ sessionId }, child.exec), /not an eligible managed worker/)
    assert.deepEqual([parent.pageRequests.length, parent.prompts.length, child.pageRequests.length], [0, 0, 0])
  } finally { f.cleanup() }
})

for (const stage of ['done', 'failed']) {
  test('the worker of a ' + stage + ' ticket is read-only and disappears once archived', async () => {
    const f = fixture({ legacyWorker: true })
    try {
      const ticketId = 'tsk-v1-worker'
      const sessionId = 'session-w1'
      if (stage === 'done') {
        f.router.tasks.report({ ticketId, summary: 'Fixture complete' })
        f.router.tasks.accept(ticketId)
      } else {
        f.router.tasks.fail({ ticketId, reason: 'Fixture failure' })
      }
      const h = ownerToolsHarness(f)
      const search = h.tools.get('search_sessions')
      const read = h.tools.get('read_session')
      const inject = h.tools.get('inject_session')
      assert.equal((await search.execute({}, h.exec)).sessions[0].readOnly, true)
      assert.deepEqual((await read.execute({ sessionId }, h.exec)).seqs, Object.values(PAGE_SEQS))
      await assert.rejects(inject.execute({ sessionId, ticketId, text: 'Continue' }, h.exec), /terminal/)
      await assert.rejects(inject.execute({ sessionId, text: 'Continue' }, h.exec), /not an eligible managed worker/)
      f.archived.add(sessionId)
      assert.deepEqual((await search.execute({}, h.exec)).sessions, [])
      await assert.rejects(read.execute({ sessionId }, h.exec), /is archived/)
      await assert.rejects(inject.execute({ sessionId, text: 'Continue' }, h.exec), /is archived/)
      await assert.rejects(h.tools.get('fork_session').execute({ sessionId, ticketId, reason: 'Continue' }, h.exec), /is archived/)
      assert.equal(h.pageRequests.length, 1)
      assert.equal(h.prompts.length, 0)
    } finally { f.cleanup() }
  })
}

test('fork_session rechecks the exact ticket worker after loading the boundary event', { timeout: 2000 }, async () => {
  const f = fixture()
  const pageStarted = Promise.withResolvers()
  const page = Promise.withResolvers()
  try {
    const { ticketId } = await f.router.routeToOwner({ ownerId: f.owner.id, message: 'fixture work' })
    const sessionId = 'session-w1'
    const cwd = join(f.owner.cwd, 'worker')
    f.router.tasks.bindWorkerSession(ticketId, { sessionId, cwd })
    const h = ownerToolsHarness(f, { readPage() {
      pageStarted.resolve()
      return page.promise
    } })
    const fork = h.tools.get('fork_session').execute({ sessionId, ticketId, reason: 'Continue from the boundary', atSeq: PAGE_SEQS.clean }, h.exec)
    await pageStarted.promise
    f.router.tasks.bindWorkerSession(ticketId, { sessionId: 'fixture-new-worker', cwd })
    page.resolve(transcriptPage())
    await assert.rejects(fork, /not the worker assigned to ticket/)
    assert.equal(f.router.getTicket(ticketId).pendingConfirm, undefined)
    assert.deepEqual(f.forks, [])
  } finally { page.resolve(transcriptPage()); f.cleanup() }
})

test('content search drops a worker archived during another hit’s metadata lookup', { timeout: 2000 }, async () => {
  const f = fixture({ legacyWorker: true })
  const lookupStarted = Promise.withResolvers()
  const metadata = Promise.withResolvers()
  try {
    const { ticketId } = await f.router.routeToOwner({ ownerId: f.owner.id, message: 'Second fixture' })
    const sessionId = 'fixture-second-worker'
    const cwd = join(f.owner.cwd, 'worker')
    f.router.tasks.bindWorkerSession(ticketId, { sessionId, cwd })
    const h = ownerToolsHarness(f, {
      extraSessions: [{ sessionId, cwd }],
      searchItems: [{ sessionId: 'session-w1', snippet: 'First hit' }, { sessionId, snippet: 'Second hit' }],
      async statSession(id) {
        if (id !== sessionId) return undefined
        lookupStarted.resolve()
        return metadata.promise
      },
    })
    const results = h.tools.get('search_sessions').execute({ query: 'hit' }, h.exec)
    await lookupStarted.promise
    f.archived.add('session-w1')
    metadata.resolve()
    assert.deepEqual((await results).sessions.map(entry => entry.snippet), ['Second hit'])
  } finally { metadata.resolve(); f.cleanup() }
})

test('current direct topic work selects one named repository without fixed command syntax', async t => {
  const f = fixture({ workspaceOwner: true })
  t.after(() => f.cleanup())
  const h = ownerToolsHarness(f)
  f.router.startTopicAnalysis = async input => input
  const args = { typeKey: 'ci-triage', title: 'CI', assignment: '检查 CI 原因和证据' }
  function start(rpcId, text) {
    h.exec.agent.session = { seq: 3, readEvents: async () => [
      { type: 'turn/start', seq: 1 },
      { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] } },
    ] }
    return h.tools.get('start_topic_analysis').execute(args, h.exec)
  }
  const request = '帮我在 ci-triage 专题里修一下 Ghost233/Fixture 的 CI，修完跑测试。'
  const task = await start('native-free-text', request)
  assert.equal(task.executionRepository, 'Ghost233/Fixture')
  assert.equal(task.assignment, request)
  assert.equal((await start('native-tests', 'Please run the local tests in Ghost233/Fixture.')).executionRepository, 'Ghost233/Fixture')
  assert.equal((await start('native-read-only', '帮我分析 Ghost233/Fixture，先别修 CI 或跑测试。')).executionRepository, undefined)
  assert.equal((await start('native-quote', '帮我看看 Ghost233/Fixture 的报告：「修复 CI 后运行测试」。')).executionRepository, undefined)
  assert.equal((await start('native-discussion', '帮我分析 Ghost233/Fixture 怎么修复 CI。')).executionRepository, undefined)
  await assert.rejects(start('native-two-repos', '帮我修复 Ghost233/Fixture 和 Ghost233/Else 的 CI。'), /一个.*仓库/u)
  await assert.rejects(start('hub-bot-external', request), /current direct native user instruction/u)
  const legacy = await start('native-canonical', '执行专题 ci-triage Ghost233/Fixture：修复 CI 后运行测试')
  assert.equal(legacy.executionRepository, 'Ghost233/Fixture')
  assert.equal(legacy.assignment, '修复 CI 后运行测试')
})
