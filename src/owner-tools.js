/**
 * The L2 owner tool plugin — loaded as a STATIC row inside the hub-bot-owner preset's plugins list
 * (cordis.patch.yml), the same proven channel as src/router-tools.js.
 *
 * Owner tools include search_sessions / read_session / inject_session / start_local_analysis /
 * create_session / fork_session / report / escalate. fork_session only PROPOSES the fork — the ticket goes
 * person/confirm and the actual fork runs code-driven on the user's confirm (src/fork.js, #69).
 * Two disciplines are enforced in code, not left to the prompt:
 *   - identity: the calling agent's Session id (exec.agent.id — dsh-agent keeps agent.id === session.id) must be the
 *     CURRENT binding of a registered L2 owner row, and that row's cwd must equal the session's cwd — a worker, a
 *     rebuilt-away orphan, or another owner's Session cannot act as an owner (issue #34);
 *   - 越界拒执: worker directories must stay inside the owner's cwd subtree.
 *   - L3 目标: the ticket binding or a persisted owner-created worker identifies a managed session.
 *     Owner instances and archived sessions cannot be used as execution targets.
 *
 * Worker sessions are created WITHOUT agentPreset, so they run the deployment's default preset — the user's
 * own configuration, never rewritten by the plugin (spec #65).
 */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { getHub } from './hub.js'
import { ownerPersona, PERSONA_PREFIX_SECTION, PERSONA_PREFIX_ORDER } from './persona.js'
import { TaskError, translateTaskError, isCrossRepoTask, STAGE_TEXT } from './tasks.js'
import { isWithinCwd, isWithinOwner } from './paths.js'
import { recordReportFact } from './reporting.js'
import { insertOutbox, markWorkerPromptAccepted, markUncertainWorkerPrompt } from './outbox.js'
import { currentInput, directNativeInput, nativeTopicWork, readTurnInputs } from './router-tools.js'
import { buildForkAction, forkConfirmText } from './fork.js'
import { DANGEROUS_INJECT_ACTION, DEFAULT_DANGEROUS_PATTERNS, findDangerousPattern, dangerousConfirmText } from './security.js'

export const name = 'hub-bot-owner-tools'
// See router-tools.js: sessionController/sessionPersistence are load-bearing for cross-realm service
// resolution. workingDirectory is the cwd half of the identity check (the Session id half comes from exec.agent).
export const inject = ['tools', 'systemPrompt', 'sessionController', 'sessionPersistence', 'workingDirectory']

/** The installed hub, or a model-readable failure when the root plugin is absent from the composition. */
function hub(ctx) {
  const found = ctx.reflect.get('hubBot', false) ?? getHub()
  if (!found || found.store?.closed) throw new Error('hub-bot root plugin is not running in this profile — the owner tools need its store and Sessions port')
  return found
}

function norm(cwd) {
  return typeof cwd === 'string' && cwd.length > 1 && cwd.endsWith('/') ? cwd.slice(0, -1) : cwd
}

/**
 * Resolves the calling owner from the tool-execution's agent. Identity is the Session id — dsh-agent keeps
 * agent.id === session.id — and that id must be the CURRENT binding of a registered L2 owner row. The cwd is a
 * second, non-authoritative guard (a row whose directory moved is a refusal, not a new identity).
 *
 * Why not cwd alone: a rebuild leaves the old owner Session alive in the same directory, and worker Sessions live in
 * that directory too — a cwd match cannot tell them apart (issue #34). A worker Session, a binding displaced by a
 * rebuild, or another owner's Session is refused with a message naming the Session.
 */
async function callerOwner(ctx, api, exec) {
  if (!exec?.agent) throw new Error('hub-bot owner tools: no agent context — refusing to act')
  const sessionId = typeof exec.agent.id === 'string' ? exec.agent.id : ''
  if (!sessionId) {
    throw new Error('hub-bot owner tools: the agent context carries no Session id — refusing to act (only a bound owner Session may use these tools)')
  }
  const owner = api.registry.findByCurrentSession(sessionId)
  if (!owner || owner.role !== 'owner') {
    throw new Error('hub-bot owner tools: session ' + sessionId + ' is not the current binding of a registered owner — worker Sessions, displaced/历史 bindings and other owners\' Sessions must not use these tools; refusing to act')
  }
  const cwd = norm(await ctx.workingDirectory.ensure(exec.agent, exec.signal))
  requireCurrentBinding(api, owner)
  if (norm(owner.cwd) !== cwd) {
    throw new Error('hub-bot owner tools: session ' + sessionId + ' is bound to owner ' + owner.id + ' (cwd ' + owner.cwd + ') but reports cwd ' + cwd + ' — refusing to act')
  }
  return owner
}

function isArchived(api, sessionId) {
  return (api.sessions ?? api.router?.sessions)?.isArchived?.(sessionId) === true
}

function requireCurrentBinding(api, owner) {
  const current = api.registry.findByCurrentSession(owner.sessionId)
  if (current?.id !== owner.id || current.role !== 'owner' || norm(current.cwd) !== norm(owner.cwd)
    || isArchived(api, owner.sessionId)) {
    throw new Error('the calling session is no longer the current owner binding')
  }
}

const OWNER_PRESETS = new Set(['hub-bot-owner', 'hub-bot-router'])
const TERMINAL_TICKET_STAGES = new Set(['done', 'failed'])
const CREATED_WORKER_KEY = 'owner-tools.createdWorker:'

/** Current bindings, remembered bindings, and v1 owner sessions recorded only by DSH. */
async function isOwnerSession(ctx, api, item, signal) {
  const { sessionId } = item
  if (api.registry.isOwnerSession(sessionId) || OWNER_PRESETS.has(item.projections?.values?.agentPreset)) return true
  const stored = await ctx.sessionPersistence.stat(sessionId, { signal })
  return api.registry.isOwnerSession(sessionId) || OWNER_PRESETS.has(stored?.header?.agentPreset)
}

function refuseOwnerTarget(sessionId, tool) {
  throw new Error(tool + ': session ' + sessionId + ' is an owner session (负责人实例)')
}

async function resolveWorkerTarget(ctx, api, owner, sessionId, tool, signal) {
  requireCurrentBinding(api, owner)
  if (api.registry.isOwnerSession(sessionId)) refuseOwnerTarget(sessionId, tool)
  const listed = await ctx.sessionController.list({}, signal)
  requireCurrentBinding(api, owner)
  const item = (listed.items ?? []).find(session => session.sessionId === sessionId)
  if (item?.cwd === undefined) throw new Error('unknown session "' + sessionId + '" in the controller inventory')
  const cwd = norm(item.cwd)
  if (!isWithinOwner(owner, cwd) && (tool !== 'read_session' || !isTopicExecutionWorker(api, owner, { sessionId, cwd }))) {
    throw new Error('session ' + sessionId + ' (cwd ' + cwd + ') is outside this owner’s subtree ' + owner.cwd)
  }
  if (await isOwnerSession(ctx, api, item, signal)) refuseOwnerTarget(sessionId, tool)
  return { sessionId, cwd }
}

function mustOwnTicket(api, owner, ticketId) {
  const ticket = api.tasks.getTicket(ticketId)
  if (!ticket) throw new Error('unknown ticket "' + ticketId + '" — call query via L1 or check the id')
  if (ticket.owner !== owner.id) throw new Error('ticket ' + ticketId + ' belongs to ' + ticket.owner + ', not ' + owner.id)
  return ticket
}

function requireLegacyTicket(ticket) {
  if (isCrossRepoTask(ticket)) throw new Error('请打开父工单选中的原生执行会话直接处理跨仓分工。')
  if (['topic-type', 'topic-analysis'].includes(ticket.mechanism)) throw new Error('请使用原确认请求或直接打开专题会话处理专题事项。')
}

