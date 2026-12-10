import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitHubSource } from '../src/github.js'
import { OwnerRegistry } from '../src/registry.js'
import { Router } from '../src/router.js'
import { Store } from '../src/store.js'
import { readTicketDetail } from '../src/panel.js'
import { insertOutbox } from '../src/outbox.js'

const A = 'https://github.com/fixture/RepoA/issues/7'
const B = 'https://github.com/fixture/RepoB/pull/7'
const C = 'https://github.com/fixture/RepoC/issues/7'

function fixture(t, { automatic = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-bot-result-'))
  const config = { enabled: true, intakeEnabled: true, loginAllowlist: ['owner'], autoPublishRepos: automatic }
  let now = Date.parse('2026-12-08T02:00:00Z')
  let store, registry, router, source, lostResponse, rejection
  let visible = true
  const writes = []
  const transmissions = []
  const comments = new Map()
  const hooks = {}
  const objects = [A, B, C].map((url, index) => {
    const repo = /^https:\/\/github.com\/([^/]+\/[^/]+)/.exec(url)[1]
    return { repo, url, item: { id: 701 + index, number: 7, html_url: url, ...(url === B && { pull_request: {} }) } }
  })
  const gh = async args => {
    assert.equal(args.at(-1), 'github.com')
    const method = args[1] === '-X' ? args[2] : 'GET'
    const endpoint = args[method === 'GET' ? 1 : 3].split('?')[0]
    if (endpoint === 'user' && method === 'GET') {
      await hooks.authenticatedLogin?.()
      return JSON.stringify({ login: 'fixture-bot' })
    }
    const object = objects.find(({ repo }) => endpoint.toLowerCase().startsWith('repos/' + repo.toLowerCase() + '/issues/'))
    assert.ok(object, 'only fixture repositories can be reached')
    const base = 'repos/' + object.repo + '/issues/'
    if (method === 'GET' && endpoint === base + '7') {
      await hooks.readObject?.(object)
      return JSON.stringify(object.item)
    }
    if (method === 'GET' && endpoint === base + '7/comments') {
      await hooks.readComments?.(object)
      return JSON.stringify(visible ? [...comments.values()].filter(comment => comment.issue_url.includes('/' + object.repo + '/')) : [])
    }
    if (method === 'GET' && endpoint.startsWith(base + 'comments/')) {
      return JSON.stringify(visible ? comments.get(Number(endpoint.split('/').at(-1))) : null)
    }
    assert.ok((method === 'POST' && endpoint === base + '7/comments')
      || (method === 'PATCH' && endpoint.startsWith(base + 'comments/')), endpoint)
    const id = method === 'POST' ? comments.size + 900 : Number(endpoint.split('/').at(-1))
    const body = args[args.indexOf('-f') + 1].slice('body='.length)
    transmissions.push({ method, endpoint, body })
    if (rejection) {
      const error = rejection
      rejection = undefined
      throw error
    }
    const comment = { id, body, user: { login: 'fixture-bot' },
      html_url: object.url + '#issuecomment-' + id, issue_url: 'https://api.github.com/' + base + '7' }
    comments.set(id, comment)
    writes.push({ method, endpoint, comment })
    if (method === lostResponse) {
      lostResponse = null
      throw new Error('fixture persisted comment but lost response')
    }
    return JSON.stringify(comment)
  }
  const git = async ([, path]) => {
    const repo = path.split('/').at(-1)
    return await hooks.origin?.(repo) ?? 'https://github.com/fixture/' + repo + '.git'
  }
  const sessions = { isArchived: () => false }
  function boot() {
    store = new Store(dir)
    registry = new OwnerRegistry(store, { scratchRoot: join(dir, 'scratch') })
    router = new Router({ store, registry, sessions, config: { github: config }, now: () => new Date(now).toISOString() })
    source = new GitHubSource({ store, registry, router, sessions, gh, git, now: router.now, config, guarded: true,
      logger: { info() {}, warn() {} } })
    router.github = source
  }
  boot()
  const register = (workspaceId, repos) => {
    const cwd = '/fixture/' + workspaceId
    const owner = registry.configureWorkspace({ workspaceId, cwd, workspace: workspaceId,
      repositories: repos.map(name => ({ name, cwd: '/fixture/' + name, githubRepo: 'fixture/' + name })) })
    return registry.bindSession(owner.id, 'session-' + workspaceId)
  }
  const owner = register('owner', ['RepoA', 'RepoB'])
  register('other', ['RepoC'])
  const insert = ({ id, stage = 'person/review', ...fields }) => {
    const date = router.now()
    const ticket = { id, owner: owner.id, workspaceId: owner.workspaceId, targetSession: owner.sessionId,
      stage, mechanism: 'local-analysis', createdAt: date, updatedAt: date,
      report: { summary: 'fixture PRIVATE_SUMMARY', evidence: '/fixture/PRIVATE_EVIDENCE.txt', at: date }, ...fields }
    store.db.prepare('INSERT OR REPLACE INTO ticket (id, value) VALUES (?, ?)').run(id, JSON.stringify(ticket))
  }
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { owner, config, insert, writes, comments, transmissions, hooks, sessions, get registry() { return registry }, get store() { return store }, get router() { return router }, get source() { return source },
    detail: ticketId => readTicketDetail({ store, registry, ticketId }),
    restart: () => { store.close(); boot() }, lose: method => { lostResponse = method },
    reject: error => { rejection = error },
    showComments: value => { visible = value }, advance: millis => { now += millis }, register,
    watchedA: () => ({ repo: 'fixture/RepoA', workspace: owner.workspace, ownerId: owner.id, repoName: 'RepoA', cwd: '/fixture/RepoA' }),
    insertTrigger: trigger => store.db.prepare('INSERT INTO trigger (id, value, at) VALUES (?, ?, ?)')
      .run(trigger.id, JSON.stringify(trigger), router.now()),
    insertOutbox: row => insertOutbox(store, row),
  }
}

test('a GitHub object read cannot bind a checkout that changed origin during verification', async t => {
  const f = fixture(t)
  const ticketId = 'object-origin-changed'
  f.insert({ id: ticketId })
  f.hooks.readObject = () => {
    f.hooks.origin = repo => repo === 'RepoA' ? 'https://github.com/fixture/new-remote.git' : undefined
  }
  await assert.rejects(f.router.bindGitHubResult({ ticketId, targets: [A], primary: A }), { code: 'github-result-unverified' })
  assert.equal(f.detail(ticketId).githubResult, undefined)
  assert.equal(f.transmissions.length, 0)
})

test('a GitHub result cannot go to an origin that changed during authentication', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'outbound-origin-changed'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'Verified result', evidence: ['Public evidence'] } })
  f.hooks.authenticatedLogin = () => {
    f.hooks.origin = repo => repo === 'RepoA' ? 'https://github.com/fixture/new-remote.git' : undefined
  }
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 0)
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'pending')
  f.hooks.authenticatedLogin = f.hooks.origin = undefined
  f.restart()
  f.advance(30_000)
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 1)
  assert.equal(f.transmissions[0].endpoint, 'repos/fixture/RepoA/issues/7/comments')
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
})

