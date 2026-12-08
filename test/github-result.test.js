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
  let store, registry, router, source, lostResponse
  let visible = true
  const writes = []
  const comments = new Map()
  const objects = [A, B, C].map((url, index) => {
    const repo = /^https:\/\/github.com\/([^/]+\/[^/]+)/.exec(url)[1]
    return { repo, url, item: { id: 701 + index, number: 7, html_url: url, ...(url === B && { pull_request: {} }) } }
  })
  const gh = async args => {
    assert.equal(args.at(-1), 'github.com')
    const method = args[1] === '-X' ? args[2] : 'GET'
    const endpoint = args[method === 'GET' ? 1 : 3].split('?')[0]
    if (endpoint === 'user' && method === 'GET') return JSON.stringify({ login: 'fixture-bot' })
    const object = objects.find(({ repo }) => endpoint.toLowerCase().startsWith('repos/' + repo.toLowerCase() + '/issues/'))
    assert.ok(object, 'only fixture repositories can be reached')
    const base = 'repos/' + object.repo + '/issues/'
    if (method === 'GET' && endpoint === base + '7') return JSON.stringify(object.item)
    if (method === 'GET' && endpoint === base + '7/comments') {
      return JSON.stringify(visible ? [...comments.values()].filter(comment => comment.issue_url.includes('/' + object.repo + '/')) : [])
    }
    if (method === 'GET' && endpoint.startsWith(base + 'comments/')) {
      return JSON.stringify(visible ? comments.get(Number(endpoint.split('/').at(-1))) : null)
    }
    assert.ok((method === 'POST' && endpoint === base + '7/comments')
      || (method === 'PATCH' && endpoint.startsWith(base + 'comments/')), endpoint)
    const id = method === 'POST' ? comments.size + 900 : Number(endpoint.split('/').at(-1))
    const body = args[args.indexOf('-f') + 1].slice('body='.length)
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
  const git = async ([, path]) => 'https://github.com/fixture/' + path.split('/').at(-1) + '.git'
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
      repositories: repos.map(name => ({ name, cwd: '/fixture/' + name })) })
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
  return { owner, config, insert, writes, comments, get router() { return router }, get source() { return source },
    detail: ticketId => readTicketDetail({ store, registry, ticketId }),
    restart: () => { store.close(); boot() }, lose: method => { lostResponse = method },
    showComments: value => { visible = value }, advance: millis => { now += millis }, register,
    watchedA: () => ({ repo: 'fixture/RepoA', workspace: owner.workspace, ownerId: owner.id, repoName: 'RepoA', cwd: '/fixture/RepoA' }),
    insertTrigger: trigger => store.db.prepare('INSERT INTO trigger (id, value, at) VALUES (?, ?, ?)')
      .run(trigger.id, JSON.stringify(trigger), router.now()),
    insertOutbox: row => insertOutbox(store, row),
  }
}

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
  f.config.autoPublishRepos.length = 0
  await f.source.deliverResults()
  assert.equal(f.detail(ticketId).githubResult.delivery.state, 'draft')
  f.advance(24 * 60 * 60_000)
  assert.throws(() => f.router.approveGitHubResult({ ticketId, resultVersion, target: A }), { code: 'github-result-approval' })
  assert.equal(f.writes.length, 0)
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
  f.insert({ id: ticketId, mechanism: 'cross-repo', divisionIds: [], stage: 'done', resultVersion })
  await f.router.bindGitHubResult({ ticketId, targets: [A, B], primary: A })
  await f.source.deliverResults()
  assert.equal(f.writes.length, 0)
  const request = { ticketId, resultVersion, target: A, publicResult: { summary: 'Verified parent result', evidence: ['Public cross-repo evidence'] } }
  assert.throws(() => f.router.prepareGitHubResult({ ...request, target: B }), { code: 'github-result-stale' })
  assert.throws(() => f.router.prepareGitHubResult({ ...request, resultVersion: 'stale' }), { code: 'github-result-stale' })
  f.router.prepareGitHubResult(request)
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
  f.router.closeWorkspaceResult({ ticketId, publicResult: { summary: 'First verified result' } })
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
