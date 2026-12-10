import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import { setImmediate as nextTurn } from 'node:timers/promises'

const panel = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8')

async function fixture() {
  const elements = new Map()
  const element = selector => {
    if (!elements.has(selector)) {
      const listeners = new Map()
      elements.set(selector, {
        hidden: false, textContent: '', value: '',
        addEventListener(type, callback) { listeners.set(type, callback) },
        setAttribute() {}, replaceChildren() {},
        click() { listeners.get('click')?.({ currentTarget: this }) },
      })
    }
    return elements.get(selector)
  }
  const document = { querySelector: element, querySelectorAll: () => [], addEventListener() {} }
  const location = { href: 'http://127.0.0.1/hub-bot/panel', hash: '' }
  const window = { location, addEventListener() {} }
  const timers = []
  const calls = []
  let periodic, stalled, finishPost
  const fetch = (url, options) => {
    calls.push({ url, method: options.method, signal: options.signal })
    if (options.method === 'POST') {
      return new Promise((resolve, reject) => {
        finishPost = () => resolve({ status: 200, ok: true, json: async () => ({}) })
        options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true })
      })
    }
    if (stalled && url.endsWith('/' + stalled.route)) {
      const phase = stalled.phase
      stalled = null
      const waitForAbort = () => new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true })
      })
      return phase === 'body' ? Promise.resolve({ status: 200, ok: true, json: waitForAbort }) : waitForAbort()
    }
    return Promise.resolve({ status: 200, ok: true, json: async () => ({}) })
  }
  const context = createContext({
    document, window, location, history: { replaceState() {} }, URL, URLSearchParams,
    sessionStorage: { getItem: () => 'fixture-token', setItem() {}, removeItem() {} },
    fetch, AbortSignal: { timeout(ms) { const controller = new AbortController(); timers.push({ ms, controller }); return controller.signal } },
    setInterval(fn) { periodic = fn; return 1 }, clearInterval() {}, setTimeout, clearTimeout,
  })
  runInContext(panel, context, { filename: 'panel/app.js' })
  runInContext(`renderBoard = () => {}; renderSettings = () => {}; renderConnections = () => {};
    updatePage = () => {}; refreshRecentTriggers = async () => {}; refreshOwnerWorkspace = async () => {}`, context)
  async function settle() { for (let i = 0; i < 6; i++) await nextTurn() }
  await settle()
  assert.equal(element('#load-state').hidden, true, 'initial panel load succeeds')
  timers.length = 0
  calls.length = 0
  return {
    calls, element, settle,
    stallNext(route, phase = 'headers') { stalled = { route, phase } },
    poll() { periodic() },
    expire() { for (const { controller } of timers.splice(0)) controller.abort(new DOMException('timed out', 'TimeoutError')) },
    post() { return runInContext("api('settings', { method: 'POST', body: { fixture: true } })", context) },
    finishPost() { finishPost() },
  }
}

for (const route of ['overview', 'settings']) for (const phase of ['headers', 'body']) for (const recovery of ['automatic poll', 'manual retry']) {
  test(`a stalled ${route} ${phase} can recover through ${recovery}`, async () => {
    const f = await fixture()
    f.stallNext(route, phase)
    f.poll()
    await f.settle()
    assert.equal(f.calls.filter(call => call.url.endsWith('/' + route)).length, 1)
    f.expire()
    await f.settle()
    assert.match(f.element('#load-message').textContent, /刷新失败.*超时/)
    assert.equal(f.element('#retry-load').hidden, false)
    if (recovery === 'automatic poll') f.poll()
    else f.element('#retry-load').click()
    await f.settle()
    assert.equal(f.calls.filter(call => call.url.endsWith('/' + route)).length, 2)
    assert.equal(f.element('#load-state').hidden, true)
  })
}

test('a read-only refresh timeout does not cancel an unrelated write', async () => {
  const f = await fixture()
  let postState = 'pending'
  const post = f.post().then(() => { postState = 'done' }, () => { postState = 'failed' })
  f.stallNext('settings')
  f.poll()
  await f.settle()
  f.expire()
  await f.settle()
  assert.equal(postState, 'pending')
  f.finishPost()
  await post
  assert.equal(postState, 'done')
})