test('a duplicate GitHub binding introduced during authentication prevents result publication', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'result-duplicate-during-authentication'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'Verified result', evidence: ['Public evidence'] } })
  const version = f.detail(ticketId).resultVersion
  let duplicate
  f.hooks.authenticatedLogin = () => {
    duplicate = f.registry.configureWorkspace({ workspaceId: 'duplicate', workspace: 'duplicate', cwd: '/fixture/duplicate',
      repositories: [{ name: 'Alias', cwd: '/fixture/Alias', githubRepo: 'fixture/RepoA' }] })
  }
  await f.source.deliverResults()
  assert.ok(duplicate)
  assert.equal(f.transmissions.length, 0, 'an ambiguous repository must not receive a comment')
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'pending')
  f.hooks.authenticatedLogin = undefined
  f.registry.configureWorkspace({ workspaceId: duplicate.workspaceId, workspace: duplicate.workspace,
    cwd: duplicate.cwd, repositories: [] })
  f.restart()
  f.advance(30_000)
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 1)
  assert.equal(f.transmissions[0].endpoint, 'repos/fixture/RepoA/issues/7/comments')
  assert.equal(f.detail(ticketId).resultVersion, version)
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
})

test('a duplicate binding introduced during the final origin check cannot launch a prepared result', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'result-duplicate-during-final-origin'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'Verified result', evidence: ['Public evidence'] } })
  const version = f.detail(ticketId).resultVersion
  const key = 'github:result-comment:' + ticketId
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  f.hooks.origin = async repo => {
    const identity = f.store.get(key)
    if (repo === 'RepoA' && identity?.pendingVersion === null) {
      entered.resolve(identity)
      await release.promise
    }
  }
  const pending = f.source.deliverResults()
  let duplicate, identity
  try {
    identity = await Promise.race([entered.promise, pending.then(() => null)])
    assert.ok(identity?.marker, 'the original comment identity must be prepared before the last origin check')
    duplicate = f.registry.configureWorkspace({ workspaceId: 'duplicate', workspace: 'duplicate', cwd: '/fixture/duplicate',
      repositories: [{ name: 'Alias', cwd: '/fixture/Alias', githubRepo: 'fixture/RepoA' }] })
  } finally {
    f.hooks.origin = undefined
    release.resolve()
    await pending
  }
  assert.equal(f.transmissions.length, 0)
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'pending')
  f.registry.configureWorkspace({ workspaceId: duplicate.workspaceId, workspace: duplicate.workspace,
    cwd: duplicate.cwd, repositories: [] })
  f.restart()
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 1)
  assert.equal(f.transmissions[0].body.split('\n')[0], '<!-- hub-bot-github-reply:' + identity.marker + ' -->')
  assert.equal(f.detail(ticketId).resultVersion, version)
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
})

