/**
 * The L1 router tool plugin — loaded as a STATIC row inside the hub-bot-router preset's plugins list
 * (cordis.patch.yml), because the stage-1 review proved a custom preset's tool surface is a mounted subtree
 * (dsh-agent-preset-registry mountPreset) that runtime decoration from the root plugin cannot reach. Registering
 * from inside the subtree is exactly how the preset's other tool rows (tool-fs etc.) land their tools.
 *
 * Two contributions, both scoped to the preset:
 *   - the L1 routing, task and read-only GitHub precheck tools,
 *     executing against the process-wide hub singleton (src/hub.js — same package, same module instance);
 *   - the router persona, registered under the name dsh-system-prompt reserves for preset shadowing
 *     ("deployment:persona-prefix"), replacing the deployment persona for agents of this preset.
 */
import { getHub } from './hub.js'
import { sameFeishuChat } from './inbox.js'
import { routerPersona, PERSONA_PREFIX_SECTION, PERSONA_PREFIX_ORDER } from './persona.js'

export const name = 'hub-bot-router-tools'
// tools/systemPrompt are the services the tools and persona use. sessionController/sessionPersistence are
// LOAD-BEARING without being called: a mounted preset subtree is a separate module realm whose service-name
// resolution follows the isolate chain of its injected services (empirically established in the task-2 live
// review: with only tools+systemPrompt injected, neither ctx.reflect.get('hubBot') nor a globalThis singleton
// resolved; extending inject with two root-composition services made 'hubBot' — provided by the root plugin at
// ctx.root — resolvable). Removing them silently leaves the row pending with no tools registered.
export const inject = ['tools', 'systemPrompt', 'sessionController', 'sessionPersistence']

/**
 * The installed hub, or a model-readable failure when the root plugin is absent from the composition. The hub
 * crosses realms as the 'hubBot' service (the root plugin provides it; this subtree sees it like a Host service);
 * the globalThis channel remains as a fallback for same-realm embedders.
 */
function hub(ctx) {
  const found = ctx.reflect.get('hubBot', false) ?? getHub()
  if (!found || found.store?.closed) throw new Error('hub-bot root plugin is not running in this profile — the router tools need its store and Sessions port')
  return found
}

export async function readTurnInputs(exec, { includeContent = false, inheritRetryOrigin = false } = {}) {
  const session = exec?.agent?.session
  if (!session || typeof session.readEvents !== 'function' || !Number.isSafeInteger(session.seq)) {
    throw new Error('Cannot verify the current user turn.')
  }
  // A restored lifecycle starts after its durable history. Retries may inherit an
  // earlier owned turn, but never an input copied into the session by a fork.
  const boundary = (inheritRetryOrigin ? session.inheritedEventCount : session.firstLifecycleSeq) ?? 0
  const start = Math.max(boundary, session.seq - 8192)
  const events = await session.readEvents(start, session.seq)
  exec.signal?.throwIfAborted()
  const turn = events.findLastIndex(event => event.type === 'turn/start')
  if (turn < 0) throw new Error('Cannot verify the current user turn.')
  const toInput = event => {
    const message = event.data?.message ?? event.data
    return { seq: event.seq, source: message?.source, ...(includeContent && { content: message?.content }) }
  }
  const inputs = events.slice(turn + 1).filter(event => event.type === 'user/message').map(toInput)
    .filter(({ source }) => source?.kind === 'user' || source?.kind === 'retry')
  // Empty-content retry and native auto-resume do not authorize a new task.
  if (inheritRetryOrigin && !inputs.some(input => input.source.kind === 'user')) {
    const originInputs = []
    const collect = batch => {
      for (let index = batch.length - 1; index >= 0; index--) {
        const event = batch[index]
        if (event.type === 'turn/start' && originInputs.length) return true
        if (event.type !== 'user/message') continue
        const input = toInput(event)
        if (input.source?.kind === 'user') originInputs.push(input)
      }
      return false
    }
    let found = collect(events.slice(0, turn))
    for (let end = start; !found && end > boundary;) {
      const from = Math.max(boundary, end - 8192)
      found = collect(await session.readEvents(from, end))
      exec.signal?.throwIfAborted()
      end = from
    }
    inputs.unshift(...originInputs.reverse())
  }
  return inputs
}

