import { createHash } from 'node:crypto'
import { insertOutbox, updateOutboxRow } from './outbox.js'

export const TOPIC_MEMORY = 'topic-memory'
const API_KEY_ENV = 'HUB_BOT_OPENVIKING_API_KEY'
const PENDING = { postponeMs: 1000 }

function stableKey(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function memoryId(ticketId, resultVersion) {
  return 'out-topic-memory-' + stableKey([ticketId, resultVersion])
}

export function projectTopicMemory(ticketId, result, findOutbox) {
  const { resultVersion, report } = result
  if (!resultVersion) return undefined
  const row = findOutbox(memoryId(ticketId, resultVersion))
  const status = row?.memoryStatus ?? (row ? row.state : report?.experience ? 'disabled' : 'no-experience')
  return { status, resultVersion, ...(row && { uri: row.uri }) }
}

class OpenVikingError extends Error {
  constructor(status, code) {
    super('OpenViking 请求失败（HTTP ' + status + '）。')
    this.status = status
    this.code = code
  }
}

export class OpenVikingMemory {
  constructor({ store, config, now, apiKey = process.env[API_KEY_ENV], fetchImpl = globalThis.fetch }) {
    this.store = store
    this.config = config
    this.now = now
    this.apiKey = apiKey
    this.fetch = fetchImpl
  }

  get enabled() {
    return this.config?.enabled === true && Boolean(this.apiKey?.trim())
  }

  #scope({ workspaceId, topicTypeKey }) {
    return 'viking://user/' + this.config.userId + '/memories/hub-bot-' + stableKey([workspaceId, topicTypeKey])
  }

  record(ticket) {
    const { id, resultVersion, report, topicSessionId, triggerId } = ticket
    if (!this.enabled || !report?.experience) return
    const scope = this.#scope(ticket)
    const uri = scope + '/case-' + stableKey([id, resultVersion]) + '.md'
    const body = JSON.stringify({
      ticketId: id, round: ticket.round ?? 1, resultVersion,
      source: { sessionId: topicSessionId, triggerId },
      experience: report.experience,
    }, null, 2)
    // Store the fixed destination and data with the acceptance. A config change cannot retarget it.
    insertOutbox(this.store, { id: memoryId(id, resultVersion), kind: TOPIC_MEMORY, state: 'queued',
      ticketId: id, round: ticket.round ?? 1, resultVersion, endpoint: this.config.endpoint,
      to: uri, scope, uri, body, memoryStatus: 'queued' }, () => Date.parse(this.now()))
  }

  async #request(path, body, signal) {
    const headers = { 'X-API-Key': this.apiKey, Accept: 'application/json' }
    const timeout = AbortSignal.timeout(5000)
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    let response, envelope
    try {
      response = await this.fetch(new URL(path, this.config.endpoint), {
        headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        ...(body === undefined ? { method: 'GET' } : { method: 'POST', body: JSON.stringify(body) }),
      })
      envelope = await response.json()
    } catch {
      signal?.throwIfAborted()
      throw new Error('OpenViking 应答待核实。')
    }
    if (!response.ok || envelope?.status !== 'ok' || !Object.hasOwn(envelope, 'result')) {
      throw new OpenVikingError(response.status, envelope?.error?.code)
    }
    return envelope.result
  }

  async #read(uri, signal) {
    try {
      return await this.#request('/api/v1/content/read?' + new URLSearchParams({ uri }), undefined, signal)
    } catch (error) {
      if (error.status === 404 && error.code === 'NOT_FOUND') return null
      throw error
    }
  }

  async #find(uri, query, signal) {
    const result = await this.#request('/api/v1/search/find', {
      target_uri: uri, context_type: ['memory'], level: [2], limit: 5, ...(query && { query }),
    }, signal)
    if (!Array.isArray(result?.memories)) throw new Error('OpenViking 检索结果无法核实。')
    return result.memories.filter(item => item?.context_type === 'memory' && item.level === 2 && typeof item.uri === 'string')
  }

  async #ensureDirectory(scope) {
    try {
      await this.#request('/api/v1/fs/mkdir', { uri: scope })
    } catch (error) {
      if (error.status !== 409) throw error
      const existing = await this.#request('/api/v1/fs/stat?' + new URLSearchParams({ uri: scope }))
      if (existing?.uri !== scope || existing.isDir !== true) throw error
    }
  }

  async deliver(initial) {
    let row = initial
    const save = patch => {
      row = { ...row, ...patch }
      if (!this.store.closed) updateOutboxRow(this.store, row)
    }
    const fail = () => {
      save({ memoryStatus: 'failed' })
      return { recorded: true }
    }
    if (!this.enabled || row.endpoint !== this.config.endpoint
      || !row.scope.startsWith('viking://user/' + this.config.userId + '/memories/')) {
      if (row.memoryStatus === 'failed') return { recorded: true }
      return PENDING
    }
    if (row.memoryStatus === 'failed') return { recorded: true }
    if (row.memoryStatus === 'saved') return
    try {
      if (row.taskId) {
        let task
        try {
          task = await this.#request('/api/v1/tasks/' + encodeURIComponent(row.taskId))
        } catch (error) {
          if (error.status !== 404 || error.code !== 'NOT_FOUND') throw error
        }
        if (task) {
          if (task.task_id !== row.taskId || task.task_type !== 'content_batch_write') return PENDING
          if (task.status === 'failed' || task.status === 'cancelled') return fail()
          if (task.status !== 'completed') return PENDING
          if (task.result?.semantic_status === 'failed' || task.result?.vector_status === 'failed') return fail()
        }
      }

      if (row.memoryStatus !== 'queued') {
        // The server may have accepted the write before the file becomes readable.
        // Recover by reading the fixed object and its index, even when no task ID survived.
        const saved = await this.#read(row.uri)
        if (saved === null) return PENDING
        if (typeof saved !== 'string' || saved.trim() !== row.body) return fail()
        if (!(await this.#find(row.uri)).some(hit => hit.uri === row.uri)) return PENDING
        save({ memoryStatus: 'saved' })
        return
      }

      await this.#ensureDirectory(row.scope)
      if (this.store.closed) return PENDING
      save({ memoryStatus: 'unconfirmed' })
      const accepted = await this.#request('/api/v1/content/batch-write', {
        root_uri: row.scope, operations: [{ uri: row.uri, content: row.body, if_absent: true }], wait: false,
      })
      if (typeof accepted?.task_id === 'string' && accepted.task_id
        && (accepted.root_uri === undefined || accepted.root_uri === row.scope)) {
        save({ memoryStatus: 'indexing', taskId: accepted.task_id })
      }
      return PENDING
    } catch (error) {
      if (initial.memoryStatus === 'queued' && [400, 401, 403, 405, 422].includes(error.status)) return fail()
      return PENDING
    }
  }

  async search(ticket, query, signal) {
    const scope = this.#scope(ticket)
    const hits = await this.#find(scope, query, signal)
    const read = this.store.db.prepare(`SELECT value FROM outbox WHERE json_extract(value, '$.kind') = ?
      AND json_extract(value, '$.scope') = ? AND json_extract(value, '$.uri') = ?
      AND json_extract(value, '$.endpoint') = ? AND json_extract(value, '$.memoryStatus') = 'saved'`)
    const matches = []
    for (const uri of new Set(hits.map(hit => hit.uri))) {
      if (!uri.startsWith(scope + '/') || !/^case-[0-9a-f]{64}\.md$/.test(uri.slice(scope.length + 1))) continue
      const stored = read.get(TOPIC_MEMORY, scope, uri, this.config.endpoint)
      if (!stored) continue
      const row = JSON.parse(String(stored.value))
      const saved = await this.#read(uri, signal)
      if (typeof saved === 'string' && saved.trim() === row.body) matches.push({ ...JSON.parse(row.body), uri })
    }
    return matches
  }
}