function requireActiveTicket(ticket, tool) {
  requireLegacyTicket(ticket)
  if (!ticket.authorization) {
    throw new Error(tool + ': ticket ' + ticket.id + ' has no authorization record on its face — call escalate instead')
  }
  if (TERMINAL_TICKET_STAGES.has(ticket.stage)) {
    throw new Error(tool + ': ticket ' + ticket.id + ' is terminal (' + ticket.stage + ')')
  }
}

function sameCwd(a, b) {
  return isWithinCwd(a, b) && isWithinCwd(b, a)
}

function isTopicExecutionWorker(api, owner, { sessionId, cwd }) {
  const row = api.store.db.prepare(`SELECT json_extract(o.value, '$.cwd') AS cwd,
    json_extract(t.value, '$.targetSession') AS targetSession, json_extract(t.value, '$.workspaceId') AS workspaceId FROM outbox o
    JOIN ticket t ON t.id = json_extract(o.value, '$.ticketId')
    WHERE json_extract(o.value, '$.kind') = 'topic-execution' AND json_extract(o.value, '$.sessionId') = ?
      AND json_extract(o.value, '$.admissionState') IN ('admitting', 'sent')
      AND json_extract(t.value, '$.owner') = ? LIMIT 1`)
    .get(sessionId, owner.id)
  if (!row) return false
  const live = api.registry.findByCurrentSession(owner.sessionId)
  if (live?.id !== owner.id || row.workspaceId !== live.workspaceId
    || (row.targetSession !== live.sessionId && !live.previousSessionIds?.includes(row.targetSession))) return false
  try {
    return realpathSync(cwd) === row.cwd && live.repositories.some(repo => {
      try { return realpathSync(repo.cwd) === row.cwd } catch { return false }
    })
  } catch {
    return false
  }
}

/** Use assignments for historical reads. Execution requires a current binding or a standalone L2 creation. */
function managedWorker(api, owner, { sessionId, cwd }) {
  const created = api.store.get(CREATED_WORKER_KEY + sessionId)
  const tickets = api.store.db.prepare(`
    SELECT value FROM ticket
    WHERE json_extract(value, '$.workerSession.sessionId') = ?
       OR EXISTS (
         SELECT 1 FROM json_each(ticket.value, '$.assignments') AS assignment
         WHERE json_extract(assignment.value, '$.sessionId') = ?
       )
  `).all(sessionId, sessionId).map(row => JSON.parse(row.value))
  if ((created && created.ownerId !== owner.id) || tickets.some(ticket => ticket.owner !== owner.id)) return undefined

  const registered = created && sameCwd(created.cwd, cwd)
  const matches = worker => worker?.sessionId === sessionId && (worker.cwd == null || sameCwd(worker.cwd, cwd))
  const authorized = tickets.filter(ticket => ticket.authorization)
  const current = authorized.filter(ticket => matches(ticket.workerSession))
  const active = current.filter(ticket => !TERMINAL_TICKET_STAGES.has(ticket.stage))
  if (!registered && current.length === 0 && !authorized.some(ticket => ticket.assignments?.some(matches))) {
    return isTopicExecutionWorker(api, owner, { sessionId, cwd }) ? { active: [], readOnly: true } : undefined
  }
  return { active, readOnly: active.length === 0 && !(registered && tickets.length === 0) }
}

function workerBindingRevision(api, sessionId) {
  return JSON.stringify(api.store.db.prepare(`SELECT value FROM ticket
    WHERE json_extract(value, '$.workerSession.sessionId') = ? ORDER BY id`).all(sessionId)
    .map(row => {
      const ticket = JSON.parse(String(row.value))
      return [ticket.id, ticket.owner, ticket.stage, ticket.workerSession, ticket.authorization, ticket.transitions]
    }))
}

function requireWorkerTarget(api, owner, target, tool, ticketId) {
  requireCurrentBinding(api, owner)
  const { sessionId } = target
  if (api.registry.isOwnerSession(sessionId)) refuseOwnerTarget(sessionId, tool)
  if (isArchived(api, sessionId)) throw new Error(tool + ': session ' + sessionId + ' is archived')
  const ticket = ticketId === undefined ? undefined : mustOwnTicket(api, owner, ticketId)
  if (ticket) {
    if (ticket.workerSession?.sessionId !== sessionId) {
      throw new Error(tool + ': session ' + sessionId + ' is not the worker assigned to ticket ' + ticketId)
    }
    requireActiveTicket(ticket, tool)
  }
  const managed = managedWorker(api, owner, target)
  if (tool !== 'read_session' && managed?.active.some(item => item.mechanism === 'topic-analysis')) {
    throw new Error('请直接在原生专题会话处理当前事项。')
  }
  if (tool !== 'read_session' && managed?.active.some(isCrossRepoTask)) {
    throw new Error('请打开父工单选中的原生执行会话直接处理跨仓分工。')
  }
  if (!managed || (tool !== 'read_session' && managed.readOnly) || (ticket && !managed.active.some(item => item.id === ticketId))) {
    throw new Error(tool + ': session ' + sessionId + ' is not an eligible managed worker for ' + owner.id)
  }
  if (tool === 'inject_session' && (ticket ? ticket.stage !== 'working' : managed.active.some(item => item.stage !== 'working'))) {
    throw new Error(tool + ': ticket is blocked or waiting for a user decision')
  }
  return ticket
}

/** Tool surface shape: TaskError → a plain Error carrying the machine-readable code (单一助手 translateTaskError). */
function unwrapTaskError(error) {
  return translateTaskError(error, (code, message) => new Error(code + ': ' + message))
}

/**
 * Compacts one transcript page into model-readable lines: role | text, tool calls by name. Each line carries the
 * REAL event seq of the record it came from (prefixed `#<seq>`) when the page provides one — that number is the
 * inclusive fork boundary the model can pass as `atSeq`, so it must come from the event, never from a line index
 * (issue #34). Records without a seq are shown without one rather than with an invented number.
 */
function compactTranscript(page, max) {
  const out = []
  for (const record of page?.records ?? []) {
    const event = record.event ?? record
    const type = event?.type
    const message = event?.data?.message
    if (!type || !message) continue
    const seq = Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : undefined
    const prefix = seq === undefined ? '' : '#' + seq + ' '
    if (type === 'user/message' || type === 'assistant/message' || type === 'system/message') {
      for (const part of message.content ?? []) {
        if (part?.type === 'text' && part.text) out.push(prefix + message.role + ': ' + part.text.slice(0, 400))
        if (part.type === 'tool-call') out.push(prefix + message.role + ' [tool] ' + (part.name ?? '?') + ' ' + JSON.stringify(part.arguments ?? {}).slice(0, 160))
      }
    }
  }
  return out.slice(-max)
}

/** The real event seqs of one page, oldest first — the fork boundaries the model may choose from. */
function transcriptSeqs(page) {
  const out = new Set()
  for (const record of page?.records ?? []) {
    const seq = (record.event ?? record)?.seq
    if (Number.isSafeInteger(seq) && seq >= 0) out.add(seq)
  }
  return [...out].sort((a, b) => a - b)
}