test('a duplicate binding during authentication cannot update an already published result comment', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'result-duplicate-during-comment-update'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'First verified result', evidence: ['First public evidence'] } })
  const firstVersion = f.detail(ticketId).resultVersion
  await f.source.deliverResults()
  const firstComment = f.writes[0].comment
  const githubResult = f.router.getTicket(ticketId).githubResult
  f.insert({ id: ticketId, mechanism: 'topic-analysis', stage: 'done', round: 2, resultVersion: 'second-result-version', githubResult,
    roundHistory: [{ round: 1, resultVersion: firstVersion }] })
  f.router.prepareGitHubResult({ ticketId, resultVersion: 'second-result-version', target: A,
    publicResult: { summary: 'Revised verified result', evidence: ['Revised public evidence'] } })
  let duplicate
  f.hooks.authenticatedLogin = () => {
    duplicate = f.registry.configureWorkspace({ workspaceId: 'duplicate', workspace: 'duplicate', cwd: '/fixture/duplicate',
      repositories: [{ name: 'Alias', cwd: '/fixture/Alias', githubRepo: 'fixture/RepoA' }] })
  }
  await f.source.deliverResults()
  assert.deepEqual(f.transmissions.map(row => row.method), ['POST'])
  assert.equal(f.comments.get(firstComment.id).body, firstComment.body)
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'pending')
  f.hooks.authenticatedLogin = undefined
  f.registry.configureWorkspace({ workspaceId: duplicate.workspaceId, workspace: duplicate.workspace,
    cwd: duplicate.cwd, repositories: [] })
  f.restart()
  await f.source.deliverResults()
  assert.deepEqual(f.transmissions.map(row => row.method), ['POST', 'PATCH'])
  assert.equal(f.writes[1].comment.id, firstComment.id)
  assert.match(f.writes[1].comment.body, /Revised verified result/)
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
})

test('a duplicate GitHub binding introduced during receipt lookup prevents premature reconciliation', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'result-duplicate-during-receipt'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'Verified result', evidence: ['Public evidence'] } })
  const version = f.detail(ticketId).resultVersion
  f.lose('POST')
  await f.source.deliverResults()
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'unknown')
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  f.hooks.readComments = async () => { entered.resolve(); await release.promise }
  const pending = f.source.reconcileResult({ ticketId, resultVersion: version, target: A })
  let duplicate
  try {
    await entered.promise
    duplicate = f.registry.configureWorkspace({ workspaceId: 'duplicate', workspace: 'duplicate', cwd: '/fixture/duplicate',
      repositories: [{ name: 'Alias', cwd: '/fixture/Alias', githubRepo: 'fixture/RepoA' }] })
  } finally {
    f.hooks.readComments = undefined
    release.resolve()
    await pending
  }
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'unknown')
  assert.equal(f.transmissions.length, 1, 'an uncertain result must not be sent twice')
  f.registry.configureWorkspace({ workspaceId: duplicate.workspaceId, workspace: duplicate.workspace,
    cwd: duplicate.cwd, repositories: [] })
  f.restart()
  assert.deepEqual(await f.source.reconcileResult({ ticketId, resultVersion: version, target: A }), { ticketId, state: 'published' })
  assert.equal(f.transmissions.length, 1)
})

test('a legacy pending result waits until the same GitHub repository is explicitly confirmed', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'legacy-result-unconfirmed-repository'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'Verified result', evidence: ['Public evidence'] } })
  const version = f.detail(ticketId).resultVersion
  const legacy = { ...f.registry.get(f.owner.id), repositories: f.owner.repositories.map(({ githubRepo, ...rest }) => rest) }
  f.store.db.prepare('UPDATE owner SET value = ? WHERE id = ?').run(JSON.stringify(legacy), legacy.id)
  f.restart()
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 0)
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'pending')
  assert.equal(f.detail(ticketId).resultVersion, version)
  assert.ok(!(await f.source.watchedRepos()).some(row => row.repo === 'fixture/RepoA'))
  f.registry.configureWorkspace({ workspaceId: legacy.workspaceId, workspace: legacy.workspace, cwd: legacy.cwd,
    repositories: legacy.repositories.map(repo => ({ ...repo, githubRepo: 'fixture/' + repo.name })) })
  f.advance(30_000)
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 1)
  assert.equal(f.transmissions[0].endpoint, 'repos/fixture/RepoA/issues/7/comments')
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
  assert.equal(f.detail(ticketId).resultVersion, version)
})

test('a prepared GitHub result resumes before launch with the original comment marker', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'prepared-result-before-launch'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'Verified result', evidence: ['Public evidence'] } })
  const resultVersion = f.detail(ticketId).resultVersion
  const key = 'github:result-comment:' + ticketId
  const reached = Promise.withResolvers()
  const released = Promise.withResolvers()
  f.hooks.origin = async repo => {
    const identity = f.store.get(key)
    if (repo === 'RepoA' && identity?.pendingVersion === null) {
      reached.resolve(identity)
      await released.promise
    }
  }
  const interrupted = f.source.deliverResults()
  let original
  try {
    original = await Promise.race([reached.promise, interrupted.then(() => null)])
    assert.ok(original?.marker, 'preparation must persist before the last origin read and CLI launch')
    assert.equal(f.detail(ticketId).githubResult.delivery.state, 'pending')
    assert.equal(f.transmissions.length, 0)
    f.restart()
  } finally {
    f.hooks.origin = undefined
    released.resolve()
    await interrupted
  }
  assert.equal(f.transmissions.length, 0)
  await Promise.all([f.source.deliverResults(), f.source.deliverResults()])
  assert.equal(f.transmissions.length, 1)
  assert.equal(f.transmissions[0].body.split('\n')[0], '<!-- hub-bot-github-reply:' + original.marker + ' -->')
  assert.equal(f.detail(ticketId).resultVersion, resultVersion)
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
})

