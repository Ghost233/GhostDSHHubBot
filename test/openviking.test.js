import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../src/config.js'
import { OpenVikingMemory, projectTopicMemory } from '../src/openviking.js'
import { OutboxRunner } from '../src/outbox.js'
import { Store } from '../src/store.js'

const profile = { stateDir: '/tmp/hub-memory', homeRepo: '/tmp/hub-home' }
const config = { enabled: true, endpoint: 'http://127.0.0.1:1933', userId: 'isolated' }
const ticket = {
  id: 'tsk-memory', workspaceId: 'workspace-a', topicTypeKey: 'host-restart', topicSessionId: 'native-topic',
  round: 1, triggerId: 'native-intake', resultVersion: 'accepted-v1',
  report: { summary: 'private conclusion', evidence: 'private raw evidence',
    experience: { cause: 'known cause', method: 'verified method', conditions: 'when transport persisted its receipt' } },
}

test('OpenViking is off unless explicitly configured with a canonical principal and secure origin', () => {
  assert.equal(resolveConfig(profile).openViking, undefined)
  assert.equal(resolveConfig({ ...profile, openViking: {} }).openViking, undefined)
  assert.deepEqual(resolveConfig({ ...profile, openViking: config }).openViking, config)
  for (const override of [{ endpoint: 'http://memory.example.test' }, { endpoint: 'https://memory.example.test/x' },
    { endpoint: 'https://user:secret@memory.example.test' }, { userId: 'other/memory' },
    { apiKey: 'key' }, { enabled: 'true' }]) {
    assert.throws(() => resolveConfig({ ...profile, openViking: { ...config, ...override } }), /openViking/)
  }
})

function setup(t, respond, sourceRoot) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-openviking-'))
  let clock = Date.now()
  let store
  t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }) })
  const open = (memoryConfig = config) => {
    store?.close()
    store = new Store(dir)
    const memory = new OpenVikingMemory({ store, config: memoryConfig, now: () => new Date(clock).toISOString(), sourceRoot,
      apiKey: 'test-fixture', fetchImpl: async (url, options) => {
        assert.equal(url.origin, config.endpoint)
        assert.equal(options.headers['X-API-Key'], 'test-fixture')
        assert.equal(options.redirect, 'error')
        return respond(url, options.body === undefined ? null : JSON.parse(options.body))
      } })
    const runner = new OutboxRunner({ store, now: () => clock, deliver: row => memory.deliver(row) })
    const state = () => projectTopicMemory(ticket.id, ticket, id => {
      const found = store.db.prepare('SELECT value FROM outbox WHERE id = ?').get(id)
      return found && JSON.parse(found.value)
    })
    const tick = () => { clock += 1000; return runner.tick() }
    return { memory, state, tick, store }
  }
  return open
}

const ok = result => Response.json({ status: 'ok', result })
const missing = () => Response.json({ status: 'error', error: { code: 'NOT_FOUND' } }, { status: 404 })
const hit = uri => ({ uri, level: 2, context_type: 'memory' })

test('a verified experience carries a secret-free link to its original case and accepted round', t => {
  const open = setup(t, () => assert.fail('recording does not make external requests'), () => 'http://127.0.0.1:3199/')
  const candidate = open()
  const source = { ...ticket, owner: 'owner-a' }
  candidate.memory.record(source)
  const row = JSON.parse(candidate.store.db.prepare('SELECT value FROM outbox').get().value)
  const body = JSON.parse(row.body)
  const link = new URL(body.source.url)
  assert.equal(link.origin, 'http://127.0.0.1:3199')
  assert.equal(link.searchParams.get('hubBotWorkspace'), source.owner)
  assert.equal(link.searchParams.get('hubBotTicket'), source.id)
  assert.equal(link.searchParams.get('hubBotRound'), '1')
  assert.equal(link.searchParams.get('hubBotVersion'), source.resultVersion)
  assert.equal(link.searchParams.has('token'), false)
  assert.equal(body.source.sessionId, source.topicSessionId)
})