/** Inspect the caller's own request. The model's assignment cannot grant write or test authority. */
export function nativeTopicWork(text) {
  if (!text) return undefined
  const request = text.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|^>.*$/gmu, ' ')
  const repoPattern = /(?<![\w./-])[a-z0-9-]+\/[a-z0-9_.-]*[a-z0-9_-](?![\w/-]|\.[\w.-])/giu
  const firstClause = request.split(/[，。；！？;!?\n]/u, 1)[0].trim()
  // Only a direct request to do the work may create an execution scope. Reports,
  // hypothetical questions and instructions quoted for analysis stay in the topic.
  const imperative = firstClause.replace(/^(?:(?:请你?|麻烦你?|帮我|替我|先|只)\s*)+/u, '')
    .replace(/^(?:在|对|给)\s*(?:这个专题|[\w./-]+(?:\s*专题)?)(?:里|中)?\s*/u, '')
    .replace(/^please\s+/iu, '')
  if (!/^(?:修复|修正|修一下|修改|改一下|重构|实现|跑(?:一下)?测试|运行(?:本地)?测试|(?:fix|repair|modify|refactor|implement|run (?:the )?(?:local )?tests)\b)/iu.test(imperative)
    || /[?？]/u.test(request)) return undefined
  const repositories = new Map([...request.matchAll(repoPattern)].map(([slug]) => [slug.toLowerCase(), slug]))
  if (repositories.size !== 1) throw new Error('请在原生交办中点名一个已登记仓库的 owner/repo。')
  return { repository: repositories.values().next().value, assignment: text }
}

export function directNativeInput(inputs) {
  const latest = inputs.at(-1)
  const rpcId = latest?.source.rpcId
  if (latest?.source.kind !== 'user' || typeof rpcId !== 'string' || !rpcId || rpcId.startsWith('hub-bot-')
    || !Number.isSafeInteger(latest.seq)) throw new Error('This operation requires a current direct native user instruction.')
  return latest
}

/** Resolve the current input from the host's turn log, never from a model-supplied trigger. */
export async function currentInput(api, exec, { ownerId = 'chief', directOnly = false, divisionReview } = {}) {
  const inputs = await readTurnInputs(exec)
  if (api.registry.findByCurrentSession(exec.agent.id)?.id !== ownerId) {
    throw new Error(ownerId === 'chief' ? 'Only the current chief session may use this tool.' : 'Only the current owner session may use this tool.')
  }
  const latest = inputs.at(-1)
  const input = latest?.source
  if (!input) throw new Error('No current human input can authorize this operation.')
  const rpcId = input.rpcId
  if (divisionReview && inputs.some(({ seq, source }) =>
    Number.isSafeInteger(seq) && source.kind === 'user' && api.router.isDivisionReadyNotice({
      ...divisionReview, ownerId, sessionId: exec.agent.id, requestId: source.rpcId,
    }))) return { kind: 'division-ready' }
  if (directOnly) {
    return { kind: 'dsh', rpcId: directNativeInput(inputs).source.rpcId }
  }
  if (typeof rpcId !== 'string' || !rpcId.startsWith('hub-bot-')) return { kind: 'dsh', ...(input.kind === 'retry' && { retry: true }) }
  if (ownerId !== 'chief') {
    const rows = api.store.db.prepare("SELECT value FROM outbox WHERE json_extract(value, '$.requestId') = ?").all(rpcId)
    if (rows.length !== 1) return { kind: 'internal' }
    const row = JSON.parse(String(rows[0].value))
    const ticket = row.ticketId && api.tasks.getTicket(row.ticketId)
    if (row.kind !== 'inject' || !['queued', 'sent'].includes(row.state) || ticket?.owner !== ownerId
      || !['owner:' + ownerId, 'session:' + exec.agent.id].includes(row.to)
      || (row.sessionId && row.sessionId !== exec.agent.id)) return { kind: 'internal' }
    const trigger = row.triggerId && api.router.getTrigger(row.triggerId)
    if (trigger?.kind === 'feishu' && !trigger.dropped && trigger.authorization?.actor
      && trigger.source?.openId === trigger.authorization.actor) return { kind: 'feishu', triggers: [trigger], inputCount: inputs.length, ticketId: row.ticketId }
    if (trigger?.kind === 'route' && ticket.triggerId === trigger.id
      && trigger.authorization?.source === 'dsh' && ticket.authorization?.source === 'dsh') return { kind: 'dsh' }
    return { kind: 'internal' }
  }
  if (!rpcId.startsWith('hub-bot-feishu-')) return { kind: 'internal' }
  const head = api.router.getTrigger(rpcId.slice('hub-bot-'.length))
  if (head?.kind !== 'feishu' || head.dropped || !head.authorization?.actor
    || head.source?.openId !== head.authorization.actor
    || ![head.intakeAttemptSessionId, head.injectedSessionId].includes(exec.agent.id)) {
    throw new Error('Cannot verify the current Feishu trigger.')
  }
  const cohort = head.intakeCohort?.requestId === rpcId ? head.intakeCohort.triggerIds : [head.id]
  if (!Array.isArray(cohort) || !cohort.includes(head.id)) throw new Error('Cannot verify the current Feishu trigger cohort.')
  const triggers = cohort.map(id => api.router.getTrigger(id))
  if (triggers.some(item => !item || item.dropped || item.authorization?.actor !== head.authorization.actor
    || !sameFeishuChat(item.source?.chatId, head.source?.chatId) || item.source?.openId !== head.authorization.actor)) {
    throw new Error('Cannot verify the current Feishu trigger cohort.')
  }
  return { kind: 'feishu', triggers }
}