test('native L2 acceptance freezes only the explicit public material and applies the target repository policy', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const publicResult = { summary: 'Verified public conclusion', evidence: ['Public evidence reference'] }
  for (const [ticketId, target, expected] of [['native-public', A, 'pending'], ['native-draft', B, 'draft']]) {
    f.insert({ id: ticketId })
    await f.router.bindGitHubResult({ ticketId, targets: [A, B], primary: target })
    const input = { ownerId: f.owner.id, sessionId: f.owner.sessionId, ticketId, round: 1, reason: 'Private verification note' }
    assert.throws(() => f.router.reviewWorkspaceResult({ ...input, publicResult: { ...publicResult, evidence: ['one\ntwo'] } }),
      { code: 'github-result-public-evidence' })
    assert.equal(f.detail(ticketId).stage, 'person/review')
    assert.deepEqual(f.router.reviewWorkspaceResult({ ...input, publicResult }), { ticketId, stage: 'done' })
    assert.deepEqual(f.router.reviewWorkspaceResult({ ...input, publicResult }), { ticketId, stage: 'done' })
    assert.equal(f.detail(ticketId).githubResult.delivery.state, expected)
    assert.equal(f.detail(ticketId).githubResult.delivery.target, target)
  }
  await f.source.deliverResults()
  assert.equal(f.writes.length, 1)
  assert.match(f.writes[0].comment.body, /Verified public conclusion/)
  assert.match(f.writes[0].comment.body, /Public evidence reference/)
  assert.doesNotMatch(f.writes[0].comment.body, /PRIVATE_|Private verification note/)
  assert.equal(f.detail('native-draft').githubResult.delivery.state, 'draft')
})

test('a confirmed GitHub rate limit survives restart and retries the same published result intent', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'rate-limit-result'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'Verified result', evidence: ['Public evidence'] } })
  const resultVersion = f.detail(ticketId).resultVersion
  f.reject(Object.assign(new Error('GitHub rate limiter rejected the POST'), { status: 429, retryAfter: '90' }))
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 1)
  assert.equal(f.comments.size, 0)
  assert.equal(f.detail(ticketId).stage, 'done')
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'pending')
  f.restart()
  f.advance(89_000)
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 1)
  f.advance(1_000)
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 2)
  assert.deepEqual(f.transmissions[0], f.transmissions[1])
  assert.equal(f.detail(ticketId).resultVersion, resultVersion)
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
  assert.equal(f.comments.size, 1)
})

test('an existing definitive 429 row upgrades in place, while an unknown publication remains readback-only', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const id = 'legacy-throttle'
  f.insert({ id })
  await f.router.bindGitHubResult({ ticketId: id, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId: id, publicResult: { summary: 'Verified result', evidence: ['Public evidence'] } })
  f.reject(Object.assign(new Error('GitHub rate limiter rejected the POST'), { status: 429 }))
  await f.source.deliverResults()
  const version = f.detail(id).resultVersion
  f.store.db.prepare(`UPDATE outbox SET value = json_remove(json_set(value, '$.deliveryStatus', 'failed', '$.reason', ?),
    '$.rejection', '$.nextRetryAt') WHERE id = ?`).run('GitHub 明确拒绝提交 (HTTP 429)。', 'out-github-result-' + id + '-' + version)
  f.restart()
  await f.source.deliverResults()
  assert.equal(f.detail(id).githubResult.delivery.state, 'pending')
  assert.equal(f.transmissions.length, 1)
  f.advance(60_000)
  f.lose('POST')
  await f.source.deliverResults()
  assert.equal(f.detail(id).githubResult.delivery.state, 'unknown')
  f.showComments(false)
  f.restart()
  f.advance(300_000)
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 2)
  assert.deepEqual(f.transmissions[0], f.transmissions[1])
  assert.equal(f.comments.size, 1)
  assert.equal(f.detail(id).githubResult.delivery.state, 'unknown')
  f.showComments(true)
  assert.deepEqual(await f.source.reconcileResult({ ticketId: id, resultVersion: version, target: A }), { ticketId: id, state: 'published' })
})

