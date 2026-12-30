import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { apply } from '../index.js'
import { DEFAULT_EXECUTION_GROUNDING } from '../src/grounding/config.js'

export function tempGroundingProject(prefix = 'task-gate-grounding-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export function cleanupProject(root) {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
}

export function makeResult({ isError = false, value, content, error } = {}) {
  const text = typeof content === 'string' ? content : null
  const blocks = Array.isArray(content) ? content : [{ type: 'text', text: text ?? (value === undefined ? '' : JSON.stringify(value)) }]
  return {
    isError,
    ...(value === undefined ? {} : { value }),
    content: blocks,
    ...(error === undefined ? {} : { error }),
  }
}

export const results = {
  read: (text = 'file contents') => makeResult({ value: { content: text }, content: [{ type: 'text', text }] }),
  write: (value = { ok: true }) => makeResult({ value, content: [{ type: 'text', text: 'changed' }] }),
  shell: (exitCode = 0, text = 'ok') => makeResult({
    value: { kind: 'foreground', exitCode, stdout: { text, truncated: false }, stderr: { text: '', truncated: false }, aborted: false, timedOut: false },
    content: [{ type: 'text', text }],
  }),
  denied: (message = 'permission denied') => makeResult({
    isError: true,
    error: { message, info: { name: 'Error', code: 'PERMISSION_DENIED' } },
    content: [{ type: 'text', text: message }],
  }),
  unknownTool: (name = 'missing') => makeResult({
    isError: true,
    error: { message: `unknown tool "${name}"`, info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' } },
    content: [{ type: 'text', text: `unknown tool "${name}"` }],
  }),
  timeout: () => makeResult({
    isError: true,
    error: { message: 'tool timed out', info: { name: 'TimeoutError', code: 'TIMEOUT' } },
    content: [{ type: 'text', text: 'tool timed out' }],
  }),
  cancelled: () => makeResult({
    isError: true,
    error: { message: 'tool call cancelled', info: { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' } },
    content: [{ type: 'text', text: 'tool call cancelled' }],
  }),
}

export function createGroundingHarness({
  root = tempGroundingProject(),
  config = {},
  visibleTools = ['read', 'edit', 'write', 'apply_patch', 'pwsh', 'bash', 'tool_budget', 'tool_budget_restore'],
  hiddenTools = [],
  preset = 'default',
  sessionId = `grounding-session-${crypto.randomBytes(3).toString('hex')}`,
  agentId = null,
  source = 'startup',
} = {}) {
  const listeners = new Map()
  const services = new Map()
  const cleanups = []
  const agents = []
  const steered = []
  const logs = []
  const visible = new Set(visibleTools)
  const registrations = new Map()
  const definitions = new Map()
  let seq = 0
  let turn = 0
  let step = 0
  let eventTime = 1_000_000

  for (const name of new Set([...visibleTools, ...hiddenTools])) {
    const definition = { name, description: `fake ${name}`, parameters: { type: 'object', additionalProperties: true } }
    registrations.set(name, definition)
  }

  function addListener(event, handler) {
    let set = listeners.get(event)
    if (!set) listeners.set(event, set = new Set())
    set.add(handler)
    return () => set.delete(handler)
  }

  function emit(event, ...args) {
    const pending = []
    for (const handler of [...(listeners.get(event) ?? [])]) {
      try {
        const value = handler(...args)
        if (value && typeof value.then === 'function') pending.push(value)
      } catch (error) {
        logs.push(`listener ${event} threw: ${error?.message ?? error}`)
      }
    }
    return pending.length > 0 ? Promise.allSettled(pending) : Promise.resolve()
  }

  const tools = {
    register(definition) {
      definitions.set(definition.name, definition)
      registrations.set(definition.name, definition)
      visible.add(definition.name)
      return () => {
        definitions.delete(definition.name)
        registrations.delete(definition.name)
        visible.delete(definition.name)
      }
    },
    getAll() {
      return [...visible].map((name) => definitions.get(name) ?? registrations.get(name) ?? { name })
    },
    getRegistration(name) {
      return registrations.get(name)
    },
    get(name) {
      return visible.has(name) ? registrations.get(name) : undefined
    },
  }

  const session = {
    id: sessionId,
    header: { id: sessionId, cwd: root, version: 4, createdAt: 1, isSeeded: false, agentPreset: preset },
  }
  const agent = {
    id: agentId ?? sessionId,
    session,
    ctx: { tools },
    status: 'idle',
    steer(message) {
      steered.push(message)
      sessionEvent('user/message', { ...message })
    },
    async whenIdle() {},
  }

  const ctx = {
    tools,
    systemPrompt: {
      section() { return () => {} },
    },
    get(key) {
      if (key === 'agents') return { list: () => agents }
      if (key === 'workingDirectory') return { get: () => root }
      if (key === 'agentPresets') return { presetForSession: () => preset }
      return services.get(key)
    },
    provide(name, service) {
      services.set(name, service)
    },
    on(event, handler) {
      return addListener(event, handler)
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    logger: {
      info(message) { logs.push(`info: ${message}`) },
      warn(message) { logs.push(`warn: ${message}`) },
    },
  }

  apply(ctx, {
    ...config,
    execution_grounding: { ...DEFAULT_EXECUTION_GROUNDING, ...(config.execution_grounding ?? {}) },
  })
  agents.push(agent)
  void emit('agent/created', { agent, source, signal: new AbortController().signal })

  function sessionEvent(type, data, options = {}) {
    seq += 1
    eventTime += 10
    const event = { type, data, seq, time: eventTime }
    emit('session/event', session, event)
    return event
  }

  async function startTurn(userText = '请修复 index.js 并运行测试。') {
    turn += 1
    step = 0
    sessionEvent('turn/start', { turn })
    sessionEvent('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] })
    return turn
  }

  function assistant(text, { toolCalls = [] } = {}) {
    step += 1
    sessionEvent('step/start', { turn, step })
    const content = [{ type: 'text', text }]
    for (const call of toolCalls) content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments ?? '{}' })
    sessionEvent('assistant/message', {
      turn, step,
      message: { role: 'assistant', content, source: { kind: 'model', provider: 'fake', model: 'fake' } },
      stream: [],
    })
    return step
  }

  async function execute(name, args = {}, result = results.read(), { callId = `call-${crypto.randomBytes(3).toString('hex')}`, nested = false, rootTool = 'run_code', rootCallId = null } = {}) {
    if (!turn) await startTurn()
    if (nested) {
      const outerId = rootCallId ?? `root-${crypto.randomBytes(3).toString('hex')}`
      if (!rootCallId) {
        sessionEvent('tool/call', { turn, step, callId: outerId, name: rootTool, arguments: JSON.stringify({ code: '...' }) })
      }
      sessionEvent('tool/ptc-dispatch-start', {
        rootCallId: outerId, parentCallId: outerId, subCallId: callId, name, arguments: args,
      })
      await emit('tools/result',
        { callId, rootCallId: outerId, name, arguments: args, agent, parent: { token: 'fake-parent', host: undefined }, signal: new AbortController().signal },
        result)
      sessionEvent('tool/ptc-dispatch', {
        rootCallId: outerId, parentCallId: outerId, subCallId: callId, name, arguments: args,
        isError: result.isError === true, content: result.content,
        ...(result.error?.info ? { error: result.error.info } : {}),
      })
      return { callId, rootCallId: outerId }
    }
    sessionEvent('tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) })
    await emit('tools/result',
      { callId, rootCallId: callId, name, arguments: args, agent, signal: new AbortController().signal },
      result)
    sessionEvent('tool/result', {
      turn, step,
      message: {
        role: 'tool', id: `m-${callId}`, toolCallId: callId, source: { kind: 'tool', callId },
        isError: result.isError === true, content: result.content,
      },
      ...(result.error?.info ? { error: result.error.info } : {}),
    })
    return { callId }
  }

  async function callTool(name, args = {}, target = agent) {
    const definition = definitions.get(name)
    if (!definition) throw new Error(`tool definition not found: ${name}`)
    return definition.execute(args, {
      callId: `direct-${crypto.randomBytes(4).toString('hex')}`,
      name,
      arguments: args,
      agent: target,
      signal: new AbortController().signal,
      deferContext() {},
      concludeTurn() {},
    })
  }

  async function turnStopping() {
    await emit('agent/turn-stopping', { agent, turn, signal: new AbortController().signal })
  }

  async function endTurn() {
    sessionEvent('turn/end', { turn, reason: { kind: 'completed' } })
    await new Promise((resolve) => setImmediate(resolve))
  }

  async function changeTools(nextVisible) {
    visible.clear()
    for (const name of nextVisible) {
      visible.add(name)
      if (!registrations.has(name)) registrations.set(name, { name, description: `fake ${name}`, parameters: {} })
    }
    await emit('tools/change')
  }

  function service() {
    return services.get('executionGrounding') ?? null
  }

  async function flush() {
    if (service()?.flush) await service().flush()
  }

  function dispose() {
    for (const cleanup of cleanups.splice(0)) {
      try { cleanup() } catch {}
    }
  }

  return {
    root, ctx, agent, session, tools, visible, registrations, definitions, steered, logs,
    startTurn, assistant, execute, callTool, turnStopping, endTurn, changeTools, service, flush, dispose, sessionEvent,
    get turn() { return turn },
    emit,
  }
}