test('legacy experiences regain a link only when the original ticket and accepted round still match', async t => {
  let operation, sourceRoot
  const open = setup(t, (url, request) => {
    if (url.pathname.endsWith('/mkdir')) return ok({ uri: request.uri })
    if (url.pathname.endsWith('/batch-write')) { operation = request.operations[0]; return ok({ task_id: 'link-task' }) }
    if (url.pathname.endsWith('/link-task')) return ok({ task_id: 'link-task', task_type: 'content_batch_write', status: 'completed' })
    if (url.pathname.endsWith('/read')) return ok(operation.content)
    if (url.pathname.endsWith('/find')) return ok({ memories: [hit(operation.uri)] })
    assert.fail('unexpected request ' + url.pathname)
  }, () => sourceRoot)
  let candidate = open()
  const original = { ...ticket, owner: 'owner-a' }
  candidate.store.db.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)').run(original.id, JSON.stringify(original))
  candidate.memory.record(original)
  await candidate.tick()
  await candidate.tick()
  assert.equal(candidate.state().status, 'saved')
  assert.equal(JSON.parse(operation.content).source.url, undefined, 'the historical body must not be rewritten')
  const reopened = { ...original, round: 2, resultVersion: 'accepted-v2', roundHistory: [original] }
  candidate.store.db.prepare('UPDATE ticket SET value = ? WHERE id = ?').run(JSON.stringify(reopened), original.id)
  sourceRoot = 'http://127.0.0.1:3199/'
  candidate = open()
  let matches = await candidate.memory.search(original, 'known cause')
  const link = new URL(matches[0].source.url)
  assert.equal(link.searchParams.get('hubBotTicket'), original.id)
  assert.equal(link.searchParams.get('hubBotRound'), '1')
  assert.equal(link.searchParams.get('hubBotVersion'), original.resultVersion)
  assert.equal(JSON.parse(operation.content).source.url, undefined)
  candidate.store.db.prepare('UPDATE ticket SET value = ? WHERE id = ?').run(JSON.stringify({ ...reopened, workspaceId: 'other' }), original.id)
  matches = await candidate.memory.search(original, 'known cause')
  assert.equal(matches[0].source.url, undefined, 'a different workspace must not acquire the original link')
})

test('a lost conditional write is verified after restart, and search rejects unrecorded hits before reading them', async t => {
  let body, uri, scope
  let writes = 0, indexed = false
  const reads = []
  const open = setup(t, (url, request) => {
    if (url.pathname.endsWith('/mkdir')) return ok({ uri: request.uri })
    if (url.pathname.endsWith('/batch-write')) {
      assert.equal(++writes, 1)
      assert.equal(request.operations[0].if_absent, true)
      assert.equal(request.wait, false)
      scope = request.root_uri
      uri = request.operations[0].uri
      body = request.operations[0].content
      assert.ok(uri.startsWith(scope + '/'))
      assert.equal(JSON.parse(body).source.sessionId, ticket.topicSessionId)
      assert.ok(!body.includes(ticket.report.evidence) && !body.includes(ticket.report.summary))
      throw new Error('response lost after storage')
    }
    if (url.pathname.endsWith('/read')) {
      const target = url.searchParams.get('uri')
      reads.push(target)
      return target === uri ? ok(body) : missing()
    }
    if (url.pathname.endsWith('/find')) {
      if (request.target_uri === uri) return ok({ memories: indexed ? [hit(uri)] : [] })
      return ok({ memories: [hit(uri), hit(scope + '/case-' + '0'.repeat(64) + '.md'), hit(scope + '-other/case.md')] })
    }
    assert.fail('unexpected request ' + url.pathname)
  })
  let candidate = open()
  candidate.memory.record(ticket)
  await candidate.tick()
  assert.equal(candidate.state().status, 'unconfirmed')
  candidate = open()
  await candidate.tick()
  assert.equal(candidate.state().status, 'unconfirmed')
  indexed = true
  await candidate.tick()
  assert.deepEqual(candidate.state(), { status: 'saved', resultVersion: ticket.resultVersion, uri })
  assert.equal(writes, 1)
  reads.length = 0
  const matches = await candidate.memory.search(ticket, 'known cause')
  assert.deepEqual(matches.map(item => item.experience), [ticket.report.experience])
  assert.deepEqual(await candidate.memory.search({ ...ticket, workspaceId: 'workspace-b' }, 'known cause'), [])
  assert.deepEqual(await candidate.memory.search({ ...ticket, topicTypeKey: 'different' }, 'known cause'), [])
  assert.deepEqual(reads, [uri])
})