test('a confirmed CLI launch failure may retry while other definitive rejections require a new draft confirmation', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'launch-and-validation'
  const publicResult = { summary: 'Verified result', evidence: ['Public evidence'] }
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult })
  const resultVersion = f.detail(ticketId).resultVersion
  f.reject(Object.assign(new Error('spawn gh ENOENT'), { requestNotStarted: true }))
  await f.source.deliverResults()
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'pending')
  f.restart()
  f.advance(5000)
  f.reject(Object.assign(new Error('GitHub rejected the comment'), { status: 422 }))
  await f.source.deliverResults()
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'failed')
  assert.equal(f.detail(ticketId).githubResult.delivery.canPrepareAgain, true)
  assert.equal(f.comments.size, 0)
  f.advance(300_000)
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 2)
  const request = { ticketId, resultVersion, target: A }
  assert.deepEqual(f.router.prepareGitHubResult({ ...request, publicResult }), { ticketId, state: 'draft' })
  await f.source.deliverResults()
  assert.equal(f.transmissions.length, 2)
  f.router.approveGitHubResult(request)
  await f.source.deliverResults()
  assert.deepEqual(f.transmissions, [f.transmissions[0], f.transmissions[0], f.transmissions[0]])
  assert.equal(f.comments.size, 1)
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
})

test('verified main target only publishes an accepted result and reconciles the same comment after restart', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'local-1'
  f.insert({ id: ticketId })
  await assert.rejects(f.router.bindGitHubResult({ ticketId, targets: [A, C], primary: C }), { code: 'github-result-unverified' })
  await assert.rejects(f.router.bindGitHubResult({ ticketId, targets: [B.replace('/pull/', '/issues/')], primary: B.replace('/pull/', '/issues/') }),
    { code: 'github-result-unverified' })
  await f.router.bindGitHubResult({ ticketId, targets: [A, B], primary: A })
  await f.source.deliverResults()
  assert.equal(f.writes.length, 0)
  await assert.rejects(f.router.routeToOwner({ ownerId: f.owner.id, ticketId, message: 'legacy acceptance', resolution: 'accept' }),
    { code: 'workspace-result-review' })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'Allowed result @someone', evidence: ['Public artifact A'] } })
  const resultVersion = f.detail(ticketId).resultVersion
  assert.ok(resultVersion)
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'pending')
  await assert.rejects(f.router.bindGitHubResult({ ticketId, targets: [A, B], primary: B }), { code: 'github-result-primary' })
  f.lose('POST')
  await f.source.deliverResults()
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'unknown')
  assert.equal(f.writes[0].endpoint, 'repos/fixture/RepoA/issues/7/comments')
  assert.match(f.writes[0].comment.body, /Allowed result &#64;someone/)
  assert.match(f.writes[0].comment.body, /Public artifact A/)
  assert.doesNotMatch(f.writes[0].comment.body, /PRIVATE_/)
  f.showComments(false)
  f.restart()
  await f.source.deliverResults()
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'unknown')
  assert.equal(f.writes.length, 1)
  assert.equal(await f.source.reconcileResult({ ticketId, resultVersion, target: B }), undefined)
  f.showComments(true)
  assert.deepEqual(await f.source.reconcileResult({ ticketId, resultVersion, target: A }), { ticketId, state: 'published' })
  assert.equal(f.detail(ticketId).githubResult.delivery.commentId, 900)
  const self = await f.source.handleCommentEvent(f.writes[0].comment, f.watchedA())
  assert.equal(self.reason, 'self-generated')
  assert.equal(f.writes.length, 1)
})

test('unauthorized repository requires an exact current draft decision and cancelled or historical cases stay local', async t => {
  const f = fixture(t)
  const ticketId = 'local-2'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A, B], primary: B })
  f.router.closeWorkspaceResult({ ticketId })
  const version = f.detail(ticketId).resultVersion
  assert.equal(f.detail(ticketId).githubResult.delivery, undefined)
  f.router.prepareGitHubResult({ ticketId, resultVersion: version, target: B,
    publicResult: { summary: 'Verified conclusion', evidence: ['Public artifact'] } })
  f.config.autoPublishRepos.push('fixture/repob')
  await f.source.deliverResults()
  assert.equal(f.writes.length, 0, 'an authorization change must not publish an existing draft')
  assert.throws(() => f.router.approveGitHubResult({ ticketId, resultVersion: version, target: A }), { code: 'github-result-stale' })
  assert.throws(() => f.router.approveGitHubResult({ ticketId, resultVersion: 'other-version', target: B }), { code: 'github-result-stale' })
  f.router.approveGitHubResult({ ticketId, resultVersion: version, target: B })
  await f.source.deliverResults()
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
  assert.deepEqual(f.router.approveGitHubResult({ ticketId, resultVersion: version, target: B }), { ticketId, state: 'published' })
  for (const [id, stage] of [['old', 'done'], ['cancelled', 'idle']]) {
    f.insert({ id, stage })
    await f.router.bindGitHubResult({ ticketId: id, targets: [B], primary: B })
  }
  f.router.tasks.cancel('cancelled')
  await f.source.deliverResults()
  assert.equal(f.detail('old').githubResult.delivery, undefined)
  assert.equal(f.detail('cancelled').githubResult.delivery, undefined)
  assert.equal(f.writes.length, 1)
})

