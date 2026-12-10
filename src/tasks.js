/**
 * The ticket lifecycle: the full 等待状态 model (spec「状态模型」+ issue #66).
 *
 * Every task has exactly ONE stage at any moment, decided by "what is it waiting for" (spec: 状态驱动).
 * The waiting stages plus terminal done:
 *
 *   idle            待触发      ticket stored, first injection not yet delivered (先存后做)
 *   queued          排队中      no free execution slot (wired when execution slots land; matrix-ready)
 *   working         进行中      everything else — the task is being executed
 *   person/answer   等您回复    the owner asked the user a question
 *   person/confirm  等您确认    waiting on a route/fork confirmation
 *   person/review   等您验收    work reported, result awaits acceptance (the acceptance gate)
 *   external/ci     等待 CI     a topic yielded until the exact CI run finishes
 *   blocked         被卡住      the owner escalated — it cannot continue alone
 *   failed          失败        execution failed (non-transient)
 *   done            完成        terminal
 *
 * State summaries are READINGS of the stage (STAGE_TEXT) plus stored facts — never improvised prose
 * (spec: 状态摘要是状态的朗读). All transitions go through the TRANSITIONS guard with an audit trail;
 * a human message releases blocked/failed tasks back to working (spec: 人的消息直接释放）.
 *
 * Tickets are JSON documents (store schema v1); new fields live inside the document — no migration. Rows
 * written by the minimal loop carry stage 'review', normalized to 'person/review' on read.
 */

/** The stages of the full lifecycle (spec #66). */
// person/confirm 的生产者是确认流程（#69：fork_session 等重操作确认），queued 的生产者是执行槽
// 并发（#72：同 owner working 数达上限时新票排队，槽空出 FIFO 提升，人的跟进走专用槽立即提升）——两个
// 阶段均有真实代码路径驱动，转换规则在 TRANSITIONS 就位。
export const STAGES = ['idle', 'queued', 'working', 'person/answer', 'person/confirm', 'person/review', 'external/ci', 'blocked', 'failed', 'done']

/** The verbatim user-facing reading of each stage (spec: 状态摘要是对状态的朗读）. */
export const STAGE_TEXT = {
  'idle': '待触发',
  'queued': '排队中',
  'working': '进行中',
  'person/answer': '等您回复',
  'person/confirm': '等您确认',
  'person/review': '等您验收',
  'external/ci': '等待 CI',
  'blocked': '被卡住',
  'failed': '失败',
  'done': '完成',
}

/**
 * Legal transitions (spec #66「所有转换规则化」). person/review is the acceptance gate: done is reachable only
 * from person/review (user accepts) or person/confirm (user cancels a pending confirmation). A human message
 * releases person/*, blocked and failed tasks back to working.
 */
export const TRANSITIONS = {
  // idle/queued → person/confirm: 危险命令黑名单在注入前挂起 (spec「Policy」安全兜底) — 票未投递先转等确认。
  // → done：面板取消（round 43）——还没开始的任务允许直接关闭，不算验收通过（confirmOutcome 只在 person/confirm 取消时记录）。
  'idle': ['working', 'failed', 'person/confirm', 'done'],
  'queued': ['working', 'failed', 'person/confirm', 'done'],
  'working': ['person/review', 'person/answer', 'person/confirm', 'blocked', 'failed', 'queued'],
  'person/answer': ['working', 'blocked', 'failed'],
  'person/confirm': ['working', 'done', 'blocked', 'failed'],
  'person/review': ['working', 'done'],
  'external/ci': [],
  'blocked': ['working', 'failed'],
  'failed': ['working'],
  'done': [],
}

/** Stages a human message (follow-up) releases back to working. */
const RELEASABLE = ['person/answer', 'person/confirm', 'person/review', 'blocked', 'failed']

/** 确认超时（spec「错误场景」+ #69）: a person/confirm request left unanswered for 24h auto-cancels. */
export const CONFIRM_TIMEOUT_MS = 24 * 60 * 60 * 1000

/**
 * S11 延迟确认登记: the facts of a deferred request that must never change once stored （先存后做 + 票面权威）.
 * A re-attach carrying any different value is refused, so an accepted action can never be pointed at a new target.
 */