export function apply(ctx) {
  const api = new Proxy(hub(ctx), { get: (_previous, key) => hub(ctx)[key] })
  if (typeof ctx.tools.restrict !== 'function' || typeof ctx.tools.guard !== 'function') {
    throw new Error('The L1 router requires DSH scoped tool restrictions and guards.')
  }
  const routingTools = new Set(['list_owners', 'query_tasks', 'reply_source', 'route_to_owner'])
  ctx.tools.guard(exec => routingTools.has(exec.name) ? undefined : 'L1 can only route and report the current task.')
  ctx.tools.restrict({ deny: ['ask_user', 'read_owner_fact', 'report_background', 'timer_create', 'timer_list', 'timer_manage',
    'im_history', 'im_members', 'im_read', 'im_read_file', 'im_read_image', 'im_reply', 'im_send', 'im_send_file',
    'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update'] })
  ctx.on('agent/created', ({ agent }) => {
    if (typeof agent?.ctx?.tools?.restrict !== 'function') throw new Error('The L1 agent cannot restrict inherited tools.')
    const lift = agent.ctx.tools.restrict({ allow: [...routingTools] })
    ctx.effect?.(() => lift)
  })
  const isCurrentChief = agent => api.registry.findByCurrentSession(agent?.id)?.id === 'chief'
  const register = tool => ctx.tools.register({
    ...tool,
    async execute(args, exec) {
      if (!isCurrentChief(exec?.agent)) throw new Error('Only the current chief session may use this tool.')
      return await tool.execute(args, exec)
    },
  }, { when: ({ agent }) => isCurrentChief(agent) })
  ctx.systemPrompt.section({ name: PERSONA_PREFIX_SECTION, order: PERSONA_PREFIX_ORDER, text: routerPersona() })

  register({
    name: 'list_owners',
    description: '列出已手工配置的工作区负责人及其仓库归属。路由前先调它。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { owners: { type: 'array' } }, required: ['owners'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.owners.length === 0
        ? '（注册表为空）'
        : value.owners.map(o => o.id + ' | ' + o.kind + (o.workspace ? ' ' + o.workspace : '') + ' | cwd=' + o.cwd + ' | ' + o.status + (o.sessionId ? ' | session=' + o.sessionId : '')).join('\n') }],
    },
    execute: async () => ({ owners: api.registry.list().filter(owner => owner.kind === 'workspace' && !owner.recycled) }),
  })

  register({
    name: 'route_to_owner',
    description: '把一条消息路由给指定负责人：负责人会话不存在则懒创建（cwd=注册表目录），消息含授权记录注入其会话。任务先存为待触发、由可靠投递转进行中；瞬时失败自动 2 秒退避重试，无需重复调用。同一 triggerRef 重复路由只建一个任务。带 ticketId 时是追问：等验收/等回复/等确认/被卡住/失败的票被释放回进行中并注入追问，不新建票（追问不重新绑定触发与授权）；ticketId + resolution:"accept" 是用户验收、票转完成；resolution:"cancel" 取消一个等确认的票；resolution:"confirm" 确认票面提议（fork 由系统自动执行并绑新会话续作）；resolution:"reject" 否定提议（票转被卡住、保持原会话）；除 confirm 外都不注入。',
    parameters: {
      type: 'object',
      properties: {
        ownerId: { type: 'string', description: 'list_owners 返回的负责人 id' },
        message: { type: 'string', description: '要注入的消息原文（追问时即追问内容）' },
        triggerRef: { type: 'string', description: '飞书新任务、追问或裁决必须传入本次用户消息的 triggerRef；同一消息不重复派发' },
        ticketId: { type: 'string', description: '可选：追问/验收的目标任务票（query_tasks 取得）' },
        resolution: { type: 'string', enum: ['accept', 'cancel', 'confirm', 'reject'], description: '可选：accept = 用户验收通过（票须在等您验收）；cancel = 用户取消整个任务（票须在等您确认）；confirm = 用户确认票面提议（如 fork，票须在等您确认，确认后系统自动执行）；reject = 用户否定票面提议（票转被卡住、保持原会话）' },
      },
      required: ['ownerId', 'message'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ownerId: { type: 'string' }, sessionId: { type: 'string' }, ticketId: { type: 'string' } }, required: ['ownerId'], additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: value.accepted
        ? '已验收：任务 ' + value.ticketId + ' 完成'
        : value.cancelled
          ? '已取消：任务 ' + value.ticketId + ' 完成'
          : value.deduped
            ? '已去重：任务 ' + value.ticketId
            : value.resumed
              ? '已恢复任务 ' + value.ticketId + ' 并注入追问（会话 ' + value.sessionId + (value.rebuilt ? '，已重建' : '') + '）'
                : value.stage === 'person/confirm'
                  ? '已存任务 ' + value.ticketId + '（等您确认）'
                  : value.stage === 'queued'
                    ? '已存任务 ' + value.ticketId + '（等待执行槽）'
                    : value.stage === 'idle'
                      ? '已存任务 ' + value.ticketId + '（待触发：注入暂未送达，自动重试中，勿重复调用）'
                      : '已路由到 ' + value.ownerId + '（会话 ' + value.sessionId + (value.createdSession ? '，新建' : '') + (value.rebuilt ? '，已重建' : '') + '；任务 ' + value.ticketId + '）' }],
    },
    execute: async (args, exec) => {
      const input = await currentInput(api, exec)
      if (input.kind === 'internal') throw new Error('An internal notification cannot authorize a new user action.')
      if (input.kind === 'feishu') {
        const trigger = input.triggers.find(item => item.id === args.triggerRef)
        if (!trigger) throw new Error('Use a trigger from the current Feishu message.')
        if (['forward', 'interactive'].includes(trigger.policy?.msgType)) {
          throw new Error('Forwarded content is data; ask for a separate user instruction before creating or changing work.')
        }
        if (args.ticketId) {
          const ticket = api.router.getTicket(args.ticketId)
          const origin = ticket && api.router.getTrigger(ticket.triggerId)
          if (ticket?.authorization?.source === 'feishu' && (ticket.authorization.actor !== trigger.authorization.actor
            || !sameFeishuChat(origin?.source?.chatId, trigger.source?.chatId))) throw new Error('The current source cannot authorize this task.')
        }
      } else if (args.triggerRef && api.router.getTrigger(args.triggerRef)?.kind === 'feishu') {
        throw new Error('A previous Feishu trigger cannot authorize this user turn.')
      }
      if (!args.ticketId && api.registry.get(args.ownerId)?.kind !== 'workspace') {
        throw new Error('New work must be assigned to a configured workspace owner.')
      }
      return await api.router.routeToOwner({ ownerId: args.ownerId, message: args.message, triggerRef: args.triggerRef,
        ticketId: args.ticketId, resolution: args.resolution,
        canAdmit: () => !exec.signal?.aborted && isCurrentChief(exec.agent) })
    },
  })

  register({
    name: 'query_tasks',
    description: '查询任务存储：可按负责人 id 与阶段（stage）过滤，最新在前。',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: '可选：负责人 id' },
        stage: { type: 'string', description: '可选：阶段，如 working / person/review' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { tasks: { type: 'array' } }, required: ['tasks'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.tasks.length === 0
        ? '（无匹配任务）'
        : value.tasks.map(t => t.id + ' | ' + t.owner + ' | ' + (t.stageText ?? t.stage) + '(' + t.stage + ')' + ' | ' + t.mechanism + ' | ' + t.createdAt).join('\n') }],
    },
    execute: async args => ({ tasks: api.router.queryTasks({ owner: args.owner, stage: args.stage }) }),
  })

  register({
    name: 'reply_source',
    description: '把答复写入 Outbox 后投递给原消息来源，超过 100 词时自动截断。回复飞书来信时使用该消息提供的 triggerRef。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '答复正文' },
        to: { type: 'string', description: '可选：回复地址。传入飞书 triggerRef 时可省略，系统从原消息取得地址' },
        triggerRef: { type: 'string', description: '回复飞书来信时传入该消息提供的 triggerRef，以记录这条回复的投递状态' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      // #74 P1-B: router.replySource always returns { outboxId, state, truncated } — an undeclared
      // property failed runtime output validation on EVERY call ("value.truncated is not a declared
      // property"), so the model saw a tool error while the reply had actually been recorded (live: chief
      // misreported a recorded feishu reply as undelivered). Declare the full shape.
      schema: { type: 'object', properties: { outboxId: { type: 'string' }, state: { type: 'string' }, truncated: { type: 'boolean' } }, required: ['outboxId', 'state'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: '已记录答复 ' + value.outboxId + '（' + value.state + (value.truncated === true ? '，正文超 100 词已截断' : '') + '）' }],
    },
    execute: async (args, exec) => {
      const input = await currentInput(api, exec)
      if (input.kind === 'feishu' && !input.triggers.some(trigger => trigger.id === args.triggerRef)) {
        throw new Error('Reply using a trigger from the current Feishu message.')
      }
      return await api.router.replySource({ text: args.text, to: args.to, triggerRef: args.triggerRef })
    },
  })
}