test('revoking per-repository automation before delivery creates an expiring draft', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'local-3'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId })
  const resultVersion = f.detail(ticketId).resultVersion
  const request = { ticketId, resultVersion, target: A, publicResult: { summary: 'Verified conclusion', evidence: ['Public artifact'] } }
  await f.source.deliverResults()
  assert.equal(f.writes.length, 0, 'closing without a public result must not publish a placeholder')
  f.router.prepareGitHubResult(request)
  f.config.autoPublishRepos.length = 0
  await f.source.deliverResults()
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'draft')
  f.advance(24 * 60 * 60_000)
  assert.throws(() => f.router.approveGitHubResult({ ticketId, resultVersion, target: A }), { code: 'github-result-approval' })
  assert.equal(f.writes.length, 0)
  assert.deepEqual(f.router.prepareGitHubResult(request), { ticketId, state: 'draft' })
  assert.equal(f.writes.length, 0)
  f.router.approveGitHubResult(request)
  await f.source.deliverResults()
  assert.equal(f.writes.length, 1)
  assert.equal(f.detail(ticketId).stage, 'done')
})

test('a pending object lookup cannot bind a repository that left the workspace', async t => {
  const f = fixture(t)
  const ticketId = 'local-4'
  f.insert({ id: ticketId })
  const verified = new Map([A, B].map(url => [url, Promise.withResolvers()]))
  const resume = Promise.withResolvers()
  f.router.github = {
    async verifyResultObject(ownerId, target) {
      const object = await f.source.verifyResultObject(ownerId, target)
      verified.get(target.url).resolve()
      if (target.url === A) await resume.promise
      return object
    },
  }
  const pending = f.router.bindGitHubResult({ ticketId, targets: [A, B], primary: B })
  await Promise.all([...verified.values()].map(gate => gate.promise))
  f.register('owner', ['RepoA'])
  resume.resolve()
  await assert.rejects(pending, { code: 'github-result-changed' })
  assert.equal(f.detail(ticketId).githubResult, undefined)
})

test('updates for a manually linked GitHub object retain the original native ticket across restart', async t => {
  const f = fixture(t)
  const ticketId = 'manually-linked'
  f.insert({ id: ticketId, authorization: { actor: 'user', source: 'dsh', at: f.router.now() } })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  const comment = { id: 520, user: { login: 'owner' }, body: 'Additional evidence',
    html_url: A + '#issuecomment-520', issue_url: 'https://api.github.com/repos/fixture/RepoA/issues/7' }
  f.restart()
  assert.deepEqual(await f.source.handleCommentEvent(comment, f.watchedA(), { deliver: false }),
    { routed: true, ticketId, ownerId: f.owner.id })
  assert.equal((await f.source.handleCommentEvent(comment, f.watchedA(), { deliver: false })).deduped, true)
  assert.equal(f.router.listOutbox().filter(row => row.ticketId === ticketId && row.kind === 'workspace-github-update').length, 1)
  assert.equal(f.router.getTicket(ticketId).stage, 'person/review')
  assert.equal(f.writes.length, 0)
})

test('a guarded intake ticket closes and publishes only to its original GitHub object', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'observed-issue', triggerId = 'github:fixture/RepoA:issue:7'
  f.insertTrigger({ id: triggerId, ownerId: f.owner.id, kind: 'github', source: { kind: 'github', localOnly: true,
    event: 'issue', repo: 'fixture/RepoA', issueNumber: 7, objectId: 701, url: A,
    workspaceBinding: { name: 'RepoA', cwd: '/fixture/RepoA' } } })
  f.insert({ id: ticketId, mechanism: 'inject', triggerId })
  assert.equal(f.detail(ticketId).canBindGitHubResult, true)
  assert.equal(f.detail(ticketId).githubResult.primary, A)
  await assert.rejects(f.router.bindGitHubResult({ ticketId, targets: [A, B], primary: B }), { code: 'github-result-primary' })
  await assert.rejects(f.router.routeToOwner({ ownerId: f.owner.id, ticketId, message: 'legacy acceptance', resolution: 'accept' }),
    { code: 'workspace-result-review' })
  assert.equal(f.router.canCloseWorkspaceResult(ticketId), true)
  await f.source.deliverResults()
  assert.equal(f.writes.length, 0)
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'Verified issue result', evidence: ['Public result evidence'] } })
  assert.equal(f.detail(ticketId).githubResult.primary, A)
  await f.source.deliverResults()
  assert.equal(f.writes.length, 1)
  assert.equal(f.writes[0].endpoint, 'repos/fixture/RepoA/issues/7/comments')
  assert.match(f.writes[0].comment.body, /Verified issue result/)
  assert.doesNotMatch(f.writes[0].comment.body, /PRIVATE_/)
})

