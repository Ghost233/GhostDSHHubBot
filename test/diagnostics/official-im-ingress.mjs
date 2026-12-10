// Isolated observer-only probe. It copies the installed alpha.4 bundle to a temporary directory
// and exposes existing internal symbols for measurement; the installed bundle is not changed.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Set DSH_IM_TEST_MODULES to the node_modules directory of an isolated alpha.4 IM installation.
// Default mode observes the limitation; --check-early-admission exits 1 while it remains.
// This diagnostic does not prove end-to-end Steer consumption in a native model turn.
const args = new Set(process.argv.slice(2))
if ([...args].some(arg => !['--observe', '--check-early-admission', '--help'].includes(arg))) {
  console.error('Usage: DSH_IM_TEST_MODULES=<isolated node_modules> node test/diagnostics/official-im-ingress.mjs [--observe|--check-early-admission]')
  process.exit(2)
}
if (args.has('--help')) {
  console.log('Set DSH_IM_TEST_MODULES to an isolated alpha.4 node_modules directory. Use --check-early-admission to fail while same-chat intake is blocked.')
  process.exit(0)
}
if (!process.env.DSH_IM_TEST_MODULES) {
  console.error('DSH_IM_TEST_MODULES must name an isolated alpha.4 node_modules directory.')
  process.exit(2)
}
const modules = resolve(process.env.DSH_IM_TEST_MODULES)
const metadata = JSON.parse(await readFile(join(modules, '@deepseek-ai/dsh-im/package.json'), 'utf8'))
assert.equal(metadata.version, '0.2.3-alpha.4')
const original = await readFile(join(modules, '@deepseek-ai/dsh-im/lib/index.js'), 'utf8')
const ending = 'export { ImError, ImService, ImService as default };'
assert.equal(original.split(ending).length, 2)
const temp = await mkdtemp(join(tmpdir(), 'hub-official-intake-observer-'))
const output = {
  runtime: metadata.version,
  productModified: false,
  externalNetwork: false,
  fixture: 'in-memory storage and platform API',
}
let releaseSlow
try {
  await symlink(modules, join(temp, 'node_modules'), 'dir')
  const instrumented = original.replace(ending,
    'export { ImError, ImService, ImIntake, admit, draftOf, ImService as default };')
  assert.equal(instrumented.replace(
    'export { ImError, ImService, ImIntake, admit, draftOf, ImService as default };', ending), original)
  output.officialBundleSha256 = createHash('sha256').update(original).digest('hex')
  const file = join(temp, 'official-intake.mjs')
  await writeFile(file, instrumented)
  const im = await import(pathToFileURL(file).href)
  const require = createRequire(join(modules, '@deepseek-ai/dsh-im/package.json'))
  const core = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis-plugin-im-core')).href)
  const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
  const { decodeEvent } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis-plugin-im-adapter-lark')).href)
  const ctx = new Context()
  const records = new Map(), events = new Map(), sequences = new Map()
  const store = {
    event: key => events.get(key),
    get: key => records.get(key),
    touchChat: async () => {},
    remember: async (key, value) => { events.set(key, value) },
    put: async draft => {
      const seq = (sequences.get(draft.chat.key) ?? 0) + 1
      sequences.set(draft.chat.key, seq)
      const message = { ...draft, seq }
      records.set(draft.key, message)
      return message
    },
    pending: () => [],
  }
  const source = { id: 'fixture-source', bot: 'lark:cli_fixture', chats: ['oc_a', 'oc_b'],
    users: ['ou_owner'], store: 'all', writable: false }
  const host = { sources: { list: () => [source], get: id => id === source.id ? source : undefined, waiting: () => false } }
  const intake = new im.ImIntake(ctx, { maxInputBytes: 100_000, platformTimeoutMs: 5_000 }, store, host)
  intake.hold()
  let started
  const slowStarted = new Promise(resolve => { started = resolve })
  const slowReleased = new Promise(resolve => { releaseSlow = resolve })
  const bot = {
    id: 'lark:cli_fixture',
    selfId: 'ou_bot',
    context: ctx,
    dispatch() {},
    session(event) { return { event, type: event.type, bot: this, message: event.message } },
    async getMessage(chat, id) {
      assert.equal(id, 'om_slow')
      started()
      await slowReleased
      return { id, chat, sender: { id: 'ou_owner' }, time: Date.now(),
        mentions: { self: false, all: false, users: [] }, content: core.normalize(core.h('p', 'fixture forward')) }
    },
  }
  const observed = []
  ctx.on('satori/receive', async session => { await intake.receive(session) })
  ctx.on('satori/receive', session => {
    if (session.type === 'message') observed.push({ id: session.message.id, sender: session.message.sender.id, text: core.toText(session.message.content) })
  })
  const wire = (id, chat, sender, type, content) => ({
    header: { event_type: 'im.message.receive_v1', event_id: 'event-' + id, tenant_key: 'tenant-fixture' },
    event: { sender: { sender_type: 'user', sender_id: { open_id: sender } },
      message: { message_id: id, chat_id: chat, chat_type: 'group', message_type: type,
        root_id: 'om_root', thread_id: 'omt_fixture', create_time: String(Date.now()),
        content: JSON.stringify(content), mentions: [] } },
  })
  async function receive(packet) {
    const sessions = await decodeEvent(bot, packet)
    assert.equal(sessions.length, 1)
    return core.Bot.prototype.receive.call(bot, sessions[0])
  }
  const timer = (promise, label) => Promise.race([promise, new Promise((_, reject) => {
    const id = setTimeout(() => reject(new Error(label)), 2_000)
    id.unref()
  })])
  const slow = receive(wire('om_slow', 'oc_a', 'ou_owner', 'merge_forward', {}))
  await timer(slowStarted, 'slow platform read did not begin')
  const steerPacket = wire('om_steer', 'oc_a', 'ou_owner', 'text', { text: '/hub-steer tsk-fixture 1 correction' })
  const deniedPacket = wire('om_denied', 'oc_a', 'ou_intruder', 'text', { text: '/hub-stop tsk-fixture 1' })
  let sameFinished = false
  const steer = receive(steerPacket).then(() => { sameFinished = true })
  const driftedDuplicate = structuredClone(steerPacket)
  driftedDuplicate.event.message.content = JSON.stringify({ text: '/hub-stop tsk-fixture 1' })
  const duplicate = receive(driftedDuplicate)
  const denied = receive(deniedPacket)
  const other = receive(wire('om_other', 'oc_b', 'ou_owner', 'text', { text: 'other chat' }))
  await timer(other, 'a separate chat was blocked by the earlier read')
  const admittedEarly = records.has(bot.id + '|om_steer')
  if (!admittedEarly) {
    assert.equal(sameFinished, false)
    assert.equal(events.has(bot.id + '|om_steer'), false)
  }
  assert.equal(records.has(bot.id + '|om_denied'), false)
  assert.equal(observed.filter(row => row.id === 'om_steer').length, 2)
  assert.ok(observed.some(row => row.id === 'om_steer' && row.text.includes('/hub-steer')))
  assert.ok(observed.some(row => row.id === 'om_steer' && row.text.includes('/hub-stop')))
  assert.equal(observed.some(row => row.id === 'om_denied' && row.sender === 'ou_intruder'), true)
  const deniedSession = (await decodeEvent(bot, deniedPacket))[0]
  assert.equal(im.admit([source], bot.id, deniedSession.message), undefined)
  const allowedSession = (await decodeEvent(bot, steerPacket))[0]
  assert.equal(im.admit([{ ...source, id: 'earlier-source' }, source], bot.id, allowedSession.message)?.id, 'earlier-source')
  output.firstMatchingSourceWins = true
  output.rawHookSawLaterMessageBeforeOfficialStorage = !admittedEarly
  output.rawHookSawDuplicateBeforeOfficialDeduplication = true
  output.rawHookSawUnadmittedSender = true
  output.otherChatWasNotBlocked = true
  releaseSlow()
  await timer(Promise.all([slow, steer, duplicate, denied]), 'same-chat intake did not resume')
  if (!admittedEarly) {
    assert.equal(records.get(bot.id + '|om_slow').seq, 1)
    assert.equal(records.get(bot.id + '|om_steer').seq, 2)
  }
  assert.ok(records.get(bot.id + '|om_steer').text.includes('/hub-steer'))
  assert.equal(records.get(bot.id + '|om_steer').text.includes('/hub-stop'), false)
  assert.equal(records.has(bot.id + '|om_denied'), false)
  assert.equal(events.get(bot.id + '|om_denied')?.message, undefined)
  assert.equal([...records.keys()].filter(key => key === bot.id + '|om_steer').length, 1)
  output.officialOrderAndDeduplicationAfterRelease = true
  output.officialRejectedSenderAfterRelease = true
  output.earlyAdmissionObserved = admittedEarly
  output.nextModelStepGuarantee = 'not-tested'
  output.status = 'observed'
  if (args.has('--check-early-admission') && !admittedEarly) process.exitCode = 1
} catch (error) {
  output.status = 'fail'
  output.error = error?.message ?? String(error)
  process.exitCode = 1
} finally {
  releaseSlow?.()
  await rm(temp, { recursive: true, force: true })
  console.log(JSON.stringify(output))
}
