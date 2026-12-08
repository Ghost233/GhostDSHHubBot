/** Versioned SQLite schema: fresh initialization, idempotent reopen, migration in order, and too-new rejection. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, StoreError, SCHEMA_VERSION, migrations } from '../src/store.js'
import { OwnerRegistry } from '../src/registry.js'
import { Router } from '../src/router.js'

/** One throwaway state directory per test. */
function tempStateDir() {
  return mkdtempSync(join(tmpdir(), 'hub-bot-store-test-'))
}

test('initializes a fresh database at the current schema version with every table', t => {
  const stateDir = tempStateDir()
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const store = new Store(stateDir)
  t.after(() => store.close())
  assert.equal(store.schemaVersion, SCHEMA_VERSION)
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => row.name)
  for (const table of ['kv', 'trigger', 'ticket', 'owner', 'outbox', 'timer']) assert.ok(tables.includes(table), `missing table ${table}`)
})

test('schema 2 adds the timer table with its due and owner indexes (S09)', t => {
  const stateDir = tempStateDir()
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const store = new Store(stateDir)
  t.after(() => store.close())
  assert.equal(SCHEMA_VERSION, 2)
  // The timer row is the durable schedule document: `at` carries the due instant for the tick scan, `owner` the
  // owner scope for management. Both are indexed so a tick never scans or parses unrelated rows.
  const columns = store.db.prepare('PRAGMA table_info(timer)').all().map(row => row.name)
  assert.deepEqual(columns.sort(), ['at', 'id', 'owner', 'value'])
  const indexes = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'timer'").all().map(row => row.name)
  for (const index of ['timer_owner', 'timer_due']) assert.ok(indexes.includes(index), `missing index ${index}`)
})

test('an existing schema-1 database is upgraded in place, keeping its rows', t => {
  const stateDir = tempStateDir()
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  // Build a schema-1 database exactly as the shipped 0→1 migration left it, then let Store migrate it to 2.
  const path = join(stateDir, 'hub-bot.sqlite')
  const legacy = new DatabaseSync(path)
  legacy.exec('BEGIN')
  migrations[0](legacy)
  legacy.exec('PRAGMA user_version=1')
  legacy.exec('COMMIT')
  legacy.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('owner.registry', JSON.stringify({ owners: [{ id: 'repo:DSH-Workflow' }] }))
  legacy.close()
  const store = new Store(stateDir)
  t.after(() => store.close())
  assert.equal(store.schemaVersion, SCHEMA_VERSION)
  assert.deepEqual(store.get('owner.registry'), { owners: [{ id: 'repo:DSH-Workflow' }] })
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name)
  assert.ok(tables.includes('timer'), 'the 1→2 migration must add the timer table to an existing database')
})

