import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate as nextTurn } from 'node:timers/promises'

const client = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')

function fixture({ href = 'http://fixture.localhost/?hubBotTopic=topic-a', resolve, openError, autoRestore = false, connected = true } = {}) {
  let url = new URL(href)
  let generation = connected ? 'generation-1' : undefined
  const generationListeners = new Set()
  let currentNavigation
  let finishRefresh, failRefresh
  const refresh = new Promise((yes, no) => { finishRefresh = yes; failRefresh = no })
  const calls = { refresh: 0, resolve: 0, opened: [] }
  const list = { ids: [], byId: {}, phase: 'pending' }
  const linkScope = {
    connection: { state: { getSnapshot: () => 'connected', subscribe: () => () => {} },
      generation: { getSnapshot: () => generation && ({ id: generation }),
      subscribe(fn) { generationListeners.add(fn); return () => generationListeners.delete(fn) } } },
    sessions: {
      list: { getSnapshot: () => list },
      async refresh() {
        calls.refresh++; await refresh; list.ids = ['session-a']; list.phase = 'ready'
        if (autoRestore) linkScope.layout.beginNavigation()
      },
    },
    layout: {
      beginNavigation() { currentNavigation?.abort(); currentNavigation = new AbortController(); return currentNavigation.signal },
      selectPanel() {},
    },
    locale: { bind: () => key => key },
    remote: { hubBotSettings: {
      async resolveFeishuTopicLink(id) { calls.resolve++; return resolve ? resolve(id) : { sessionId: 'session-a' } },
      async listOwners() { calls.resolve++; return [{ id: 'owner-a', sessionId: 'session-a' }] },
    } },
    uiWorkspace: { openSession(id) {
      if (openError) throw openError
      if (!list.ids.includes(id)) throw new Error('sessions.retain: unknown session ' + id)
      calls.opened.push(id)
    } },
  }
  const window = {
    location: { get href() { return url.href } },
    history: { replaceState(_state, _title, path) { url = new URL(path, url) }, state: null },
  }
  const listeners = new Map()
  const document = {
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type) },
  }
  const react = {
    createElement(type, props, ...children) { return { type, props, children } },
    useState(value) { return [typeof value === 'function' ? value() : value, () => {}] },
    useRef(value) { return { current: value } },
    useMemo(fn) { return fn() }, useCallback(fn) { return fn },
    useEffect() {}, useLayoutEffect() {},
    useSyncExternalStore(_subscribe, snapshot) { return snapshot() },
  }
  let panel, plugin
  const scoped = Object.assign(linkScope, {
    slots: {
      inject(_name, callback) { return callback() },
      register(options, component) { if (options.key === 'hub-bot') panel = component; return () => {} },
      entries() { return [{ options: { key: 'hub-bot' } }] }, subscribe() { return () => {} },
    },
    inject(_services, callback) { callback(linkScope) },
    effect(callback, label) {
      if (label === 'hub-bot: main panel' || label === 'hub-bot: native session link') {
        const dispose = callback()
        if (label === 'hub-bot: native session link') calls.dispose = dispose
      }
    },
  })
  window.__ModuleLoader__ = { load({ factory }) {
    plugin = factory(name => {
      if (name === 'react') return react
      if (name === 'zod') return { z: {} }
      throw new Error('Unexpected client module: ' + name)
    })
  } }
  runInNewContext(client, { URL, window, document, console }, { filename: 'client/client.js' })
  plugin.apply({ plugin() {}, inject(_services, callback) { callback(scoped) } })
  function findAlert(node) {
    if (!node || typeof node !== 'object') return null
    if (node.props?.role === 'alert') return node.children.find(child => typeof child === 'string') ?? null
    for (const child of node.children ?? []) { const found = findAlert(child); if (found) return found }
    return null
  }
  Object.defineProperty(calls, 'error', { get() { return panel ? findAlert(panel()) : null } })
  return {
    calls, finishRefresh, failRefresh,
    navigate() { listeners.get('pointerdown')?.({ isTrusted: true }); linkScope.layout.beginNavigation() },
    restore() { linkScope.layout.beginNavigation() },
    connect() { generation = 'generation-1'; for (const listener of generationListeners) listener() },
    changeUrl(value) { url = new URL(value) },
    changeGeneration() { generation = 'generation-2' },
    get url() { return url },
    get activeInputListeners() { return listeners.size },
  }
}