test('an accepted cross-repository result waits for explicit public text for its exact original target', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'parent', resultVersion = 'parent-final-result'
  f.insert({ id: ticketId, mechanism: 'cross-repo', divisionIds: [], stage: 'done', resultVersion,
    authorization: { source: 'dsh', actor: 'user' } })
  await f.router.bindGitHubResult({ ticketId, targets: [A, B], primary: A })
  await f.source.deliverResults()
  assert.equal(f.writes.length, 0)
  const request = { ticketId, resultVersion, target: A, publicResult: { summary: 'Verified parent result', evidence: ['Public cross-repo evidence'] } }
  assert.throws(() => f.router.prepareGitHubResult({ ...request, target: B }), { code: 'github-result-stale' })
  assert.throws(() => f.router.prepareGitHubResult({ ...request, resultVersion: 'stale' }), { code: 'github-result-stale' })
  f.router.prepareGitHubResult(request)
  f.router.registry.bindSession(f.owner.id, 'session-replacement')
  f.restart()
  await f.source.deliverResults()
  assert.equal(f.writes.length, 1)
  assert.match(f.writes[0].comment.body, /Verified parent result/)
  assert.match(f.writes[0].comment.body, /Public cross-repo evidence/)
  assert.doesNotMatch(f.writes[0].comment.body, /PRIVATE_/)
})

test('restart retains the original guarded GitHub prompt and suppresses a legacy generic recovery row', async t => {
  const f = fixture(t)
  const ticketId = 'observed-restart', triggerId = 'github:fixture/RepoA:issue:7'
  const requestId = 'hub-bot-approved-original'
  f.insertTrigger({ id: triggerId, ownerId: f.owner.id, kind: 'github', source: { kind: 'github', localOnly: true,
    event: 'issue', repo: 'fixture/RepoA', issueNumber: 7, objectId: 701, url: A,
    workspaceBinding: { name: 'RepoA', cwd: '/fixture/RepoA' } } })
  f.insert({ id: ticketId, mechanism: 'inject', triggerId, stage: 'working',
    lastDelivery: { state: 'sent' }, authorization: { actor: 'owner', source: 'github' } })
  f.insertOutbox({ id: 'sent-original', ticketId, triggerId, kind: 'approved-owner-inject', state: 'sent',
    to: 'session:' + f.owner.sessionId, sessionId: f.owner.sessionId, requestId, body: 'original request' })
  f.restart()
  assert.deepEqual(await f.router.markRestart(), { resumed: 0, queued: 0 })
  assert.deepEqual(f.router.githubTurnScope(f.owner.sessionId, requestId), { cwd: '/fixture/RepoA' })
  f.insertOutbox({ id: 'legacy-recovery', ticketId, triggerId, kind: 'inject', state: 'queued',
    to: 'owner:' + f.owner.id, requestId: 'hub-bot-resume-legacy', body: '[hub-bot 恢复 ' + ticketId + '] legacy message' })
  await f.router.tick()
  assert.equal(f.router.listOutbox().find(row => row.id === 'legacy-recovery').state, 'recorded')
  assert.equal(f.detail(ticketId).stage, 'working')
})

test('a reopened topic exposes its older uncertain result and reconciles the original comment before newer delivery', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'reopened-result'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'First verified result', evidence: ['First public evidence'] } })
  const version1 = f.detail(ticketId).resultVersion
  f.lose('POST')
  await f.source.deliverResults()
  const githubResult = f.router.getTicket(ticketId).githubResult
  f.insert({ id: ticketId, mechanism: 'topic-analysis', stage: 'done', round: 2, resultVersion: 'reopened-version', githubResult,
    roundHistory: [{ round: 1, resultVersion: version1 }] })
  assert.deepEqual(f.router.prepareGitHubResult({ ticketId, resultVersion: 'reopened-version', target: A,
    publicResult: { summary: 'New verified result', evidence: ['New public evidence'] } }), { ticketId, state: 'pending' })
  f.showComments(false)
  f.restart()
  await f.source.deliverResults()
  let row = f.detail(ticketId)
  assert.equal(row.githubResult.delivery.state, 'pending')
  assert.equal(row.roundHistory[0].githubResult.state, 'unknown')
  assert.equal(row.roundHistory[0].githubResult.resultVersion, version1)
  assert.deepEqual(f.writes.map(write => write.method), ['POST'])
  f.showComments(true)
  await f.source.reconcileResult({ ticketId, resultVersion: version1, target: A })
  await f.source.deliverResults()
  row = f.detail(ticketId)
  assert.equal(row.githubResult.delivery.state, 'published')
  assert.equal(row.githubResult.delivery.commentId, row.roundHistory[0].githubResult.commentId)
  assert.deepEqual(f.writes.map(write => write.method), ['POST', 'PATCH'])
})


test('a local analysis result keeps its GitHub target and publication across workspace L2 replacement', async t => {
  const f = fixture(t, { automatic: ['fixture/repoa'] })
  const ticketId = 'switched-owner-published'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'Verified result', evidence: ['Public evidence'] } })
  const version = f.detail(ticketId).resultVersion
  const oldRow = f.router.listOutbox().find(row => row.kind === 'github-result')
  f.registry.bindSession(f.owner.id, 'session-replacement')
  f.restart()
  assert.equal(f.router.canCloseWorkspaceResult(ticketId), true)
  await f.source.deliverResults()
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
  assert.deepEqual(f.writes.map(item => item.endpoint), ['repos/fixture/RepoA/issues/7/comments'])
  f.restart()
  await f.source.deliverResults()
  assert.equal(f.writes.length, 1)
  const current = f.router.listOutbox().find(row => row.kind === 'github-result')
  assert.equal(current.id, oldRow.id)
  assert.equal(current.ownerSessionId, f.owner.sessionId)
  assert.equal(f.detail(ticketId).resultVersion, version)
})