test('an accepted write with a lost reply stays unconfirmed across restarts while its file is still missing', async t => {
  let operation, writes = 0, absentReads = 0
  let fileReady = false, indexReady = false, canRead = true
  const open = setup(t, (url, request) => {
    if (url.pathname.endsWith('/mkdir')) return ok({ uri: request.uri })
    if (url.pathname.endsWith('/batch-write')) {
      writes++
      operation ??= request.operations[0]
      throw new Error('remote accepted the operation but lost its response before writing the file')
    }
    if (url.pathname.endsWith('/read') && url.searchParams.get('uri') === operation.uri) {
      if (!canRead) return Response.json({ status: 'error', error: { code: 'PERMISSION_DENIED' } }, { status: 403 })
      if (fileReady) return ok(operation.content)
      absentReads++
      return missing()
    }
    if (url.pathname.endsWith('/find') && request.target_uri === operation.uri) {
      return ok({ memories: indexReady ? [hit(operation.uri)] : [] })
    }
    assert.fail('unexpected request ' + url.pathname)
  })
  let candidate = open()
  candidate.memory.record(ticket)
  await candidate.tick()
  assert.equal(candidate.state().status, 'unconfirmed')
  for (let restart = 0; restart < 3; restart++) {
    candidate = open()
    await candidate.tick()
    assert.equal(candidate.state().status, 'unconfirmed')
  }
  assert.equal(absentReads, 3)
  assert.equal(writes, 1, 'a missing file does not prove the earlier write was never accepted')
  canRead = false
  await candidate.tick()
  assert.equal(candidate.state().status, 'unconfirmed', 'a recovery lookup denied by the server leaves acceptance unknown')
  canRead = true
  fileReady = true
  await candidate.tick()
  assert.equal(candidate.state().status, 'unconfirmed', 'a visible but unindexed file is not searchable')
  indexReady = true
  await candidate.tick()
  assert.deepEqual(candidate.state(), { status: 'saved', resultVersion: ticket.resultVersion, uri: operation.uri })
  assert.equal(writes, 1)
})

for (const format of ['JSON', 'empty']) {
  test(`an explicitly rate limited write retries the same conditional operation after restart (${format} response)`, async t => {
    const writes = []
    const options = { status: 429, headers: { 'Retry-After': '1' } }
    const open = setup(t, (url, request) => {
      if (url.pathname.endsWith('/mkdir')) return ok({ uri: request.uri })
      if (url.pathname.endsWith('/batch-write')) {
        writes.push(request)
        if (writes.length > 1) return ok({ task_id: 'retry-task' })
        if (format === 'empty') return new Response(null, options)
        return Response.json({ status: 'error', error: { code: 'RESOURCE_EXHAUSTED' } }, options)
      }
      if (url.pathname.endsWith('/read')) return missing()
      assert.fail('unexpected request ' + url.pathname)
    })
    let candidate = open()
    candidate.memory.record(ticket)
    await candidate.tick()
    assert.equal(candidate.state().status, 'queued')
    candidate = open()
    await candidate.tick()
    assert.equal(candidate.state().status, 'indexing')
    assert.deepEqual(writes, [writes[0], writes[0]])
  })
}

test('a failed background index stays failed, and a reconfigured destination cannot receive the old intent', async t => {
  let writes = 0
  const open = setup(t, (url, request) => {
    if (url.pathname.endsWith('/mkdir')) return ok({ uri: request.uri })
    if (url.pathname.endsWith('/batch-write')) {
      writes++
      return ok({ task_id: 'known-task', root_uri: request.root_uri })
    }
    if (url.pathname.endsWith('/known-task')) return ok({ task_id: 'known-task', task_type: 'content_batch_write', status: 'failed' })
    assert.fail('unexpected request ' + url.pathname)
  })
  let candidate = open()
  candidate.memory.record(ticket)
  candidate = open({ ...config, endpoint: 'http://127.0.0.1:2933' })
  await candidate.tick()
  assert.equal(candidate.state().status, 'queued')
  assert.equal(writes, 0)
  candidate = open()
  await candidate.tick()
  assert.equal(candidate.state().status, 'indexing')
  await candidate.tick()
  assert.equal(candidate.state().status, 'failed')
  candidate = open()
  await candidate.tick()
  assert.equal(candidate.state().status, 'failed')
  assert.equal(writes, 1)
})

