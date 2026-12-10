import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.js'
import { OwnerRegistry } from '../src/registry.js'
import { Router } from '../src/router.js'
import { DeferredRegistry } from '../src/deferred.js'
import { GitHubSource } from '../src/github.js'

test('one DSH workspace owns multiple explicitly bound repositories and conflicting bindings are refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-workspace-owner-'))
  const store = new Store(dir)
  try {
    const registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
    const repositories = [{ name: 'Alpha', cwd: '/fixture/home/Alpha' }, { name: 'Beta', cwd: '/fixture/home/Beta' }]
    const owner = registry.configureWorkspace({ workspaceId: 'dsh-workspace-a', workspace: 'Workspace A', cwd: '/fixture/workspace-a', repositories })
    assert.equal(owner.kind, 'workspace')
    assert.equal(owner.workspaceId, 'dsh-workspace-a')
    assert.deepEqual(owner.repositories, repositories)
    const repeated = registry.configureWorkspace({ workspaceId: 'dsh-workspace-a', workspace: 'Workspace A', cwd: '/fixture/workspace-a', repositories })
    assert.equal(repeated.id, owner.id)
    assert.throws(() => registry.configureWorkspace({ workspaceId: 'dsh-workspace-b', workspace: 'Workspace B', cwd: '/fixture/workspace-b',
      repositories: [repositories[1]] }), /already.*workspace|已绑定/i)
    assert.equal(registry.list().length, 1)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a new workspace owner is started before attachment and a lost initialization receipt is reconciled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-owner-blank-recovery-'))
  let store = new Store(dir)
  const workspaceId = 'fixture-workspace', cwd = '/fixture/workspace'
  let created, started = false, attached = false, attempts = 0, receipt
  const order = []
  const sessions = {
    async create(request) {
      order.push('create')
      assert.equal(request.cwd, cwd)
      assert.equal(request.workspaceId, undefined, 'the browser cannot reuse an unattached owner as a workspace draft')
      assert.equal(request.agentPreset, 'hub-bot-owner')
      created = { sessionId: request.sessionId, cwd, agentPreset: request.agentPreset }
      return created
    },
    async inspectCreated(id, requestedWorkspace) {
      return created?.sessionId === id ? { ...created, workspaceId: attached && requestedWorkspace === workspaceId ? workspaceId : null } : null
    },
    async ownerPreset() { return 'hub-bot-owner' },
    async prompt(request) {
      order.push('prompt')
      assert.equal(attached, false)
      attempts++
      started = true
      throw new Error('the host accepted the initialization but its response was lost')
    },
    async hasPromptReceipt() { return receipt },
    async hasStartedPrompt() { return started },
    async attachWorkspace(request) {
      order.push('attach')
      assert.equal(started, true)
      assert.equal(request.workspaceId, workspaceId)
      assert.equal(request.sessionId, created.sessionId)
      attached = true
    },
    isArchived: () => false,
  }
  const placer = { ownerWorkspace: async () => ({ workspaceId, path: cwd }), ensureUnarchived: async () => {} }
  try {
    let registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
    const owner = registry.configureWorkspace({ workspaceId, workspace: 'Fixture', cwd, repositories: [] })
    let router = new Router({ store, registry, sessions, placer })
    router.ownerInitializationGuardReady = () => false
    await assert.rejects(router.openWorkspaceOwner(owner.id), /保护尚未就绪/)
    assert.equal(attempts, 0)
    assert.equal(attached, false)
    router.ownerInitializationGuardReady = () => true
    await assert.rejects(router.openWorkspaceOwner(owner.id), /lost/)
    assert.equal(registry.get(owner.id).sessionId, null)
    assert.equal(attached, false)
    store.close()
    store = new Store(dir)
    registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
    router = new Router({ store, registry, sessions, placer })
    await assert.rejects(router.openWorkspaceOwner(owner.id), /待核实/)
    assert.equal(attempts, 1, 'an unknown receipt cannot launch another initialization')
    assert.equal(attached, false)
    receipt = true
    const resumed = await router.openWorkspaceOwner(owner.id)
    assert.equal(resumed.sessionId, created.sessionId)
    assert.equal(attempts, 1, 'recovery must not send a second initialization')
    assert.deepEqual(order, ['create', 'prompt', 'attach'])
    assert.equal((await router.openWorkspaceOwner(owner.id)).sessionId, created.sessionId)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('two repository events and an original issue update reach the same workspace owner without crossing tickets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-workspace-events-'))
  const store = new Store(dir)
  try {
    const registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
    registry.ensureChief({ cwd: '/fixture/home', workspace: 'Home' })
    const owner = registry.configureWorkspace({ workspaceId: 'dsh-workspace-a', workspace: 'Workspace A', cwd: '/fixture/workspace-a',
      repositories: [{ name: 'Alpha', cwd: '/fixture/home/Alpha', githubRepo: 'fixture/Alpha' }, { name: 'Beta', cwd: '/fixture/home/Beta', githubRepo: 'fixture/Beta' }] })
    registry.bindSession(owner.id, 'workspace-a-session')
    const calls = []
    const sessions = { async prompt(request) { calls.push(request); return { accepted: true } },
      async create() { throw new Error('GitHub events must not create a separate execution session') } }
    let nowMs = Date.now()
    const now = () => new Date(nowMs).toISOString()
    const router = new Router({ store, registry, sessions, now })
    const deferred = new DeferredRegistry({ store, tasks: router.tasks, now, owners: { currentBinding: id => registry.get(id),
      isOwnerSession: id => registry.isOwnerSession(id) } })
    router.installDeferred(deferred)
    const source = new GitHubSource({ store, registry, router, sessions, guarded: true,
      config: { enabled: true, intakeEnabled: true, loginAllowlist: ['owner'] }, logger: { info() {}, warn() {} },
      git: async ([, cwd]) => 'https://github.com/fixture/' + cwd.split('/').at(-1) + '.git' })
    const cfg = name => ({ repo: 'fixture/' + name, ownerId: owner.id, workspace: owner.workspace,
      cwd: '/fixture/home/' + name, repoName: name })
    const item = name => ({ number: 7, title: name, body: 'external data', state: 'open', user: { login: 'owner' }, labels: [],
      html_url: 'https://github.com/fixture/' + name + '/issues/7' })
    const a = await source.handleIssueEvent(item('Alpha'), cfg('Alpha'))
    const b = await source.handleIssueEvent(item('Beta'), cfg('Beta'))
    assert.ok(a.ticketId && b.ticketId && a.ticketId !== b.ticketId)
    assert.equal(calls.length, 0, 'GitHub data waits for a human decision')
    const update = await source.handleCommentEvent({ id: 1001, body: 'new external fact', user: { login: 'owner' },
      issue_url: 'https://api.github.com/repos/fixture/Alpha/issues/7', html_url: 'https://github.com/fixture/Alpha/issues/7#issuecomment-1001' }, cfg('Alpha'))
    assert.equal(update.ticketId, a.ticketId)
    assert.equal(calls.length, 0, 'an update must not bypass the original approval')
    for (const ticketId of [a.ticketId, b.ticketId]) {
      const requestId = router.getTicket(ticketId).deferred.requestId
      await router.resolveDeferred({ requestId, channel: 'panel', decision: 'approve' })
    }
    await router.tick()
    assert.equal(calls.length, 2)
    assert.ok(calls.every(call => call.sessionId === 'workspace-a-session'))
    nowMs += 2000
    await router.tick()
    assert.equal(calls.length, 3)
    assert.equal(calls[2].sessionId, 'workspace-a-session')
    assert.match(calls[2].text, new RegExp(a.ticketId))
    assert.doesNotMatch(calls[2].text, new RegExp(b.ticketId))
    const replay = await source.handleCommentEvent({ id: 1001, body: 'edited external fact', user: { login: 'owner' },
      issue_url: 'https://api.github.com/repos/fixture/Alpha/issues/7' }, cfg('Alpha'))
    assert.equal(replay.deduped, true)
    assert.equal(calls.length, 3)
    assert.equal(router.getTicket(a.ticketId).owner, owner.id)
    assert.equal(router.getTicket(b.ticketId).owner, owner.id)
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM ticket').get().n, 2)
    const gate = Promise.withResolvers(), entered = Promise.withResolvers()
    sessions.ownerPreset = async () => { entered.resolve(); await gate.promise; return 'hub-bot-owner' }
    const pending = source.handleCommentEvent({ id: 1003, body: 'later fact', user: { login: 'owner' },
      issue_url: 'https://api.github.com/repos/fixture/Alpha/issues/7' }, cfg('Alpha'))
    await entered.promise
    registry.configureWorkspace({ workspaceId: 'dsh-workspace-a', workspace: 'Workspace A', cwd: '/fixture/workspace-a',
      repositories: [{ name: 'Beta', cwd: '/fixture/home/Beta' }] })
    gate.resolve()
    await pending
    const held = router.listOutbox().find(row => row.triggerId === 'github:fixture/Alpha:comment:1003')
    assert.equal(calls.length, 3)
    assert.equal(held.state, 'failed', 'an update invalidated during verification remains visible for intervention')
    assert.ok(router.listOutbox().some(row => row.kind === 'system-problem' && row.ticketId === a.ticketId))
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a stalled repository poll does not prevent another repository from advancing its own cursor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-workspace-poll-'))
  const store = new Store(dir)
  const gate = Promise.withResolvers(), alphaStarted = Promise.withResolvers(), betaRead = Promise.withResolvers()
  let active = false
  try {
    const registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
    const owner = registry.configureWorkspace({ workspaceId: 'ws-poll', workspace: 'Poll', cwd: '/fixture/workspace',
      repositories: [{ name: 'Alpha', cwd: '/fixture/Alpha', githubRepo: 'fixture/Alpha' }, { name: 'Beta', cwd: '/fixture/Beta', githubRepo: 'fixture/Beta' }] })
    registry.bindSession(owner.id, 'workspace-poll-session')
    const sessions = { async prompt() { return { accepted: true } } }
    const router = new Router({ store, registry, sessions })
    router.installDeferred(new DeferredRegistry({ store, tasks: router.tasks, owners: { currentBinding: id => registry.get(id),
      isOwnerSession: id => registry.isOwnerSession(id) } }))
    const gh = async args => {
      const endpoint = args[1].split('?')[0]
      if (args[1].includes('sort=updated')) return '[]'
      if (endpoint === 'user') return JSON.stringify({ login: 'owner' })
      if (endpoint.endsWith('/actions/runs')) return JSON.stringify({ total_count: 0, workflow_runs: [] })
      if (active && endpoint === 'repos/fixture/Alpha/issues') { alphaStarted.resolve(); await gate.promise; throw new Error('Alpha unavailable') }
      if (active && endpoint === 'repos/fixture/Beta/issues') {
        betaRead.resolve()
        return JSON.stringify([{ number: 7, title: 'Beta', body: 'data', state: 'open', user: { login: 'owner' }, labels: [],
          html_url: 'https://github.com/fixture/Beta/issues/7' }])
      }
      return JSON.stringify([])
    }
    const source = new GitHubSource({ store, registry, router, sessions, guarded: true,
      config: { enabled: true, intakeEnabled: true, loginAllowlist: ['owner'] }, logger: { info() {}, warn() {} }, gh,
      git: async args => 'https://github.com/fixture/' + args[1].split('/').at(-1) + '.git' })
    await source.pollAll()
    active = true
    const pending = source.pollAll()
    await alphaStarted.promise
    const observed = await Promise.race([betaRead.promise.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 250))])
    gate.resolve()
    const result = await pending
    assert.equal(observed, true, 'Beta polling must start while Alpha is stalled')
    assert.equal(result.triggered, 1)
    assert.ok(router.getTrigger('github:fixture/Beta:issue:7'))
    assert.equal(source.watermarks.repos['fixture/Alpha'].maxNumber, 0)
    assert.equal(source.watermarks.repos['fixture/Beta'].maxNumber, 7)
  } finally { gate.resolve(); store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('two workspace bindings resolving to the same GitHub repository are both rejected as ambiguous', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-workspace-ambiguous-'))
  const store = new Store(dir)
  try {
    const registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
    registry.configureWorkspace({ workspaceId: 'ws-a', workspace: 'A', cwd: '/fixture/a',
      repositories: [{ name: 'Alpha', cwd: '/fixture/Alpha', githubRepo: 'fixture/same' }] })
    registry.configureWorkspace({ workspaceId: 'ws-b', workspace: 'B', cwd: '/fixture/b',
      repositories: [{ name: 'Beta', cwd: '/fixture/Beta', githubRepo: 'fixture/same' }] })
    const source = new GitHubSource({ store, registry, router: {}, guarded: true,
      config: { enabled: true, intakeEnabled: true, loginAllowlist: ['owner'] }, logger: { info() {}, warn() {} },
      git: async () => 'https://github.com/fixture/same.git' })
    const status = await source.status()
    assert.deepEqual(status.followed, [])
    assert.ok(Object.values(status.resolveErrors).some(error => /ambiguous|冲突/i.test(error)))
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a GitHub event awaiting approval cannot run after its repository is unbound', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-workspace-rebind-'))
  const store = new Store(dir)
  try {
    const registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
    const input = { workspaceId: 'ws-a', workspace: 'A', cwd: '/fixture/a', repositories: [{ name: 'Alpha', cwd: '/fixture/Alpha', githubRepo: 'fixture/Alpha' }] }
    const owner = registry.configureWorkspace(input)
    registry.bindSession(owner.id, 'workspace-a-session')
    const calls = []
    const sessions = { async prompt(request) { calls.push(request); return { accepted: true } } }
    const router = new Router({ store, registry, sessions })
    router.installDeferred(new DeferredRegistry({ store, tasks: router.tasks, owners: { currentBinding: id => registry.get(id),
      isOwnerSession: id => registry.isOwnerSession(id) } }))
    const source = new GitHubSource({ store, registry, router, sessions, guarded: true,
      config: { enabled: true, intakeEnabled: true, loginAllowlist: ['owner'] }, logger: { info() {}, warn() {} },
      git: async () => 'https://github.com/fixture/Alpha.git' })
    const cfg = { repo: 'fixture/Alpha', ownerId: owner.id, workspace: 'A', cwd: '/fixture/Alpha', repoName: 'Alpha' }
    const item = { number: 8, title: 'fixture', body: 'data', state: 'open', user: { login: 'owner' }, labels: [] }
    const received = await source.handleIssueEvent(item, cfg)
    const requestId = router.getTicket(received.ticketId).deferred.requestId
    registry.configureWorkspace({ ...input, repositories: [] })
    await router.resolveDeferred({ requestId, channel: 'panel', decision: 'approve' }).catch(() => {})
    await router.tick()
    assert.equal(calls.length, 0, 'unbinding must invalidate a pending GitHub delivery')
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a repository unbound during owner verification is not delivered after approval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-workspace-rebind-race-'))
  const store = new Store(dir), gate = Promise.withResolvers(), entered = Promise.withResolvers()
  try {
    const registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
    const input = { workspaceId: 'ws-a', workspace: 'A', cwd: '/fixture/a', repositories: [{ name: 'Alpha', cwd: '/fixture/Alpha', githubRepo: 'fixture/Alpha' }] }
    const owner = registry.configureWorkspace(input)
    registry.bindSession(owner.id, 'workspace-a-session')
    const calls = []
    const sessions = { async ownerPreset() { entered.resolve(); await gate.promise; return 'hub-bot-owner' },
      async prompt(request) { calls.push(request); return { accepted: true } } }
    const router = new Router({ store, registry, sessions })
    router.installDeferred(new DeferredRegistry({ store, tasks: router.tasks, owners: { currentBinding: id => registry.get(id),
      isOwnerSession: id => registry.isOwnerSession(id) } }))
    const source = new GitHubSource({ store, registry, router, sessions, guarded: true,
      config: { enabled: true, intakeEnabled: true, loginAllowlist: ['owner'] }, logger: { info() {}, warn() {} },
      git: async () => 'https://github.com/fixture/Alpha.git' })
    const cfg = { repo: 'fixture/Alpha', ownerId: owner.id, workspace: 'A', cwd: '/fixture/Alpha', repoName: 'Alpha' }
    const received = await source.handleIssueEvent({ number: 9, title: 'fixture', body: 'data', state: 'open', user: { login: 'owner' }, labels: [] }, cfg)
    const requestId = router.getTicket(received.ticketId).deferred.requestId
    await router.resolveDeferred({ requestId, channel: 'panel', decision: 'approve' })
    const delivery = router.tick()
    await entered.promise
    registry.configureWorkspace({ ...input, repositories: [] })
    gate.resolve()
    await delivery
    assert.deepEqual(calls, [])
    assert.equal(router.getTicket(received.ticketId).stage, 'blocked')
    assert.ok(router.listOutbox().some(row => row.kind === 'system-problem' && row.ticketId === received.ticketId))
  } finally { gate.resolve(); store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('installed GitHub intake does not assign new events to a legacy per-repository owner', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-workspace-legacy-'))
  const store = new Store(dir)
  try {
    const registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
    registry.create({ kind: 'repo', workspace: 'Alpha', cwd: '/fixture/Alpha' })
    const source = new GitHubSource({ store, registry, router: {}, guarded: true,
      config: { enabled: true, intakeEnabled: true, loginAllowlist: ['owner'] }, logger: { info() {}, warn() {} },
      git: async () => 'https://github.com/fixture/Alpha.git' })
    assert.deepEqual((await source.status()).followed, [])
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})