test('a GitHub draft can be approved after the same workspace L2 changes', async t => {
  const f = fixture(t)
  const ticketId = 'switched-owner-draft'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'Verified result', evidence: ['Public evidence'] } })
  const resultVersion = f.detail(ticketId).resultVersion
  f.registry.bindSession(f.owner.id, 'session-replacement')
  f.restart()
  assert.equal(f.router.approveGitHubResult({ ticketId, resultVersion, target: A }).state, 'pending')
  await f.source.deliverResults()
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
  assert.equal(f.writes.length, 1)
})


test('a linked GitHub update reaches the current workspace owner once after an L2 switch', async t => {
  const f = fixture(t)
  const ticketId = 'linked-update-switched-owner'
  const sent = []
  f.sessions.isRunning = async () => false
  f.sessions.prompt = async request => { sent.push(request); return { accepted: true } }
  f.insert({ id: ticketId, stage: 'working', lastDelivery: { state: 'sent' },
    authorization: { actor: 'user', source: 'dsh', at: f.router.now() } })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  const comment = { id: 678, user: { login: 'owner' }, body: 'New evidence for the existing issue',
    html_url: A + '#issuecomment-678', issue_url: 'https://api.github.com/repos/fixture/RepoA/issues/7' }
  assert.equal((await f.source.handleCommentEvent(comment, f.watchedA(), { deliver: false })).routed, true)
  const before = f.router.listOutbox().find(row => row.kind === 'workspace-github-update')
  f.registry.bindSession(f.owner.id, 'session-replacement')
  f.restart()
  await f.router.tick()
  const after = f.router.listOutbox().find(row => row.id === before.id)
  assert.equal(after.state, 'sent', JSON.stringify(after))
  assert.equal(after.requestId, before.requestId)
  assert.deepEqual(sent.map(item => item.sessionId), ['session-replacement'])
  assert.match(sent[0].text, /New evidence for the existing issue/)
  f.restart()
  await f.router.tick()
  assert.equal(sent.length, 1)
})

test('a GitHub draft prepared by a replacement remains valid after the next L2 replacement', async t => {
  const f = fixture(t)
  const ticketId = 'switched-twice-draft'
  f.insert({ id: ticketId })
  await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
  f.router.closeWorkspaceResult({ ticketId })
  const resultVersion = f.detail(ticketId).resultVersion
  f.registry.bindSession(f.owner.id, 'session-first-replacement')
  const request = { ticketId, resultVersion, target: A, publicResult: { summary: 'Verified result', evidence: ['Public evidence'] } }
  assert.equal(f.router.prepareGitHubResult(request).state, 'draft')
  f.registry.bindSession(f.owner.id, 'session-second-replacement')
  f.restart()
  assert.equal(f.router.approveGitHubResult(request).state, 'pending')
  await f.source.deliverResults()
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'published')
  assert.equal(f.writes.length, 1)
})

test('a linked GitHub update checks the original L2 receipt before retrying after replacement', async t => {
  for (const verdict of ['accepted', 'unknown']) {
    const f = fixture(t)
    const ticketId = 'linked-update-' + verdict
    const sent = []
    let receipt = verdict === 'accepted' ? true : undefined
    f.sessions.isRunning = async () => false
    f.sessions.prompt = async request => { sent.push(request); return { accepted: true } }
    f.insert({ id: ticketId, stage: 'working', lastDelivery: { state: 'sent' },
      authorization: { actor: 'user', source: 'dsh', at: f.router.now() } })
    await f.router.bindGitHubResult({ ticketId, targets: [A], primary: A })
    const comment = { id: 679, user: { login: 'owner' }, body: 'Receipt recovery evidence',
      html_url: A + '#issuecomment-679', issue_url: 'https://api.github.com/repos/fixture/RepoA/issues/7' }
    await f.source.handleCommentEvent(comment, f.watchedA(), { deliver: false })
    const row = f.router.listOutbox().find(item => item.kind === 'workspace-github-update')
    f.store.db.prepare("UPDATE outbox SET value = json_set(value, '$.admissionState', 'admitting') WHERE id = ?").run(row.id)
    f.sessions.hasPromptReceipt = async ({ sessionId, requestId }) => {
      assert.equal(sessionId, f.owner.sessionId)
      assert.equal(requestId, row.requestId)
      return receipt
    }
    f.registry.bindSession(f.owner.id, 'session-replacement')
    f.restart()
    await f.router.tick()
    assert.equal(sent.length, 0)
    if (verdict === 'unknown') {
      assert.equal(f.router.listOutbox().find(item => item.id === row.id).state, 'queued')
      receipt = false
      f.advance(6000)
      f.restart()
      await f.router.tick()
      assert.deepEqual(sent.map(item => item.sessionId), ['session-replacement'])
    }
    assert.equal(f.router.listOutbox().find(item => item.id === row.id).state, 'sent')
    f.restart()
    await f.router.tick()
    assert.equal(sent.length, verdict === 'accepted' ? 0 : 1)
  }
})