export const DEFERRED_IMMUTABLE_FIELDS = ['ticketId', 'requestId', 'type', 'action', 'source', 'requester', 'target', 'receiver', 'expiresAt', 'openedAt']

/** S11 延迟确认登记: a request in one of these statuses is closed — it never reactivates （重复/取消/过期不重新激活）. */
export const DEFERRED_TERMINAL_STATUSES = ['fulfilled', 'rejected', 'cancelled', 'expired']

/** S11: bounded history on the ticket face — a closed request is displaced, a refused decision is remembered. */
const DEFERRED_HISTORY_LIMIT = 10
const DEFERRED_REFUSAL_LIMIT = 20

/** The canonical JSON reading of one fact, so immutability checks compare values rather than object identity. */
function sameFact(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

/** A lifecycle failure with a machine-readable code for tool/API surfaces. */
export class TaskError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TaskError'
    this.code = code
  }
}

/**
 * THE one TaskError translation (双轴审查 P2: was three sites in two shapes). TaskErrors crossing a surface
 * keep their machine-readable code; `wrap` decides the surface's error shape (RouterError for the API,
 * a plain prefixed Error for tools). Non-TaskErrors pass through untouched.
 */
export function translateTaskError(error, wrap) {
  return error instanceof TaskError ? wrap(error.code, error.message) : error
}

/** True when a stage transition is legal in the lifecycle. */
const BACKGROUND_NO_RESULT = 'background-no-result'
const TOPIC_REOPEN = 'explicit-topic-follow-up'
const TOPIC_CONTINUATION = 'topic-continuation'
const TOPIC_CI_WAIT = 'topic-ci-wait'
const TOPIC_TAKEOVER = 'explicit-topic-takeover'

export function canTransition(from, to, { background, mechanism, reason } = {}) {
  const stage = normalizeStage(from)
  if (reason === BACKGROUND_NO_RESULT) return Boolean(background && stage === 'working' && to === 'done')
  if (reason === TOPIC_REOPEN) return mechanism === 'topic-analysis' && stage === 'done' && to === 'idle'
  if (reason === TOPIC_CONTINUATION) return mechanism === 'topic-analysis' && ['person/answer', 'external/ci'].includes(stage) && to === 'queued'
  if (reason === TOPIC_CI_WAIT) return mechanism === 'topic-analysis' && stage === 'working' && to === 'external/ci'
  if (reason === TOPIC_TAKEOVER) return mechanism === 'topic-analysis'
    && ['idle', 'queued', 'working', 'person/confirm', 'person/answer', 'external/ci', 'blocked'].includes(stage) && to === 'queued'
  return (TRANSITIONS[stage] ?? []).includes(to)
}

/** Direct native work has its own admission receipts and never occupies the automatic owner queue. */
export function isCrossRepoTask(ticket) {
  return ticket.mechanism === 'cross-repo' || ticket.mechanism === 'workspace-division'
}

export function crossRepoSummaryKey(parent) {
  return 'cross-repo-summary-' + parent.id + '-' + parent.resultVersion
}

export function divisionVerdictKey(id, round, decision) {
  return 'division-verdict-' + id + '-' + round + '-' + decision
}

/** A parent lists only its own current division facts. Directory and request keys stay in storage. */
export function readDivisions(store, parent) {
  const get = store.db.prepare('SELECT value FROM ticket WHERE id = ?')
  return parent.divisionIds.flatMap(id => {
    const raw = get.get(id)
    const ticket = raw && JSON.parse(String(raw.value))
    if (ticket?.parentTicketId !== parent.id || ticket.owner !== parent.owner) return []
    return [{
      id, repository: ticket.repository, assignment: ticket.assignment, deliverable: ticket.deliverable,
      acceptance: ticket.acceptance, round: ticket.round, stage: normalizeStage(ticket.stage),
      state: ticket.lastDelivery?.state ?? (ticket.stage === 'failed' ? 'failed' : 'queued'),
      ...(ticket.workerSession && { sessionId: ticket.workerSession.sessionId }),
      ...(ticket.failed && { reason: ticket.failed.reason }),
      ...(ticket.escalated && { reason: ticket.escalated.reason }),
      ...(ticket.report && { report: ticket.report }),
      ...(ticket.verdict && { verdict: ticket.verdict }),
      updatedAt: ticket.updatedAt,
    }]
  })
}

