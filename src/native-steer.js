const MARKER_PREFIX = 'hub-bot-steer-marker-'
// A live native turn outlasts a Hub plugin reload. Keep only its proposal,
// weakly keyed by that exact Agent object, so the new hook can verify its next step.
const PROPOSALS = Symbol.for('dsh-hub-bot.native-steer-proposals')
const proposals = globalThis[PROPOSALS] ??= new WeakMap()

const isMarker = message => message.source?.kind === 'runtime-context' && message.id?.startsWith(MARKER_PREFIX)

export function isWorkspaceSteerMessage(message, requestId, text) {
  return message.id === requestId && message.role === 'user' && message.source?.kind === 'im'
    && message.source.form === 'relay' && message.content?.length === 1
    && message.content[0].type === 'text' && message.content[0].text === text
}

function modelResponded(chunk) {
  return ['text-delta', 'reasoning-delta', 'tool-call-delta', 'block-end', 'usage'].includes(chunk?.type)
    || (chunk?.type === 'finish' && typeof chunk.reason?.kind === 'string' && !['aborted', 'error'].includes(chunk.reason.kind))
}

export function hasSteerModelResponse(stream) {
  return Array.isArray(stream) && stream.some(record => modelResponded(record.chunk)
    || (['text-chunks', 'reasoning-chunks'].includes(record.type) && record.texts?.length > 0)
    || (record.type === 'tool-call-chunks' && record.args?.length > 0))
}

/** Attach one-shot commands to native step proposals without storing their text in a DSH inbox. */
export function installNativeSteer(ctx, { agents, activeTurnOf }) {
  const pending = new Map()
  const logger = ctx.logger
  const hook = {}
  const stepStartSeq = agent => {
    try { return agents?.turnBoundaryOf?.(agent.session)?.lastStepStartSeq } catch { return undefined }
  }

  function nextStep(active) {
    const proposal = proposals.get(active?.agent)
    if (!proposal || proposal.turn !== active.turn || proposal.signal.aborted) return undefined
    if (proposal.hook !== hook) {
      if (!proposal.requestStarted || !proposal.activeStream || !Number.isSafeInteger(proposal.stepStartSeq)
        || stepStartSeq(active.agent) !== proposal.stepStartSeq) return undefined
      return proposal.step + 1
    }
    if (proposal.open) return proposal.step
    if (proposal.requestStarted) return proposal.step + 1
  }

  function clearMarker(agent, id) {
    try { agent.inbox?.remove(id) } catch (error) {
      logger.warn('hub-bot could not remove native Steer marker: %s', error?.message ?? error)
    }
  }

  function clearMarkers(agent) {
    if (!agent.inbox) return
    for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
      if (isMarker(message)) clearMarker(agent, message.id)
    }
  }

  function retire(agent, command) {
    const commands = pending.get(agent)
    commands?.delete(command.requestId)
    if (!commands?.size) pending.delete(agent)
    clearMarker(agent, command.marker)
  }

  ctx.on('agent/created', ({ agent }) => { clearMarkers(agent) })
  ctx.on('agent/disposed', ({ agent }) => { pending.delete(agent) })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    const agent = agents?.get(session.id)
    if (agent?.session !== session || !pending.has(agent)) return
    // The loop may have returned a claimed marker on abort. Remove it after
    // publication, before the loop can start another turn.
    queueMicrotask(() => {
      for (const command of pending.get(agent)?.values() ?? []) {
        if (command.turn === event.data.turn) retire(agent, command)
      }
    })
  })

  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    const proposal = { turn, step, signal, hook, open: true, requestStarted: false }
    proposals.set(agent, proposal)
    let decision
    try { decision = await next() } finally { proposal.open = false }
    if (decision.kind !== 'enter' || signal.aborted) return decision
    let messages = decision.messages
    if (messages.some(isMarker)) messages = messages.filter(message => !isMarker(message))
    for (const command of pending.get(agent)?.values() ?? []) {
      const active = activeTurnOf(agent.session.id)
      if (active?.agent !== agent || active.startSeq !== command.startSeq || turn !== command.turn
        || step > command.step || !command.isCurrent()) {
        retire(agent, command)
      } else if (step === command.step) {
        clearMarker(agent, command.marker)
        messages = [...messages, { id: command.requestId, role: 'user', source: { kind: 'im', form: 'relay' },
          content: [{ type: 'text', text: command.text }] }]
      }
    }
    return messages === decision.messages ? decision : { ...decision, messages }
  }, { prepend: true })

  ctx.on('llm/stream', (options, next) => {
    const agent = typeof options.sessionId === 'string' && agents?.get(options.sessionId)
    const proposal = proposals.get(agent)
    if (!proposal || proposal.open || options.purpose !== undefined || options.signal !== proposal.signal) return next()
    proposal.requestStarted = true
    proposal.stepStartSeq = stepStartSeq(agent)
    const streamToken = {}
    proposal.activeStream = streamToken
    const matched = []
    for (const command of pending.get(agent)?.values() ?? []) {
      // Even a retry of the previous step is another model request and can
      // make the promised next request unavailable.
      if (proposal.turn === command.turn && proposal.step === command.step && !proposal.signal.aborted
        && options.messages.some(message => isWorkspaceSteerMessage(message, command.requestId, command.text))) matched.push(command)
      retire(agent, command)
    }
    let stream
    try { stream = next() } catch (error) {
      if (proposal.activeStream === streamToken) proposal.activeStream = undefined
      throw error
    }
    return (async function* () {
      try {
        for await (const chunk of stream) {
          if (matched.length && !proposal.signal.aborted && modelResponded(chunk)) {
            for (const command of matched.splice(0)) {
              try { command.recordConsumption({ status: 'consumed', step: proposal.step }) } catch {
                // The durable Assistant event can still settle a lost live receipt.
              }
            }
          }
          yield chunk
        }
      } finally { if (proposal.activeStream === streamToken) proposal.activeStream = undefined }
    })()
  }, { global: true })

  ctx.effect(() => () => {
    for (const [agent, commands] of pending) {
      for (const command of commands.values()) retire(agent, command)
    }
  })

  return {
    nextStep,
    steerActiveTurn(command) {
      const active = activeTurnOf(command.sessionId)
      if (!active || active.startSeq !== command.startSeq || active.turn !== command.turn || nextStep(active) !== command.step
        || !Number.isSafeInteger(command.captureSeq) || active.agent.session.seq !== command.captureSeq
        || typeof active.agent.inject !== 'function' || !command.isCurrent()) return { accepted: false }
      const agent = active.agent
      let commands = pending.get(agent)
      if (!commands) pending.set(agent, commands = new Map())
      if (commands.has(command.requestId)) return { accepted: true }
      const marker = MARKER_PREFIX + command.requestId
      commands.set(command.requestId, { ...command, marker })
      try {
        // Alpha.4 only needs this internal context entry to continue after a
        // final answer. The native loop never copies runtime-context messages
        // from its inbox into model history, even when this plugin is absent.
        agent.inject({ id: marker, role: 'user', source: { kind: 'runtime-context' }, content: [] })
      } catch (error) {
        retire(agent, { ...command, marker })
        throw error
      }
      return { accepted: true }
    },
  }
}