test('a cold topic link waits for the host session catalog before opening its exact native session', async () => {
  const f = fixture()
  await nextTurn()
  assert.deepEqual(f.calls.opened, [])
  assert.equal(f.calls.error, null)
  f.finishRefresh()
  await nextTurn()
  assert.deepEqual(f.calls.opened, ['session-a'])
  assert.equal(f.url.searchParams.has('hubBotTopic'), false)
  assert.equal(f.activeInputListeners, 0)
})

test('the host restoring its default session during startup does not cancel the requested topic', async () => {
  const f = fixture({ autoRestore: true })
  f.finishRefresh()
  await nextTurn()
  assert.deepEqual(f.calls.opened, ['session-a'])
  assert.equal(f.url.searchParams.has('hubBotTopic'), false)
  assert.equal(f.activeInputListeners, 0)
})

test('a user navigation or changed link supersedes the pending catalog refresh', async () => {
  for (const cancel of [f => f.navigate(), f => f.changeUrl('http://fixture.localhost/?hubBotTopic=topic-b'), f => f.changeGeneration()]) {
    const f = fixture()
    await nextTurn()
    assert.equal(f.calls.error, null)
    cancel(f)
    f.finishRefresh()
    await nextTurn()
    assert.deepEqual(f.calls.opened, [])
    assert.equal(f.calls.error, null)
    assert.equal(f.activeInputListeners, 0)
  }
})

test('catalog failure is not reported as an expired topic link', async () => {
  const f = fixture()
  await nextTurn()
  assert.equal(f.calls.error, null)
  f.failRefresh(new Error('fixture catalog unavailable'))
  await nextTurn()
  assert.deepEqual(f.calls.opened, [])
  assert.match(f.calls.error, /openSessionFailed/)
  assert.doesNotMatch(f.calls.error, /feishuTopicLinkUnavailable/)
  assert.equal(f.url.searchParams.get('hubBotTopic'), 'topic-a')
})

test('opening failure is reported as an opening error and leaves the link available', async () => {
  const f = fixture({ openError: new Error('fixture session unavailable') })
  f.finishRefresh()
  await nextTurn()
  assert.deepEqual(f.calls.opened, [])
  assert.match(f.calls.error, /openSessionFailed.*fixture session unavailable/)
  assert.doesNotMatch(f.calls.error, /feishuTopicLinkUnavailable/)
  assert.equal(f.url.searchParams.get('hubBotTopic'), 'topic-a')
})

test('a user navigation while resolving a topic does not reopen the old destination', async () => {
  let finishResolution
  const resolution = new Promise(resolve => { finishResolution = resolve })
  const f = fixture({ resolve: () => resolution })
  f.finishRefresh()
  await nextTurn()
  f.navigate()
  finishResolution({ sessionId: 'session-a' })
  await nextTurn()
  assert.deepEqual(f.calls.opened, [])
  assert.equal(f.calls.error, null)
})

test('late host restoration while resolving does not cancel an untouched topic link', async () => {
  let finishResolution
  const resolution = new Promise(resolve => { finishResolution = resolve })
  const f = fixture({ resolve: () => resolution })
  f.finishRefresh()
  await nextTurn()
  f.restore()
  finishResolution({ sessionId: 'session-a' })
  await nextTurn()
  assert.deepEqual(f.calls.opened, ['session-a'])
  assert.equal(f.url.searchParams.has('hubBotTopic'), false)
})

test('user navigation before the host connection arrives cancels the pending topic link', async () => {
  const f = fixture({ connected: false })
  f.navigate()
  f.connect()
  f.finishRefresh()
  await nextTurn()
  assert.deepEqual(f.calls.opened, [])
  assert.equal(f.calls.error, null)
  assert.equal(f.activeInputListeners, 0)
})

test('an invalid topic link stays closed after the session catalog is ready', async () => {
  const f = fixture({ resolve: () => ({ ok: false, error: { code: 'feishu-topic-link/unavailable', message: 'expired' } }) })
  f.finishRefresh()
  await nextTurn()
  assert.deepEqual(f.calls.opened, [])
  assert.equal(f.calls.error, 'feishuTopicLinkUnavailable')
  assert.equal(f.url.searchParams.get('hubBotTopic'), 'topic-a')
})

test('owner links also wait for the session catalog', async () => {
  const f = fixture({ href: 'http://fixture.localhost/?hubBotOwner=owner-a' })
  await nextTurn()
  assert.deepEqual(f.calls.opened, [])
  assert.equal(f.calls.error, null)
  f.finishRefresh()
  await nextTurn()
  assert.deepEqual(f.calls.opened, ['session-a'])
  assert.equal(f.url.searchParams.has('hubBotOwner'), false)
})