/** Legacy rows from the minimal loop (#65) read as their full-model stage. */
export function normalizeStage(stage) {
  return stage === 'review' ? 'person/review' : stage
}

export class TaskBoard {
  /**
   * @param {{ store: import('./store.js').Store, now?: () => string }} deps
   */
  constructor({ store, now }) {
    this.store = store
    this.now = now ?? (() => new Date().toISOString())
  }

  /** One Ticket row by id (stage normalized), or undefined. */
  getTicket(id) {
    const raw = this.store.db.prepare('SELECT value FROM ticket WHERE id = ?').get(id)
    if (raw === undefined) return undefined
    const ticket = JSON.parse(String(raw.value))
    return { ...ticket, stage: normalizeStage(ticket.stage) }
  }

  #updateTicket(row) {
    this.store.db.prepare('UPDATE ticket SET value = ? WHERE id = ?').run(JSON.stringify(row), row.id)
    return row
  }

  #mustGet(ticketId) {
    const ticket = this.getTicket(ticketId)
    if (!ticket) throw new TaskError('unknown-ticket', 'unknown ticket "' + ticketId + '"')
    return ticket
  }

  /** Applies one guarded transition, recording it on the ticket's audit trail. */
  #transition(ticketId, to, by, reason) {
    const ticket = this.#mustGet(ticketId)
    if (!canTransition(ticket.stage, to, { background: ticket.background, mechanism: ticket.mechanism, reason })) {
      throw new TaskError('illegal-transition', 'ticket ' + ticketId + ': cannot move ' + ticket.stage + ' → ' + to)
    }
    const at = this.now()
    const transitions = [...(ticket.transitions ?? []), { from: ticket.stage, to, by, at, ...(reason && { reason }) }]
    return this.#updateTicket({ ...ticket, stage: to, transitions, updatedAt: at })
  }

  /** The first stored injection for the ticket reached its owner Session (待触发 → 进行中）. Idempotent. */
  markDelivered(ticketId) {
    const ticket = this.#mustGet(ticketId)
    if (ticket.stage !== 'idle') return ticket
    return this.#transition(ticketId, 'working', 'system')
  }

  /**
   * 执行槽 (#72): a queued ticket wins an execution slot (queued → working 排队中 → 进行中）. The Router calls
   * this when a slot frees (FIFO by createdAt) or when a human follow-up admits the ticket through the
   * dedicated human slot (人的消息永不被新工作阻塞）.
   */
  promote(ticketId, { by } = {}) {
    return this.#transition(ticketId, 'working', by ?? 'system')
  }

  /**
   * 执行槽 (#72) + 重启恢复自动恢复： a working ticket yields its slot back to the queue (working → queued
   * 进行中 → 排队中）. The Router uses this when a post-restart auto-resume overflows the slot cap — the
   * ticket keeps its stored (held) recovery injection and re-enters when a slot frees (#promoteQueued).
   */
  demote(ticketId, { by } = {}) {
    return this.#transition(ticketId, 'queued', by ?? 'system')
  }

  /**
   * The owner reports the execution result onto the task (spec: report 是任务状态的唯一写入通道）.
   * working → person/review; the ticket then waits for user acceptance.
   */
  report({ ticketId, summary, evidence, sections, experience, by = 'owner' }) {
    if (typeof summary !== 'string' || !summary.trim()) throw new TaskError('summary-required', 'report: summary must be a non-empty string')
    // 结构化报告（#67）: 结果/变更/验证/风险四段要么全给要么不给 — half a structure is worse than none.
    if (sections !== undefined) {
      const ok = typeof sections === 'object' && sections !== null
        && ['result', 'changes', 'verification', 'risks'].every(k => typeof sections[k] === 'string' && sections[k].trim())
      if (!ok) throw new TaskError('sections-incomplete', 'report: sections must carry all four non-empty segments: result/changes/verification/risks')
    }
    const ticket = this.#transition(ticketId, 'person/review', by)
    const report = { summary: summary.trim(), evidence: evidence ?? null, at: this.now(),
      ...(experience && { experience }) }
    if (sections !== undefined) report.sections = { result: sections.result.trim(), changes: sections.changes.trim(), verification: sections.verification.trim(), risks: sections.risks.trim() }
    return this.#updateTicket({ ...ticket, report })
  }

  /** The owner cannot continue without an answer from the user (working → person/answer 等您回复）. */
  ask({ ticketId, question }) {
    if (typeof question !== 'string' || !question.trim()) throw new TaskError('question-required', 'ask: question must be a non-empty string')
    const ticket = this.#transition(ticketId, 'person/answer', 'owner')
    return this.#updateTicket({ ...ticket, question: { text: question.trim(), at: this.now() } })
  }

  /**
   * A route/fork decision awaits the user's confirmation (working → person/confirm 等您确认）.
   * #69: a heavy action (fork) rides along as a structured `action` payload — the stored intent the user's
   * confirm later executes （先存后做）; the action survives restarts on the ticket face.
   */
  askConfirm({ ticketId, question, action }) {
    if (typeof question !== 'string' || !question.trim()) throw new TaskError('question-required', 'askConfirm: question must be a non-empty string')
    if (action !== undefined && (typeof action !== 'object' || action === null || Array.isArray(action) || typeof action.type !== 'string' || !action.type.trim())) {
      throw new TaskError('action-invalid', 'askConfirm: action must be an object with a non-empty string type')
    }
    const ticket = this.#transition(ticketId, 'person/confirm', 'owner')
    const pendingConfirm = { text: question.trim(), at: this.now() }
    if (action !== undefined) pendingConfirm.action = action
    return this.#updateTicket({ ...ticket, pendingConfirm })
  }

  /**
   * person/confirm → working (#69): the user approved the pending confirmation. The outcome is recorded on
   * the face (confirmOutcome) and the pending request kept for audit; the caller executes the stored action
   * BEFORE this transition, so a failure leaves the ticket at person/confirm with the intent intact.
   */
  confirm({ ticketId, result, by } = {}) {
    const ticket = this.#mustGet(ticketId)
    if (ticket.stage !== 'person/confirm') throw new TaskError('illegal-transition', 'ticket ' + ticketId + ': confirm requires person/confirm, got ' + ticket.stage)
    if (!ticket.pendingConfirm) throw new TaskError('no-pending-confirm', 'ticket ' + ticketId + ' has no pending confirmation')
    const actor = by ?? 'user'
    const transitioned = this.#transition(ticketId, 'working', actor)
    return this.#updateTicket({ ...transitioned, confirmOutcome: { kind: 'confirmed', result: result ?? null, at: this.now(), by: actor } })
  }

  /**
   * person/confirm → blocked (#69): the user rejected the proposed action. The ticket keeps its original
   * session binding （保持原会话） and waits for the human's next message to release it back to working.
   */
  rejectConfirm({ ticketId, reason, by } = {}) {
    if (typeof reason !== 'string' || !reason.trim()) throw new TaskError('reason-required', 'rejectConfirm: reason must be a non-empty string')
    const ticket = this.#mustGet(ticketId)
    if (ticket.stage !== 'person/confirm') throw new TaskError('illegal-transition', 'ticket ' + ticketId + ': rejectConfirm requires person/confirm, got ' + ticket.stage)
    const actor = by ?? 'user'
    const transitioned = this.#transition(ticketId, 'blocked', actor)
    return this.#updateTicket({ ...transitioned, confirmOutcome: { kind: 'rejected', reason: reason.trim(), at: this.now(), by: actor } })
  }

  /** A follow-up (human message) resumes the task — releasing person/*, blocked and failed stages (spec #66). */
  resume(ticketId, { by } = {}) {
    const ticket = this.#mustGet(ticketId)
    if (!RELEASABLE.includes(ticket.stage)) {
      throw new TaskError('illegal-transition', 'ticket ' + ticketId + ': cannot resume from ' + ticket.stage)
    }
    return this.#transition(ticketId, 'working', by ?? 'route')
  }

  queueTopicContinuation(ticketId, { by }) {
    return this.#transition(ticketId, 'queued', by, TOPIC_CONTINUATION)
  }

  waitForTopicCi(ticketId) {
    return this.#transition(ticketId, 'external/ci', 'worker', TOPIC_CI_WAIT)
  }

  takeOverTopic(ticketId) {
    return this.#transition(ticketId, 'queued', 'user', TOPIC_TAKEOVER)
  }

  /** A background check without a new result has nothing for the user to accept. */
  finishBackgroundCheck(ticketId) {
    return this.#transition(ticketId, 'done', 'system', BACKGROUND_NO_RESULT)
  }

  /** Acceptance is attributed to the user by default. Cross-repository reviews are attributed to the L2. */
  accept(ticketId, { by = 'user' } = {}) {
    return this.#transition(ticketId, 'done', by)
  }

  /** Archive the accepted result before opening a new round on the same topic case. */
  reopenTopicAnalysis(ticketId, { requestId, assignment, originalAssignment, checkout }) {
    const ticket = this.#mustGet(ticketId)
    if (!ticket.report?.summary || !ticket.report.evidence) {
      throw new TaskError('topic-analysis-unresolved', 'Only a topic case closed with evidence can continue.')
    }
    const round = ticket.round ?? 1
    const closed = { round, assignment: ticket.assignment ?? originalAssignment, requestId: ticket.requestId,
      ...(ticket.resultVersion && { resultVersion: ticket.resultVersion }),
      ...(ticket.topicWait && { topicWait: ticket.topicWait }), ...(ticket.topicHandoff && { topicHandoff: ticket.topicHandoff }),
      ...(ticket.topicExecutionResult && { topicExecutionResult: ticket.topicExecutionResult }),
      report: ticket.report, closedAt: ticket.transitions?.findLast(transition => transition.to === 'done')?.at ?? ticket.updatedAt }
    const { resultVersion, topicCheckout, topicExecutionResult, ...reopened } = this.#transition(ticketId, 'idle', 'user', TOPIC_REOPEN)
    return this.#updateTicket({ ...reopened, round: round + 1, requestId, assignment,
      ...(checkout && { topicCheckout: checkout }),
      roundHistory: [...(ticket.roundHistory ?? []), closed], report: null, topicWait: null, topicHandoff: null,
      lastDelivery: { state: 'queued', at: reopened.updatedAt } })
  }

  /**
   * The user cancels a pending confirmation (person/confirm → done). #69: the 24h auto-cancel passes
   * { by: 'system', reason, kind: 'timeout' } so the face records WHY the confirmation ended.
   */
  cancel(ticketId, { by, reason, kind } = {}) {
    const ticket = this.#mustGet(ticketId)
    const actor = by ?? 'user'
    const wasConfirm = ticket.stage === 'person/confirm'
    const transitioned = this.#transition(ticketId, 'done', actor)
    if (!wasConfirm) return transitioned
    return this.#updateTicket({ ...transitioned, confirmOutcome: { kind: kind ?? 'cancelled', reason: reason ?? null, at: this.now(), by: actor } })
  }

  /**
   * The owner escalates instead of executing (越界/缺上下文/无法继续 → 被卡住）. Escalation IS the blocked
   * stage (#66): the ticket waits for a human; a follow-up message releases it back to working.
   */
  escalate({ ticketId, reason, by = 'owner' }) {
    if (typeof reason !== 'string' || !reason.trim()) throw new TaskError('reason-required', 'escalate: reason must be a non-empty string')
    const ticket = this.#transition(ticketId, 'blocked', by)
    return this.#updateTicket({ ...ticket, escalated: { reason: reason.trim(), at: this.now() } })
  }

  /** Execution failed non-transiently (working/idle/queued → failed 失败）. */
  fail({ ticketId, reason }) {
    if (typeof reason !== 'string' || !reason.trim()) throw new TaskError('reason-required', 'fail: reason must be a non-empty string')
    const ticket = this.#transition(ticketId, 'failed', 'system')
    return this.#updateTicket({ ...ticket, failed: { reason: reason.trim(), at: this.now() } })
  }

  /**
   * Binds the execution Session the owner created for this task; one task accrues many Assignments.
   * #69: a fork binding passes mechanism:'fork' so the face records HOW the task executes (spec 数据模型）.
   */
  bindWorkerSession(ticketId, { sessionId, cwd, mechanism }) {
    const ticket = this.#mustGet(ticketId)
    const assignment = { state: 'running', startedAt: this.now(), sessionId, cwd }
    const next = {
      ...ticket,
      workerSession: { sessionId, cwd, at: this.now() },
      assignments: [...(ticket.assignments ?? []), assignment],
      updatedAt: this.now(),
    }
    if (mechanism !== undefined) next.mechanism = mechanism
    return this.#updateTicket(next)
  }

  /**
   * S11 延迟确认登记: the deferred request currently on the ticket face, or undefined.
   * The facts live under `ticket.deferred` — never inside pendingConfirm.action/text — so the legacy
   * fork / dangerous-inject payloads keep their exact shape.
   */
  getDeferred(ticketId) {
    return this.#mustGet(ticketId).deferred
  }

  /**
   * S11 先存后做: attaches a deferred request's immutable facts to the ticket face.
   *  - first attach wins;
   *  - re-attaching the SAME facts is an idempotent no-op (重复登记不产生第二份请求）;
   *  - a re-attach that changes any immutable fact is refused (the stored action target is never rewritten);
   *  - a request that already reached a terminal status is displaced into deferredHistory, never reactivated.
   */
  attachDeferred(ticketId, request) {
    if (typeof request !== 'object' || request === null || Array.isArray(request)) {
      throw new TaskError('deferred-invalid', 'deferred: request must be an object')
    }
    const ticket = this.#mustGet(ticketId)
    const facts = {}
    for (const field of DEFERRED_IMMUTABLE_FIELDS) {
      facts[field] = field === 'ticketId' ? ticketId : (request[field] ?? null)
    }
    const existing = ticket.deferred
    const history = ticket.deferredHistory ?? []
    const recorded = existing?.requestId === facts.requestId ? existing : history.find(row => row.requestId === facts.requestId)
    const active = existing && !DEFERRED_TERMINAL_STATUSES.includes(existing.status)
    if (recorded || active) {
      const previous = recorded ?? existing
      if (recorded) facts.openedAt ??= recorded.openedAt
      const drift = DEFERRED_IMMUTABLE_FIELDS.filter(field => !sameFact(previous[field], facts[field]))
      if (drift.length > 0) {
        if (previous === existing && active) {
          const refusals = [...(existing.refusals ?? []), { kind: 'immutable-drift', fields: drift, at: this.now() }].slice(-DEFERRED_REFUSAL_LIMIT)
          this.#updateTicket({ ...ticket, deferred: { ...existing, refusals }, updatedAt: this.now() })
        }
        throw new TaskError('deferred-immutable', 'ticket ' + ticketId + ': deferred request facts are immutable — refused to change ' + drift.join(', '))
      }
      return previous
    }
    const deferred = { ...facts, status: 'pending', openedAt: facts.openedAt ?? this.now(), refusals: [] }
    const deferredHistory = existing ? [...history, existing].slice(-DEFERRED_HISTORY_LIMIT) : history
    this.#updateTicket({ ...ticket, deferred, deferredHistory, updatedAt: this.now() })
    return deferred
  }

  /**
   * S11: records mutable progress on the pending deferred request (decision facts, refusals, fulfillment).
   * Immutable facts can never be patched, and a terminal request is closed for good （关闭后不再改写）.
   */
  noteDeferred(ticketId, patch = {}) {
    const ticket = this.#mustGet(ticketId)
    const deferred = ticket.deferred
    if (!deferred) throw new TaskError('no-deferred', 'ticket ' + ticketId + ' has no deferred request')
    if (DEFERRED_TERMINAL_STATUSES.includes(deferred.status)) {
      throw new TaskError('deferred-closed', 'ticket ' + ticketId + ': deferred request is already ' + deferred.status)
    }
    if ('status' in patch && patch.status !== deferred.status && !(deferred.status === 'pending' && patch.status === 'accepted')) {
      throw new TaskError('deferred-status-invalid', 'deferred: invalid status change from ' + deferred.status + ' to ' + patch.status)
    }
    if (deferred.status === 'accepted' && ['decidedAt', 'outcome', 'waitRevision'].some(key => key in patch && !sameFact(deferred[key], patch[key]))) {
      throw new TaskError('deferred-immutable', 'deferred: the accepted decision cannot change')
    }
    const drift = DEFERRED_IMMUTABLE_FIELDS.filter(field => field in patch && !sameFact(deferred[field], patch[field]))
    if (drift.length > 0) {
      throw new TaskError('deferred-immutable', 'ticket ' + ticketId + ': deferred request facts are immutable — refused to change ' + drift.join(', '))
    }
    const next = { ...deferred }
    for (const [key, value] of Object.entries(patch)) {
      if (!DEFERRED_IMMUTABLE_FIELDS.includes(key)) next[key] = value
    }
    this.#updateTicket({ ...ticket, deferred: next, updatedAt: this.now() })
    return next
  }

  /**
   * S11: closes the deferred request with one terminal status plus its durable outcome.
   * Idempotent — closing an already-closed request returns it untouched ({ duplicate: true }), so a
   * duplicate decision can never reopen or re-run an accepted action.
   */
  closeDeferred(ticketId, { status, outcome, decidedAt, executedAt } = {}) {
    if (!DEFERRED_TERMINAL_STATUSES.includes(status)) {
      throw new TaskError('deferred-status-invalid', 'deferred: status must be one of ' + DEFERRED_TERMINAL_STATUSES.join('/'))
    }
    const ticket = this.#mustGet(ticketId)
    const deferred = ticket.deferred
    if (!deferred) throw new TaskError('no-deferred', 'ticket ' + ticketId + ' has no deferred request')
    if (DEFERRED_TERMINAL_STATUSES.includes(deferred.status)) {
      return { deferred, duplicate: true }
    }
    if (deferred.status === 'accepted' && ['expired', 'rejected'].includes(status)) {
      throw new TaskError('deferred-status-invalid', 'deferred: an accepted decision cannot become ' + status)
    }
    const closed = { ...deferred, status, closedAt: this.now(), outcome: outcome ?? null }
    if (decidedAt !== undefined) closed.decidedAt = decidedAt
    if (executedAt !== undefined) closed.executedAt = executedAt
    this.#updateTicket({ ...ticket, deferred: closed, updatedAt: this.now() })
    return { deferred: closed, duplicate: false }
  }

  /** Mirrors a delivery receipt on the closed answer still shown on the ticket. */
  recordDeferredAnswerDelivery(ticketId, { requestId, delivery }) {
    const ticket = this.getTicket(ticketId)
    const deferred = ticket?.deferred
    if (!deferred || deferred.requestId !== requestId) return
    if (deferred.status !== 'fulfilled' || deferred.outcome?.decision !== 'answer') {
      throw new TaskError('deferred-status-invalid', 'deferred: delivery receipt requires a fulfilled answer')
    }
    const previous = deferred.outcome.delivery
    if (previous && previous.state !== 'queued') {
      if (sameFact(previous, delivery)) return
      throw new TaskError('deferred-status-invalid', 'deferred: answer delivery is already ' + previous.state)
    }
    const transitions = ticket.transitions ?? []
    const resumed = transitions.at(-1)
    const originalRun = deferred.waitRevision === undefined
      ? resumed?.at === deferred.decidedAt && !transitions.slice(0, -1).some(event =>
        event.from === 'person/answer' && Date.parse(event.at) >= Date.parse(deferred.openedAt))
      : transitions.length === deferred.waitRevision + 1
    const block = delivery.state === 'failed' && ticket.stage === 'working' && originalRun
      && resumed?.from === 'person/answer' && resumed.to === 'working' && resumed.by === 'route'
    const nextTicket = block ? this.escalate({ ticketId, reason: delivery.reason, by: 'system' }) : ticket
    const next = { ...deferred, outcome: { ...deferred.outcome, delivery } }
    this.#updateTicket({ ...nextTicket, deferred: next, updatedAt: this.now() })
  }

  /** Adds execution evidence to a completed approval on the current face or in its history. */
  recordDeferredExecution(ticketId, { requestId, executedAt, result }) {
    const ticket = this.getTicket(ticketId)
    if (!ticket) return
    const history = ticket.deferredHistory ?? []
    const current = ticket.deferred?.requestId === requestId
    const previous = current ? ticket.deferred : history.find(row => row.requestId === requestId)
    if (!previous) return
    if (previous.status !== 'fulfilled' || previous.outcome?.decision !== 'approve') {
      throw new TaskError('deferred-status-invalid', 'deferred: execution evidence requires a fulfilled approval')
    }
    if (previous.outcome.executed) return
    const outcome = { ...previous.outcome, executed: true, execution: result ?? null }
    const next = { ...previous, executedAt, outcome }
    this.#updateTicket({
      ...ticket,
      deferred: current ? next : ticket.deferred,
      deferredHistory: current ? history : history.map(row => row.requestId === requestId ? next : row),
      updatedAt: this.now(),
    })
  }

  /**
   * Restart recovery (spec: 重启恢复）: tasks that were actively executing (working/idle/queued) have their
   * running assignments ended with "host restarted" and carry recoveryPending so the next injection repeats
   * the recovery note (先核对原动作回执，已受理或状态不明的动作不要重复执行). Waiting stages stay as they are.
   */
  markRestart() {
    const rows = this.store.db.prepare('SELECT value FROM ticket').all()
    for (const raw of rows) {
      const ticket = JSON.parse(String(raw.value))
      const stage = normalizeStage(ticket.stage)
      if (!['working', 'idle', 'queued'].includes(stage)) continue
      if (['local-analysis', 'topic-type', 'topic-analysis'].includes(ticket.mechanism) || isCrossRepoTask(ticket)) continue
      const assignments = (ticket.assignments ?? []).map(a =>
        a.state === 'running' ? { ...a, state: 'ended', endedAt: this.now(), endReason: 'host restarted' } : a)
      this.#updateTicket({ ...ticket, stage, assignments, recoveryPending: true, updatedAt: this.now() })
    }
  }

  /** Clears recoveryPending once the recovery note has been carried into an injection (exactly once). */
  noteRecoveryCarried(ticketId) {
    const ticket = this.#mustGet(ticketId)
    if (!ticket.recoveryPending) return ticket
    const { recoveryPending, ...rest } = ticket
    return this.#updateTicket({ ...rest, updatedAt: this.now() })
  }

  /**
   * The state summary (spec: 状态摘要 = 状态的朗读 + 必要的上下文）: the verbatim STAGE_TEXT plus facts stored
   * on the ticket (report summary, escalation reason, failure reason, pending question) — never free prose.
   */
  summarize(ticketId) {
    const ticket = this.#mustGet(ticketId)
    return { stage: ticket.stage, text: STAGE_TEXT[ticket.stage], detail: stageDetail(ticket) }
  }
}

/**
 * THE single stage→face-fact mapping (双轴审查 P1: summarize and reporting.factLine both read this —
 * two readers, one source, no drift). Facts come from the ticket face only, never from session narrative.
 */
export function stageDetail(ticket) {
  return ticket.stage === 'person/review' ? ticket.report?.summary
    : ticket.stage === 'blocked' ? ticket.escalated?.reason
    : ticket.stage === 'failed' ? ticket.failed?.reason
    : ticket.stage === 'person/answer' ? ticket.question?.text
    : ticket.stage === 'person/confirm' ? ticket.pendingConfirm?.text
    : ticket.stage === 'working' && ticket.topicWait?.kind === 'execution' ? '等待原生执行会话 ' + ticket.topicWait.sessionId
    : ticket.stage === 'external/ci' ? ticket.topicWait.repository + ' · CI ' + ticket.topicWait.runId
    : undefined
}