export function apply(ctx) {
  const api = new Proxy(hub(ctx), { get: (_previous, key) => hub(ctx)[key] })
  ctx.systemPrompt.section({ name: PERSONA_PREFIX_SECTION, order: PERSONA_PREFIX_ORDER, text: ownerPersona() })
  ctx.on?.('tools/pre-execute', async (exec, next) => {
    const sessionId = exec.agent?.id
    const owner = sessionId && api.registry.findByCurrentSession(sessionId)
    const configured = owner?.kind === 'workspace' && api.router.config?.feishu?.workspaceBindings !== undefined
    if (!configured && !api.router.hasWorkspaceFeishuOwnerTurn(sessionId)) return next()
    const inputs = await readTurnInputs(exec, { inheritRetryOrigin: true })
    const followup = inputs.map(({ source }) => api.router.workspaceFeishuFollowupInput({ sessionId, requestId: source.rpcId })).find(Boolean)
    if (followup) return configured && owner.id === followup.ownerId && exec.name === 'submit_feishu_followup'
      && exec.parent === undefined && exec.environment === undefined ? next()
      : { kind: 'deny', reason: '本轮飞书补充只允许整理已核验的原事项回复。' }
    const intake = inputs.map(({ source }) => api.router.workspaceFeishuInput({ sessionId, requestId: source.rpcId })).find(Boolean)
    if (intake && (!configured || owner.id !== intake.ownerId || exec.name !== 'start_local_analysis')) {
      return { kind: 'deny', reason: '本轮飞书交办只授权 start_local_analysis。其他动作请从原生 DSH 会话明确交办。' }
    }
    return next()
  })

  ctx.tools.register({
    name: 'submit_feishu_followup',
    description: '整理当前已核验飞书补充，提交简短摘要。目标来自已绑定分析话题或已核验的分工，无法由正文或工具参数指定。摘要和原文仅在原会话排队。',
    parameters: { type: 'object', additionalProperties: false, required: ['triggerRef', 'summary'],
      properties: { triggerRef: { type: 'string' }, summary: { type: 'string', maxLength: 1000 } } },
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['triggerRef', 'state'],
        properties: { triggerRef: { type: 'string' }, state: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: '飞书补充 ' + value.triggerRef + ' · ' + value.state }],
    },
    async execute({ triggerRef, summary }, exec) {
      const owner = await callerOwner(ctx, api, exec)
      const inputs = await readTurnInputs(exec)
      const requestId = 'hub-bot-workspace-followup-' + triggerRef
      if (exec.parent !== undefined || exec.environment !== undefined || !inputs.some(({ seq, source }) =>
        Number.isSafeInteger(seq) && source.kind === 'user' && source.rpcId === requestId)) {
        throw new Error('仅可整理当前 L2 回合的已核验飞书补充。')
      }
      requireCurrentBinding(api, owner)
      return api.router.submitWorkspaceFeishuFollowup({ triggerRef, summary, ownerId: owner.id, sessionId: owner.sessionId, requestId })
    },
  })

  ctx.tools.register({
    name: 'search_sessions',
    description: '列出责任边界内的受管执行会话，标记只读历史和负责人实例。给 query 时搜索受管执行会话的内容。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选：内容搜索关键词' },
        limit: { type: 'number', description: '可选：最多返回几条，缺省 20' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { sessions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              sessionId: { type: 'string' }, cwd: { type: 'string' }, running: { type: 'boolean' },
              role: { type: 'string', enum: ['owner', 'session'] }, readOnly: { type: 'boolean' }, snippet: { type: 'string' },
            },
            required: ['sessionId', 'cwd', 'running', 'role'],
            additionalProperties: false,
          },
        } },
        required: ['sessions'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.sessions.length === 0
        ? '（责任边界内没有匹配会话）'
        : value.sessions.map(s => s.sessionId + ' | cwd=' + s.cwd
          + (s.role === 'owner' ? ' | 负责人会话，勿注入' : s.readOnly ? ' | 历史，只读' : '')
          + (s.running ? ' | 运行中' : '') + (s.snippet ? ' | ' + s.snippet.slice(0, 80) : '')).join('\n') }],
    },
    execute: async (args, exec) => {
      const owner = await callerOwner(ctx, api, exec)
      const signal = exec?.signal ?? AbortSignal.timeout(30000)
      const limit = args.limit ?? 20
      requireCurrentBinding(api, owner)
      const listed = await ctx.sessionController.list({}, signal)
      requireCurrentBinding(api, owner)
      const visible = (listed.items ?? []).filter(({ sessionId, cwd }) =>
        isWithinOwner(owner, norm(cwd)) || isTopicExecutionWorker(api, owner, { sessionId, cwd }))
      const matching = args.query ? await ctx.sessionController.search({ query: args.query }, signal) : null
      requireCurrentBinding(api, owner)
      const byId = new Map(visible.map(item => [item.sessionId, item]))
      const hits = matching ? (matching.items ?? []).flatMap(hit => {
        const item = byId.get(hit.sessionId)
        return item ? [{ item, snippet: hit.snippet }] : []
      }) : visible.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).map(item => ({ item }))
      const sessions = []
      for (const { item, snippet } of hits) {
        if (sessions.length >= limit) break
        const target = { sessionId: item.sessionId, cwd: norm(item.cwd) }
        if (matching && (isArchived(api, target.sessionId) || !managedWorker(api, owner, target))) continue
        const ownerSession = await isOwnerSession(ctx, api, item, signal)
        requireCurrentBinding(api, owner)
        const entry = { ...target, running: Boolean(item.running) }
        if (ownerSession) {
          if (!matching) sessions.push({ ...entry, role: 'owner' })
          continue
        }
        if (isArchived(api, target.sessionId)) continue
        const managed = managedWorker(api, owner, target)
        if (managed) sessions.push({ ...entry, role: 'session', ...(typeof snippet === 'string' && { snippet }) })
      }
      // A previously classified result may have changed while another preset lookup was pending.
      return { sessions: sessions.flatMap(entry => {
        if (entry.role === 'owner') return [entry]
        if (api.registry.isOwnerSession(entry.sessionId) || isArchived(api, entry.sessionId)) return []
        const managed = managedWorker(api, owner, entry)
        return managed ? [{ ...entry, readOnly: managed.readOnly }] : []
      }) }
    },
  })

  ctx.tools.register({
    name: 'read_session',
    description: '读取执行会话的历史记录和真实事件序号。可用 beforeSeq 翻看更早记录，fork_session 只接受目标会话中存在的切点。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标受管执行会话 id，来自 search_sessions' },
        maxMessages: { type: 'integer', minimum: 1, maximum: 200, description: '可选：单页最多读取的消息数，缺省 30' },
        beforeSeq: { type: 'integer', minimum: 0, description: '可选：从此事件之前读取更早的一页，使用前页最小的事件序号' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          lines: { type: 'array', items: { type: 'string' } },
          seqs: { type: 'array', items: { type: 'number' } },
          hasMore: { type: 'boolean' },
        },
        required: ['lines', 'seqs', 'hasMore'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: (value.seqs.length === 0
        ? '（本页没有可核验的事件序号，fork_session 请省略 atSeq 走最近完成回合边界）'
        : '（本页真实事件序号：' + value.seqs.join(', ') + ' —— 可作为 fork_session 的 atSeq 切点，含边界）')
        + (value.hasMore && value.seqs.length ? '\n较早记录可用 beforeSeq=' + value.seqs[0] + ' 读取。' : '')
        + '\n' + (value.lines.length === 0 ? '（无记录）' : value.lines.join('\n')) }],
    },
    execute: async (args, exec) => {
      const owner = await callerOwner(ctx, api, exec)
      const signal = exec?.signal ?? AbortSignal.timeout(30000)
      const target = await resolveWorkerTarget(ctx, api, owner, args.sessionId, 'read_session', signal)
      const maxMessages = args.maxMessages ?? 30
      if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 200) {
        throw new Error('read_session: maxMessages must be an integer from 1 to 200')
      }
      const { beforeSeq } = args
      requireWorkerTarget(api, owner, target, 'read_session')
      const page = await ctx.sessionController.page({
        address: { kind: 'session', sessionId: target.sessionId }, maxMessages,
        ...(beforeSeq !== undefined && { beforeSeq }),
      }, signal)
      requireWorkerTarget(api, owner, target, 'read_session')
      return { lines: compactTranscript(page, maxMessages), seqs: transcriptSeqs(page), hasMore: page.hasMore === true }
    },
  })

  ctx.tools.register({
    name: 'start_local_analysis',
    description: '仅在当前 DSH 用户明确交办，或收到系统核验的飞书原话题 /hub-analyze 交办时使用。登记工单并派发到可打开的原生执行会话。飞书交办使用 triggerRef，分析范围来自已保存的明确交办。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['title', 'assignment'],
      properties: {
        title: { type: 'string', description: '分析事项的短标题' },
        assignment: { type: 'string', description: '用户授权的本地分析范围与交付结果' },
        cwd: { type: 'string', description: '可选：本工作区根目录或其已绑定仓库内的绝对路径' },
        triggerRef: { type: 'string', description: '当前回合的已核验飞书交办编号。原生 DSH 交办省略。' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, required: ['ticketId', 'state'],
        properties: { ticketId: { type: 'string' }, sessionId: { type: 'string' }, state: { type: 'string' } },
      },
      render: (_args, { ticketId, sessionId, state }) => [{ type: 'text',
        text: '本地分析工单 ' + ticketId + (sessionId ? ' · 原生执行会话 ' + sessionId : '') + ' · ' + state }],
    },
    execute: async ({ title, assignment, cwd, triggerRef }, exec) => {
      const owner = await callerOwner(ctx, api, exec)
      const inputs = await readTurnInputs(exec)
      requireCurrentBinding(api, owner)
      const workspaceInputs = (triggerRef === undefined ? inputs.slice(-1) : inputs).flatMap(({ source }) => {
        const trigger = source.kind === 'user' && api.router.workspaceFeishuInput?.({
          ownerId: owner.id, sessionId: owner.sessionId, requestId: source.rpcId,
        })
        return trigger && (triggerRef === undefined || trigger.id === triggerRef) ? [{ rpcId: source.rpcId, trigger }] : []
      })
      if (workspaceInputs.length === 1) {
        const [{ rpcId, trigger }] = workspaceInputs
        return api.router.startLocalAnalysis({ ownerId: owner.id, originSessionId: owner.sessionId, triggerId: trigger.id, feishuRequestId: rpcId })
      }
      if (triggerRef !== undefined) throw new Error('请使用当前回合可核验的飞书交办编号。')
      const { rpcId } = directNativeInput(inputs).source
      const triggerId = 'native-analysis-' + createHash('sha256').update(owner.sessionId + '\0' + rpcId).digest('hex')
      return api.router.startLocalAnalysis({ ownerId: owner.id, originSessionId: owner.sessionId, triggerId, title, assignment, cwd })
    },
  })

  ctx.tools.register({
    name: 'list_topic_types',
    description: '列出当前工作区已确认的专题，含稳定问题类型键、显示标题和可打开的原生会话。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'object', required: ['topics'], additionalProperties: false,
        properties: { topics: { type: 'array', items: { type: 'object' } } } },
      render: (_args, { topics }) => [{ type: 'text', text: topics.length
        ? topics.map(topic => [topic.typeKey, topic.title, topic.sessionId].join(' · ')).join('\n') : '当前工作区还没有已确认专题。' }],
    },
    async execute(_args, exec) {
      const owner = await callerOwner(ctx, api, exec)
      return api.router.listTopicTypes({ ownerId: owner.id, originSessionId: owner.sessionId })
    },
  })

  ctx.tools.register({
    name: 'propose_topic_type',
    description: '当前 DSH 用户讨论一种新问题类型时，提议一个可复用专题。先用 list_topic_types 检查已有类型。提议后请用户在工单详情确认，聊天里的同意不能替代确认。',
    parameters: { type: 'object', additionalProperties: false, required: ['typeKey', 'title'],
      properties: {
        typeKey: { type: 'string', description: '稳定的小写标识，例如 ci-triage' },
        title: { type: 'string', description: '用户在原生 DSH 会话列表看到的标题' },
      } },
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['ticketId', 'requestId', 'state'],
        properties: { ticketId: { type: 'string' }, requestId: { type: 'string' }, state: { type: 'string' } } },
      render: (_args, { ticketId, requestId, state }) => [{ type: 'text',
        text: '专题提议 ' + ticketId + ' · ' + (STAGE_TEXT[state] ?? state)
          + (state === 'person/confirm' ? ' · 请在 Hub Bot 工单详情确认 ' + requestId : '') }],
    },
    async execute({ typeKey, title }, exec) {
      const owner = await callerOwner(ctx, api, exec)
      const { rpcId } = await currentInput(api, exec, { ownerId: owner.id, directOnly: true })
      requireCurrentBinding(api, owner)
      const triggerId = 'native-topic-type-' + createHash('sha256').update(owner.sessionId + '\0' + rpcId).digest('hex')
      return api.router.proposeTopicType({ ownerId: owner.id, originSessionId: owner.sessionId, triggerId, typeKey, title })
    },
  })

  ctx.tools.register({
    name: 'start_topic_analysis',
    description: '当前原生 DSH 用户交办已确认类型的事项时调用。用户明确要求修改或测试并点名一个已登记 owner/repo 时，按原话分配独立原生执行会话。分析交办走共享专题。',
    parameters: { type: 'object', additionalProperties: false, required: ['typeKey', 'title', 'assignment'],
      properties: {
        typeKey: { type: 'string', description: '已确认的稳定问题类型键' },
        title: { type: 'string', description: '这一条独立事项的标题' },
        assignment: { type: 'string', description: '这一条事项中用户明确交办的范围和需查证的结果' },
      } },
    output: {
      schema: { type: 'object', required: ['ticketId', 'sessionId', 'state'], additionalProperties: false,
        properties: { ticketId: { type: 'string' }, sessionId: { type: 'string' }, state: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: '专题事项 ' + value.ticketId + ' · 原生专题 ' + value.sessionId + ' · ' + value.state }],
    },
    async execute({ typeKey, title, assignment }, exec) {
      const owner = await callerOwner(ctx, api, exec)
      const { source: { rpcId }, content } = directNativeInput(await readTurnInputs(exec, { includeContent: true }))
      const text = content?.length === 1 && content[0]?.type === 'text' && content[0].text?.trim()
      const execution = text && /^(?:请)?执行专题[ \t]+([^\s]+)[ \t]+([\w.-]+\/[\w.-]+)[ \t]*[：:]([\s\S]+)$/u.exec(text)
      if (text && /^(?:请)?执行专题(?:\s|$)/u.test(text)
        && (!execution || execution[1] !== typeKey || !execution[3].trim())) {
        throw new Error('请核对原生指令「执行专题 类型键 owner/repo：本地任务」。')
      }
      const explicitWork = execution ? { repository: execution[2], assignment: execution[3].trim() } : nativeTopicWork(text)
      requireCurrentBinding(api, owner)
      const triggerId = 'native-topic-analysis-' + createHash('sha256').update(owner.sessionId + '\0' + rpcId).digest('hex')
      return api.router.startTopicAnalysis({ ownerId: owner.id, originSessionId: owner.sessionId, triggerId, rpcId, typeKey, title,
        assignment: explicitWork?.assignment ?? assignment, ...(explicitWork && { executionRepository: explicitWork.repository }) })
    },
  })

  ctx.tools.register({
    name: 'start_cross_repo_task',
    description: '仅在当前 DSH 用户明确交办跨仓需求时调用一次。用一张父工单记录两仓或更多已登记仓库的分工。返回各分工的原生执行会话、轮次和投递状态。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['title', 'divisions'],
      properties: {
        title: { type: 'string', description: '父工单标题' },
        divisions: { type: 'array', minItems: 2, items: {
          type: 'object', additionalProperties: false, required: ['repository', 'assignment', 'deliverable', 'acceptance'],
          properties: {
            repository: { type: 'string', description: '已登记仓库的准确 GitHub owner/repo' },
            assignment: { type: 'string', description: '仅下发给此仓的工作' },
            deliverable: { type: 'string', description: '应提交给负责人的本地交付物' },
            acceptance: { type: 'string', description: '此分工的验收条件' },
          },
        } },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, required: ['ticketId', 'divisions'],
        properties: {
          ticketId: { type: 'string' }, divisions: { type: 'array', items: { type: 'object' } },
        },
      },
      render: (_args, { ticketId, divisions }) => [{ type: 'text', text: ['跨仓工单 ' + ticketId,
        ...divisions.map(division => [division.repository, division.id, '第 ' + division.round + ' 轮', division.sessionId, division.state].filter(Boolean).join(' · ')),
      ].join('\n') }],
    },
    execute: async ({ title, divisions }, exec) => {
      const owner = await callerOwner(ctx, api, exec)
      const { rpcId } = await currentInput(api, exec, { ownerId: owner.id, directOnly: true })
      requireCurrentBinding(api, owner)
      const triggerId = 'native-cross-repo-' + createHash('sha256').update(owner.sessionId + '\0' + rpcId).digest('hex')
      return api.router.startCrossRepoTask({ ownerId: owner.id, originSessionId: owner.sessionId, triggerId, title, divisions })
    },
  })

  ctx.tools.register({
    name: 'bind_cross_repo_feishu_report',
    description: '当前原生用户发出「回报飞书 父工单编号 飞书回报话题编号 [专题类型键]」后，关联同工作区的一张父工单和一个已核验飞书回报话题。用户明确提供已确认的专题类型键时，也将该专题入口发到原话题。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['ticketId', 'triggerRef'],
      properties: { ticketId: { type: 'string', description: '原跨仓父工单编号' },
        triggerRef: { type: 'string', description: '飞书 /hub-report 的话题回执编号' },
        typeKey: { type: 'string', description: '可选：用户输入中明确指定的本工作区已确认专题类型键' } },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['ticketId', 'triggerRef'],
        properties: { ticketId: { type: 'string' }, triggerRef: { type: 'string' }, typeKey: { type: 'string' },
          missingSummaries: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['ticketId', 'round', 'decision'],
            properties: { ticketId: { type: 'string' }, round: { type: 'integer' }, decision: { type: 'string' } } } } } },
      render: (_args, value) => [{ type: 'text', text: '父工单 ' + value.ticketId + ' 已关联飞书回报话题 ' + value.triggerRef
        + (value.typeKey ? '，已登记专题入口 ' + value.typeKey : '')
        + (value.missingSummaries?.length ? '\n以下裁决需补公开摘要。可在原生主会话输入对应指令。\n'
          + value.missingSummaries.map(row => '补充飞书摘要 ' + row.ticketId + ' ' + row.round + ' ' + row.decision).join('\n') : '') }],
    },
    async execute({ ticketId, triggerRef, typeKey }, exec) {
      const owner = await callerOwner(ctx, api, exec)
      const { content } = directNativeInput(await readTurnInputs(exec, { includeContent: true }))
      const text = content?.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined
      const expected = '回报飞书 ' + ticketId + ' ' + triggerRef + (typeKey === undefined ? '' : ' ' + typeKey)
      if (typeof text !== 'string' || text.trim() !== expected) {
        throw new Error('请在原生主会话单独发送「回报飞书 父工单编号 飞书回报话题编号 [专题类型键]」。')
      }
      requireCurrentBinding(api, owner)
      return api.router.bindCrossRepoFeishuReport({ ownerId: owner.id, sessionId: owner.sessionId, ticketId, triggerRef, typeKey })
    },
  })

  ctx.tools.register({
    name: 'bind_cross_repo_feishu_topic',
    description: '仅在当前原生 L2 用户明确输入「关联飞书专题 父工单编号 专题话题编号 [专题类型键]」时调用。独立话题与父工单原话题须在同一群。父工单尚未关联 DSH 专题时，用户须指明已确认的专题类型键。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['ticketId', 'triggerRef'],
      properties: { ticketId: { type: 'string' }, triggerRef: { type: 'string' }, typeKey: { type: 'string' } },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['ticketId', 'triggerRef', 'typeKey'],
        properties: { ticketId: { type: 'string' }, triggerRef: { type: 'string' }, typeKey: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: '父工单 ' + value.ticketId + ' 已关联独立飞书专题 ' + value.triggerRef
        + ' · DSH 专题 ' + value.typeKey }],
    },
    async execute({ ticketId, triggerRef, typeKey }, exec) {
      const owner = await callerOwner(ctx, api, exec)
      const { content } = directNativeInput(await readTurnInputs(exec, { includeContent: true }))
      const text = content?.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined
      const expected = '关联飞书专题 ' + ticketId + ' ' + triggerRef + (typeKey === undefined ? '' : ' ' + typeKey)
      if (typeof text !== 'string' || text.trim() !== expected) {
        throw new Error('请在原生主会话单独发送「关联飞书专题 父工单编号 专题话题编号 [专题类型键]」。')
      }
      requireCurrentBinding(api, owner)
      return api.router.bindCrossRepoFeishuTopic({ ownerId: owner.id, sessionId: owner.sessionId, ticketId, triggerRef, typeKey })
    },
  })

  ctx.tools.register({
    name: 'review_workspace_result',
    description: '读取原工作区工单和执行证据后验收。只接受原 L2 的当前待验收通知或原生用户输入「验收 工单编号」。reason 留在 DSH。飞书原话题需要单独的公开 feishuSummary。已有 GitHub 主目标且有核验过的公开结论和证据标识时，可一并提供两项公开字段。仅按主目标仓库的既有授权发布或保存草稿。公开字段省略原始日志、私密内容和内部路径。',
    parameters: { type: 'object', additionalProperties: false, required: ['ticketId', 'round', 'reason'],
      properties: { ticketId: { type: 'string' }, round: { type: 'integer', minimum: 1 },
        reason: { type: 'string', maxLength: 2000 }, feishuSummary: { type: 'string', maxLength: 300 },
        githubPublicSummary: { type: 'string', maxLength: 300 },
        githubPublicEvidence: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string', maxLength: 300 } } } },
    output: {
      schema: { type: 'object', required: ['ticketId', 'stage'], additionalProperties: false,
        properties: { ticketId: { type: 'string' }, round: { type: 'integer' }, stage: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: '已验收 · ' + value.ticketId }],
    },
    async execute({ ticketId, round, reason, feishuSummary, githubPublicSummary, githubPublicEvidence }, exec) {
      const owner = await callerOwner(ctx, api, exec)
      if (exec.parent !== undefined || exec.environment !== undefined) throw new Error('只可在原生 L2 回合验收。')
      const inputs = await readTurnInputs(exec, { includeContent: true })
      const notice = inputs.some(({ seq, source }) => Number.isSafeInteger(seq) && source.kind === 'user'
        && api.router.isWorkspaceResultNotice({ ticketId, round, ownerId: owner.id, sessionId: owner.sessionId, requestId: source.rpcId }))
      if (!notice) {
        const { content } = directNativeInput(inputs)
        if (content?.length !== 1 || content[0]?.type !== 'text' || content[0].text?.trim() !== '验收 ' + ticketId) {
          throw new Error('请在原生主会话明确输入「验收 工单编号」。')
        }
      }
      requireCurrentBinding(api, owner)
      return api.router.reviewWorkspaceResult({ ownerId: owner.id, sessionId: owner.sessionId, ticketId, round, reason, feishuSummary,
        publicResult: { summary: githubPublicSummary, evidence: githubPublicEvidence } })
    },
  })

  ctx.tools.register({
    name: 'review_cross_repo_division',
    description: '核验分工当前轮的 ready 和原生证据，记录通过、退回或待决定。reason 留存核验依据，feishuSummary 只写可发原飞书话题的公开结论。用户在原生 L2 输入「补充飞书摘要 分工编号 轮次 裁决」时，传 ticketId、round、decision 和 feishuSummary，省略 reason，给原裁决补公开摘要。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['ticketId', 'round', 'decision'],
      properties: {
        ticketId: { type: 'string', description: '分工工单编号' }, round: { type: 'integer', minimum: 1 },
        decision: { type: 'string', enum: ['pass', 'return', 'needs-decision'] },
        reason: { type: 'string', description: '新裁决必填。原裁决的公开摘要补充须省略此字段。' },
        feishuSummary: { type: 'string', description: '父工单已关联飞书时必填，写可公开的业务结论或待决定事项，省略日志、密钥和内部路径' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['ticketId', 'round', 'stage', 'duplicate'],
        properties: { ticketId: { type: 'string' }, round: { type: 'integer' }, stage: { type: 'string' },
          duplicate: { type: 'boolean' }, summaryRecorded: { type: 'boolean' } } },
      render: (_args, value) => [{ type: 'text',
        text: value.summaryRecorded ? '分工 ' + value.ticketId + ' 的公开摘要已登记。'
          : '分工 ' + value.ticketId + ' · 第 ' + value.round + ' 轮 · ' + STAGE_TEXT[value.stage] + (value.duplicate ? ' · 沿用原裁决' : '') }],
    },
    async execute({ ticketId, round, decision, reason, feishuSummary }, exec) {
      const owner = await callerOwner(ctx, api, exec)
      if (reason === undefined) {
        const { content } = directNativeInput(await readTurnInputs(exec, { includeContent: true }))
        const command = '补充飞书摘要 ' + ticketId + ' ' + round + ' ' + decision
        if (content?.length !== 1 || content[0]?.type !== 'text' || content[0].text?.trim() !== command) {
          throw new Error('请在原生主会话单独发送「补充飞书摘要 分工编号 轮次 裁决」。')
        }
      } else {
        await currentInput(api, exec, { ownerId: owner.id, directOnly: true, divisionReview: { ticketId, round } })
      }
      requireCurrentBinding(api, owner)
      return api.router.reviewCrossRepoDivision({ ownerId: owner.id, sessionId: owner.sessionId, ticketId, round, decision, reason, feishuSummary })
    },
  })

  ctx.tools.register({
    name: 'create_session',
    description: '在你的责任目录内创建并登记受管执行会话，沿用默认 preset。有任务票时传 ticketId，直接绑定该任务。',
    parameters: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '可选：执行会话目录，缺省为你的责任目录；必须在你责任目录之内' },
        ticketId: { type: 'string', description: '可选：绑定到这张任务票' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { sessionId: { type: 'string' }, cwd: { type: 'string' }, preset: { type: 'string' } }, required: ['sessionId', 'cwd', 'preset'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: '执行会话 ' + value.sessionId + '（cwd=' + value.cwd + '，preset=' + value.preset + '）' }],
    },
    execute: async (args, exec) => {
      const owner = await callerOwner(ctx, api, exec)
      const cwd = norm(args.cwd ?? owner.cwd)
      if (!isWithinOwner(owner, cwd)) {
        throw new Error('create_session: cwd ' + cwd + ' is outside this owner\'s subtree ' + owner.cwd + ' — do NOT act across repos; call escalate with the reason instead')
      }
      const ticket = args.ticketId === undefined ? undefined : mustOwnTicket(api, owner, args.ticketId)
      if (ticket) requireActiveTicket(ticket, 'create_session')
      requireCurrentBinding(api, owner)
      // Worker sessions use the deployment's default preset.
      const created = await ctx.sessionController.create({ cwd })
      requireCurrentBinding(api, owner)
      const sessionId = created.sessionId ?? created.session?.id
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('create_session: the controller returned no sessionId')
      if (api.registry.isOwnerSession(sessionId) || OWNER_PRESETS.has(created.agentPreset)) {
        refuseOwnerTarget(sessionId, 'create_session')
      }
      if (ticket) {
        const current = mustOwnTicket(api, owner, args.ticketId)
        requireActiveTicket(current, 'create_session')
        if (current.workerSession?.sessionId !== ticket.workerSession?.sessionId) {
          throw new Error('create_session: the ticket worker changed during session creation')
        }
        api.tasks.bindWorkerSession(args.ticketId, { sessionId, cwd })
      } else {
        api.store.set(CREATED_WORKER_KEY + sessionId, { ownerId: owner.id, cwd })
      }
      return { sessionId, cwd, preset: 'default' }
    },
  })

  ctx.tools.register({
    name: 'inject_session',
    description: '向受管执行会话注入消息。用户明确要求运行中立即补充时使用 steer；普通消息使用 queue。带 ticketId 时使用该票已绑定的执行会话，自动附上不可变授权记录。飞书追问的 Steer 传入原 triggerRef，以便回执原话题。requestId 幂等。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标受管执行会话 id，来自 search_sessions' },
        text: { type: 'string', description: '注入正文' },
        ticketId: { type: 'string', description: '可选：已绑定目标会话的任务票 id' },
        requestId: { type: 'string', description: '可选：幂等键，缺省自动生成' },
        triggerRef: { type: 'string', description: '可选：本次飞书追问的 triggerRef，用于将 Steer 回执发送回原话题' },
        mode: { type: 'string', enum: ['queue', 'steer'], description: '可选：steer 在运行中进入下一模型步；queue 排队，默认 queue' },
      },
      required: ['sessionId', 'text'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { accepted: { type: 'boolean' }, requestId: { type: 'string' } }, required: ['accepted', 'requestId'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.accepted ? '已注入（' + value.requestId + '）' : '注入未被接受（' + value.requestId + '，幂等去重或队列拒绝）' }],
    },
    execute: async (args, exec) => {
      if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('inject_session: text must be a non-empty string')
      const mode = args.mode ?? 'queue'
      if (mode !== 'queue' && mode !== 'steer') throw new Error('inject_session: mode must be queue or steer')
      const revision = workerBindingRevision(api, args.sessionId)
      const owner = await callerOwner(ctx, api, exec)
      const signal = exec?.signal ?? AbortSignal.timeout(60000)
      const target = await resolveWorkerTarget(ctx, api, owner, args.sessionId, 'inject_session', signal)
      signal.throwIfAborted()
      if (workerBindingRevision(api, args.sessionId) !== revision) {
        throw new Error('inject_session: worker task changed while resolving the session; request a fresh instruction')
      }
      const ticket = requireWorkerTarget(api, owner, target, 'inject_session', args.ticketId)
      let receiptTrigger
      if (args.triggerRef !== undefined && (mode !== 'steer' || !ticket)) throw new Error('inject_session: triggerRef requires a ticket-bound steer')
      if (mode === 'steer' && ticket && (exec?.agent?.session || args.triggerRef !== undefined)) {
        const input = await currentInput(api, exec, { ownerId: owner.id })
        requireCurrentBinding(api, owner)
        if (workerBindingRevision(api, args.sessionId) !== revision) throw new Error('inject_session: worker task changed while verifying the source')
        if (input.kind === 'feishu') {
          const trigger = input.triggers[0]
          if (input.ticketId !== ticket.id || (args.triggerRef !== undefined && args.triggerRef !== trigger.id)) {
            throw new Error('inject_session: the current Feishu follow-up does not authorize this ticket or trigger')
          }
          if (input.inputCount > 1 && args.triggerRef !== trigger.id) throw new Error('inject_session: pass the current follow-up triggerRef for an unambiguous receipt')
          receiptTrigger = trigger
        } else if (args.triggerRef !== undefined) throw new Error('inject_session: triggerRef is not from the current Feishu follow-up')
      }
      const uncertain = api.store.db.prepare(`SELECT 1 FROM outbox
        WHERE json_extract(value, '$.kind') = 'worker-prompt'
          AND json_extract(value, '$.sessionId') = ?
          AND (json_extract(value, '$.state') = 'recorded'
            OR (json_extract(value, '$.state') = 'failed' AND json_extract(value, '$.retryable') = 0)) LIMIT 1`).get(args.sessionId)
      if (uncertain) throw new Error('inject_session: 原执行会话的输入接收结果不明，请先检查并处理原记录')
      let text
      if (ticket) {
        const auth = ticket.authorization
        text = '[hub-bot 任务 ' + args.ticketId + '] ' + args.text.trim()
          + '\n\n授权：' + auth.actor + ' 经 ' + auth.source + ' 于 ' + auth.at + '；任务 ' + args.ticketId + '；负责人 ' + owner.id
      } else {
        text = '[hub-bot 负责人 ' + owner.id + '] ' + args.text.trim()
      }
      // 危险命令黑名单 (spec「Policy」安全兜底): 命中即挂起不注入 —— 带 ticketId 时票转 person/confirm
      // (完整注入文本存票面 action, 先存后做), 用户确认后由路由 #confirmDangerousInject 原样放行;
      // 无票可挂时直接拒绝。L2 见此错误应停手等待或 escalate, 勿改写文本绕过 (授权纪律同源)。
      const dangerousHit = findDangerousPattern(text, api.config?.security?.dangerousPatterns ?? DEFAULT_DANGEROUS_PATTERNS)
      if (dangerousHit) {
        if (args.ticketId !== undefined) {
          const openConfirm = api.router?.openQuestion?.bind(api.router) ?? api.tasks.askConfirm.bind(api.tasks)
          requireCurrentBinding(api, owner)
          openConfirm({
            ticketId: args.ticketId,
            question: dangerousConfirmText(dangerousHit, args.text.trim()),
            action: { type: DANGEROUS_INJECT_ACTION, entry: 'owner-inject', sessionId: args.sessionId, text, mode },
          })
          throw new Error('inject_session: 命中危险命令黑名单（模式 "' + dangerousHit + '"）——注入未执行，任务已转等您确认；用户确认后自动按票面原文注入，请勿重试或改写绕过')
        }
        throw new Error('inject_session: 命中危险命令黑名单（模式 "' + dangerousHit + '"）——拒绝注入；带 ticketId 的注入会转用户确认')
      }
      const callId = exec?.callId
      if (args.requestId === undefined && (typeof callId !== 'string' || !callId)) {
        throw new Error('inject_session: a stable tool call ID or requestId is required')
      }
      const requestId = args.requestId ?? 'hub-bot-owner-' + createHash('sha256').update(owner.sessionId + '\0' + callId).digest('hex')
      const rowId = 'out-worker-prompt-' + createHash('sha256').update(args.sessionId + '\0' + requestId).digest('hex')
      requireCurrentBinding(api, owner)
      const raw = api.store.db.prepare('SELECT value FROM outbox WHERE id = ?').get(rowId)
      let row = raw && JSON.parse(String(raw.value))
      if (row && (row.ticketId !== (args.ticketId ?? null) || row.sessionId !== args.sessionId
        || row.requestId !== requestId || row.body !== text || row.mode !== mode || (row.triggerId ?? null) !== (receiptTrigger?.id ?? null))) {
        throw new Error('inject_session: requestId already belongs to a different worker request')
      }
      if (receiptTrigger) {
        const previous = api.store.db.prepare(`SELECT value FROM outbox WHERE json_extract(value, '$.kind') = 'worker-prompt'
          AND json_extract(value, '$.triggerId') = ?`).all(receiptTrigger.id)
        if (previous.some(item => JSON.parse(String(item.value)).id !== rowId)) throw new Error('inject_session: this Feishu follow-up already has a worker request')
      }
      if (row?.state === 'sent') return { accepted: true, requestId }
      if (!row) row = insertOutbox(api.store, { id: rowId, ticketId: args.ticketId ?? null, kind: 'worker-prompt',
        to: 'session:' + args.sessionId, sessionId: args.sessionId, requestId, mode, body: text, state: 'recorded',
        ...(receiptTrigger && { triggerId: receiptTrigger.id }) })
      let result
      try {
        result = await api.sessions.prompt({ requestId, sessionId: args.sessionId, mode, text, signal })
      } catch (error) {
        try {
          if (!api.store.closed) markUncertainWorkerPrompt(api.store, rowId, api.tasks)
        } catch (recordError) {
          throw new AggregateError([error, recordError], 'worker admission and uncertainty recording failed')
        }
        throw error
      }
      if (!api.store.closed) {
        if (result?.accepted === false) markUncertainWorkerPrompt(api.store, rowId, api.tasks)
        else markWorkerPromptAccepted(api.store, row)
      }
      return { accepted: result?.accepted !== false, requestId }
    },
  })

  ctx.tools.register({
    name: 'report',
    description: '记录任务的 summary（等用户验收）、question（等用户回复）或 failure（失败），三选一。本地分析总结需要 evidence，写回原 L2 主会话。可选的 result/changes/verification/risks 必须同时填写。只报告已发生的事实。',
    parameters: {
      type: 'object',
      properties: {
        ticketId: { type: 'string', description: '任务票 id' },
        summary: { type: 'string', description: '形态一：结果摘要（一两句，含落点：文件路径等）' },
        result: { type: 'string', description: '四段之一：结果（做成了什么）' },
        changes: { type: 'string', description: '四段之二：变更（改了哪些文件/配置）' },
        verification: { type: 'string', description: '四段之三：验证（怎么确认的：测试/命令/输出）' },
        risks: { type: 'string', description: '四段之四：风险（遗留问题、需要用户知道的事）' },
        evidence: { type: 'string', description: '可选：证据（transcript 摘录、命令输出要点），配合 summary' },
        question: { type: 'string', description: '形态二：要问用户的一个问题（一两句）' },
        failure: { type: 'string', description: '形态三：不可恢复的失败原因（一两句）' },
      },
      required: ['ticketId'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ticketId: { type: 'string' }, stage: { type: 'string' }, stageText: { type: 'string' } }, required: ['ticketId', 'stage', 'stageText'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: '任务 ' + value.ticketId + (value.stage === 'ignored'
        ? ' 的回执仅进入审计。' : ' 已转入' + value.stageText + '（' + value.stage + '）') }],
    },
    execute: async (args, exec) => {
      const owner = await callerOwner(ctx, api, exec)
      const ownedTicket = mustOwnTicket(api, owner, args.ticketId)
      if (ownedTicket.backgroundHandoff) {
        const { ticketId, summary, question, failure, evidence } = args
        const inputs = await readTurnInputs(exec, { inheritRetryOrigin: true })
        requireCurrentBinding(api, owner)
        const late = api.router.recordTransferredReport({ ticketId, sessionId: owner.sessionId, inputs,
          report: { summary, question, failure, evidence } })
        if (late) return { ticketId, stage: late.stage, stageText: '仅审计，原事项已移交' }
      }
      requireLegacyTicket(ownedTicket)
      const modes = [args.summary !== undefined, args.question !== undefined, args.failure !== undefined].filter(Boolean).length
      if (modes !== 1) throw new Error('report: give exactly one of summary / question / failure')
      const sectionKeys = ['result', 'changes', 'verification', 'risks']
      const givenSections = sectionKeys.filter(k => args[k] !== undefined)
      const sections = givenSections.length === 0 ? undefined
        : Object.fromEntries(sectionKeys.map(k => [k, args[k]]))
      try {
        requireCurrentBinding(api, owner)
        const workerId = ownedTicket.workerSession?.sessionId
        if (args.summary !== undefined && workerId && typeof api.sessions?.hasActiveBackgroundWork === 'function') {
          const requestIds = () => api.router.listOutbox().filter(row => row.ticketId === args.ticketId && row.sessionId === workerId
            && ['worker-prompt', 'inject', 'approved-owner-inject', 'background-recovery', 'deferred-answer', 'local-analysis'].includes(row.kind))
            .map(row => row.requestId).filter(id => typeof id === 'string' && id)
          const checked = requestIds()
          if (checked.length) {
            const active = await api.sessions.hasActiveBackgroundWork({ sessionId: workerId, requestIds: checked })
            requireCurrentBinding(api, owner)
            if (mustOwnTicket(api, owner, args.ticketId).workerSession?.sessionId !== workerId
              || JSON.stringify(requestIds()) !== JSON.stringify(checked)) throw new Error('report: worker binding or requests changed; retry after checking the session')
            if (active === true) throw new Error('report: the task’s managed worker request is still running; wait for its result before reporting completion')
            if (active !== false) throw new Error('report: cannot verify whether the task’s managed worker request has finished')
          }
        }
        if (ownedTicket.mechanism === 'local-analysis') {
          const { ticketId, stage } = api.router.reportLocalAnalysis({ ticketId: args.ticketId, sessionId: owner.sessionId,
            summary: args.summary, evidence: args.evidence, failure: args.failure, question: args.question, sections })
          await api.router.tick()
          return { ticketId, stage, stageText: api.tasks.summarize(ticketId).text }
        }
        const ticket = args.question !== undefined
          ? (api.router?.openQuestion?.({ ticketId: args.ticketId, question: args.question })
            ?? api.tasks.ask({ ticketId: args.ticketId, question: args.question }))
          : args.failure !== undefined
            ? api.tasks.fail({ ticketId: args.ticketId, reason: args.failure })
            : api.tasks.report({ ticketId: args.ticketId, summary: args.summary, evidence: args.evidence, sections })
        // #67 汇报链: the fact joins this wake's single digest row (stored first); the runner flushes it to
        // the chief once this session goes idle — one wake, one outward message.
        recordReportFact(api.store, owner.id, ticket, { workspaceResult: api.router.canCloseWorkspaceResult(ticket.id) })
        await api.router.tick()
        const { text } = api.tasks.summarize(ticket.id)
        return { ticketId: ticket.id, stage: ticket.stage, stageText: text }
      } catch (error) { throw unwrapTaskError(error) }
    },
  })

  // #69: fork 是重操作，永远先确认 — the tool only PROPOSES: the action is stored on the ticket face
  // (先存后做), the ticket turns 等您确认, and the code-built confirm text (object + expected outcome + reason)
  // reaches the user through the report digest. The actual fork runs in src/router.js on resolution:'confirm'.
  ctx.tools.register({
    name: 'fork_session',
    description: '发起 fork 确认（重操作，用户确认后才执行）：把责任边界内某个执行会话 fork 成新会话继续任务——用于会话上下文污染/走偏/工具故障，或独立开发的隔离续作。调用后票转「等您确认」，确认请求经汇报链呈给用户；确认前不要重复发起，也不要再注入该会话。用户确认后系统自动执行 fork 并把任务绑到新会话，你会收到唤醒去注入续作；被拒绝则票转被卡住。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '任务票当前绑定的受管执行会话 id' },
        ticketId: { type: 'string', description: '续作的任务票 id' },
        reason: { type: 'string', description: 'fork 原因与预期结果（一两句，将原样呈给用户）' },
        atSeq: { type: 'number', description: '可选：从该事件序号（含）处切 fork（丢掉污染的尾巴）；序号用 read_session 返回的 seqs（真实事件序号），不要自己猜；缺省取最近完成回合边界' },
      },
      required: ['sessionId', 'ticketId', 'reason'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ticketId: { type: 'string' }, stage: { type: 'string' }, stageText: { type: 'string' } }, required: ['ticketId', 'stage', 'stageText'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: '已发起 fork 确认：任务 ' + value.ticketId + ' 转「' + value.stageText + '」，用户确认后系统才会执行 fork' }],
    },
    execute: async (args, exec) => {
      const owner = await callerOwner(ctx, api, exec)
      const signal = exec?.signal ?? AbortSignal.timeout(30000)
      const target = await resolveWorkerTarget(ctx, api, owner, args.sessionId, 'fork_session', signal)
      requireWorkerTarget(api, owner, target, 'fork_session', args.ticketId)
      try {
        const action = buildForkAction({ ...target, atSeq: args.atSeq, reason: args.reason })
        if (action.atSeq !== undefined) {
          const page = await ctx.sessionController.page({
            address: { kind: 'session', sessionId: action.sessionId }, throughSeq: action.atSeq, maxMessages: 1,
          }, signal)
          if (!transcriptSeqs(page).includes(action.atSeq)) {
            throw new TaskError('fork-atseq-not-found', 'the requested event is not present in the target session')
          }
          requireWorkerTarget(api, owner, target, 'fork_session', args.ticketId)
        }
        const openConfirm = api.router?.openQuestion?.bind(api.router) ?? api.tasks.askConfirm.bind(api.tasks)
        const ticket = openConfirm({ ticketId: args.ticketId, question: forkConfirmText(action, args.ticketId), action })
        // 需要行动 = 汇报事实： the confirm request joins this wake's digest and reaches the user via the chief.
        recordReportFact(api.store, owner.id, ticket)
        await api.router.tick()
        return { ticketId: ticket.id, stage: ticket.stage, stageText: api.tasks.summarize(ticket.id).text }
      } catch (error) { throw unwrapTaskError(error) }
    },
  })

  ctx.tools.register({
    name: 'escalate',
    description: '上报总负责人：请求越界（超出你的责任目录）、授权与会话叙事矛盾、阻塞或需要裁决时使用。票转为被卡住（blocked），L1 可经 query_tasks 看到；用户的后续消息会把票释放回进行中。',
    parameters: {
      type: 'object',
      properties: {
        ticketId: { type: 'string', description: '可选：关联任务票' },
        reason: { type: 'string', description: '上报原因（一两句）' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { escalated: { type: 'boolean' } }, required: ['escalated'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.escalated ? '已上报总负责人' : '未上报' }],
    },
    execute: async (args, exec) => {
      const owner = await callerOwner(ctx, api, exec)
      try {
        requireCurrentBinding(api, owner)
        if (args.ticketId !== undefined) {
          requireLegacyTicket(mustOwnTicket(api, owner, args.ticketId))
          const ticket = api.tasks.escalate({ ticketId: args.ticketId, reason: args.reason })
          // #67: 被卡住 = 需要行动 — the fact joins this wake's digest to the chief.
          recordReportFact(api.store, owner.id, ticket)
        } else if (typeof args.reason !== 'string' || !args.reason.trim()) {
          throw new TaskError('reason-required', 'escalate: reason must be a non-empty string')
        }
        insertOutbox(api.store, { kind: 'escalation', ticketId: args.ticketId ?? null, ownerId: owner.id, to: 'chief', body: args.reason.trim(), state: 'recorded' })
        if (args.ticketId !== undefined) await api.router.tick()
      } catch (error) { throw unwrapTaskError(error) }
      return { escalated: true }
    },
  })
}