test('a refused connection before the write restores the original conditional intent across restart', async t => {
  const attempts = []
  let operation, saved = false
  const open = setup(t, (url, request) => {
    if (url.pathname.endsWith('/mkdir')) return ok({ uri: request.uri })
    if (url.pathname.endsWith('/batch-write')) {
      attempts.push(request)
      if (attempts.length === 1) {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'),
          { code: 'ECONNREFUSED', syscall: 'connect' }) })
      }
      operation = request.operations[0]
      saved = true
      return ok({ task_id: 'restored-task', root_uri: request.root_uri })
    }
    if (url.pathname.endsWith('/restored-task')) {
      return ok({ task_id: 'restored-task', task_type: 'content_batch_write', status: 'completed' })
    }
    if (url.pathname.endsWith('/read')) return saved ? ok(operation.content) : missing()
    if (url.pathname.endsWith('/find')) return ok({ memories: saved ? [hit(operation.uri)] : [] })
    assert.fail('unexpected request ' + url.pathname)
  })
  let candidate = open()
  candidate.memory.record(ticket)
  await candidate.tick()
  assert.equal(candidate.state().status, 'queued')
  candidate = open()
  await candidate.tick()
  assert.equal(candidate.state().status, 'indexing')
  await candidate.tick()
  assert.equal(candidate.state().status, 'saved')
  assert.deepEqual(attempts, [attempts[0], attempts[0]])
})

test('a refused read or ambiguous connection error cannot prove the memory write was not accepted', async t => {
  for (const cause of [
    { code: 'ECONNREFUSED', syscall: 'read' },
    { code: 'ECONNRESET', syscall: 'connect' },
    { code: 'ECONNREFUSED' },
  ]) {
    let attempts = 0
    const open = setup(t, (url, request) => {
      if (url.pathname.endsWith('/mkdir')) return ok({ uri: request.uri })
      if (url.pathname.endsWith('/batch-write')) {
        attempts++
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('ambiguous connection'), cause) })
      }
      if (url.pathname.endsWith('/read')) return missing()
      assert.fail('unexpected request ' + url.pathname)
    })
    let candidate = open()
    candidate.memory.record(ticket)
    await candidate.tick()
    assert.equal(candidate.state().status, 'unconfirmed')
    candidate = open()
    await candidate.tick()
    assert.equal(candidate.state().status, 'unconfirmed')
    assert.equal(attempts, 1)
  }
})

test('a response-body error cannot turn an accepted write into a retry', async t => {
  let attempts = 0
  const open = setup(t, (url, request) => {
    if (url.pathname.endsWith('/mkdir')) return ok({ uri: request.uri })
    if (url.pathname.endsWith('/batch-write')) {
      attempts++
      return { ok: true, async json() {
        throw new TypeError('response interrupted', { cause: Object.assign(new Error('connect ECONNREFUSED'),
          { code: 'ECONNREFUSED', syscall: 'connect' }) })
      } }
    }
    if (url.pathname.endsWith('/read')) return missing()
    assert.fail('unexpected request ' + url.pathname)
  })
  let candidate = open()
  candidate.memory.record(ticket)
  await candidate.tick()
  assert.equal(candidate.state().status, 'unconfirmed')
  candidate = open()
  await candidate.tick()
  assert.equal(candidate.state().status, 'unconfirmed')
  assert.equal(attempts, 1)
})

test('refused attempts to every connection address can retry the fixed memory operation', async t => {
  let attempts = 0
  const open = setup(t, (url, request) => {
    if (url.pathname.endsWith('/mkdir')) return ok({ uri: request.uri })
    if (url.pathname.endsWith('/batch-write')) {
      attempts++
      if (attempts > 1) return ok({ task_id: 'aggregate-retry' })
      const failure = () => Object.assign(new Error('connect ECONNREFUSED'),
        { code: 'ECONNREFUSED', syscall: 'connect' })
      throw new TypeError('fetch failed', { cause: new AggregateError([failure(), failure()]) })
    }
    assert.fail('unexpected request ' + url.pathname)
  })
  let candidate = open()
  candidate.memory.record(ticket)
  await candidate.tick()
  assert.equal(candidate.state().status, 'queued')
  candidate = open()
  await candidate.tick()
  assert.equal(candidate.state().status, 'indexing')
  assert.equal(attempts, 2)
})