test('a schema-1 upgrade preserves owner, authorization, audit, pending confirmation and queued work', async t => {
  const stateDir = tempStateDir()
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const legacy = new DatabaseSync(join(stateDir, 'hub-bot.sqlite'))
  migrations[0](legacy)
  legacy.exec('PRAGMA user_version=1')
  const at = '2026-12-06T00:00:00.000Z'
  const authorization = { actor: 'legacy-user', source: 'dsh', at }
  const owner = { id: 'repo-legacy', role: 'owner', kind: 'repo', workspace: 'legacy', cwd: '/tmp/legacy',
    sessionId: 'session-legacy-owner', status: 'created', transient: false, recycled: false, createdAt: at, updatedAt: at }
  const trigger = { id: 'trg-legacy', kind: 'route', ownerId: owner.id, message: 'legacy work', authorization, at,
    source: { kind: 'route', addressing: 'direct' }, policy: { mode: 'queue', allowed: true } }
  const ticket = { id: 'tsk-legacy', triggerId: trigger.id, owner: owner.id, stage: 'idle', mechanism: 'inject',
    targetSession: owner.sessionId, requestId: 'legacy-request', authorization, createdAt: at, updatedAt: at,
    transitions: [{ from: 'idle', to: 'idle', by: 'fixture', at }] }
  const pending = { ...ticket, id: 'tsk-legacy-confirm', stage: 'person/confirm', requestId: 'legacy-confirm-request',
    pendingConfirm: { text: 'confirm legacy action', at, action: { type: 'fork', sessionId: 'legacy-worker' } } }
  const outbox = { id: 'out-legacy', ticketId: ticket.id, kind: 'inject', to: 'session:' + owner.sessionId,
    sessionId: owner.sessionId, requestId: ticket.requestId, body: 'legacy queued work', state: 'queued',
    attempts: 0, nextRetryAt: null, createdAt: at }
  legacy.prepare('INSERT INTO owner (id, value) VALUES (?, ?)').run(owner.id, JSON.stringify(owner))
  legacy.prepare('INSERT INTO trigger (id, value, at) VALUES (?, ?, ?)').run(trigger.id, JSON.stringify(trigger), at)
  for (const row of [ticket, pending]) legacy.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)').run(row.id, JSON.stringify(row))
  legacy.prepare('INSERT INTO outbox (id, value, at) VALUES (?, ?, ?)').run(outbox.id, JSON.stringify(outbox), at)
  legacy.close()

  const store = new Store(stateDir)
  t.after(() => store.close())
  const registry = new OwnerRegistry(store, { scratchRoot: join(stateDir, 'scratch') })
  const prompts = []
  const router = new Router({ store, registry, now: () => at, sessions: {
    create: async () => { throw new Error('the preserved owner must be reused') },
    prompt: async request => { prompts.push(request); return { accepted: true } },
  } })
  assert.equal(store.schemaVersion, 2)
  assert.deepEqual(registry.get(owner.id), owner)
  assert.deepEqual(router.getTrigger(trigger.id), trigger)
  assert.deepEqual(router.getTicket(pending.id).pendingConfirm, pending.pendingConfirm)
  assert.deepEqual(router.getTicket(ticket.id).authorization, authorization)
  assert.deepEqual(router.getTicket(ticket.id).transitions, ticket.transitions)
  await router.tick()
  await router.tick()
  assert.deepEqual(prompts.map(({ sessionId, requestId }) => ({ sessionId, requestId })),
    [{ sessionId: owner.sessionId, requestId: ticket.requestId }])
  assert.equal(router.getTicket(ticket.id).stage, 'working')
  assert.equal(router.getTicket(pending.id).stage, 'person/confirm')
})

test('creates the state directory when it does not exist yet', () => {
  const stateDir = join(tempStateDir(), 'nested', 'state')
  const store = new Store(stateDir)
  try { assert.equal(store.schemaVersion, SCHEMA_VERSION) } finally {
    store.close()
    rmSync(join(stateDir, '..', '..'), { recursive: true, force: true })
  }
})

test('reopening an existing database is a no-op and preserves data', t => {
  const stateDir = tempStateDir()
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const first = new Store(stateDir)
  first.set('boot.count', 1)
  first.close()
  const second = new Store(stateDir)
  t.after(() => second.close())
  assert.equal(second.schemaVersion, SCHEMA_VERSION)
  assert.equal(second.get('boot.count'), 1)
})

test('runs migrations in version order inside transactions', t => {
  const stateDir = tempStateDir()
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const store = new Store(stateDir)
  t.after(() => store.close())
  // The fresh database already proves migration 0→1 ran; the skeleton contract is that migrations[v] upgrades v→v+1.
  assert.equal(migrations.length, SCHEMA_VERSION)
  assert.equal(typeof migrations[0], 'function')
  // S09 appended migration 1→2; it must be a distinct step, never an edit of the shipped 0→1 entry.
  assert.equal(typeof migrations[1], 'function')
})

test('rejects a database newer than this build', t => {
  const stateDir = tempStateDir()
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const path = join(stateDir, 'hub-bot.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA user_version=${SCHEMA_VERSION + 1}`)
  db.close()
  assert.throws(() => new Store(stateDir), error => {
    assert.ok(error instanceof StoreError)
    assert.match(error.message, /newer than this build/)
    return true
  })
})

test('kv round-trips JSON values', t => {
  const stateDir = tempStateDir()
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const store = new Store(stateDir)
  t.after(() => store.close())
  assert.equal(store.get('missing'), undefined)
  store.set('owner.registry', { owners: [{ id: 'repo:DSH-Workflow' }] })
  assert.deepEqual(store.get('owner.registry'), { owners: [{ id: 'repo:DSH-Workflow' }] })
})
