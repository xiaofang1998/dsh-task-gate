import crypto from 'node:crypto'
import { analyzeToolResult, classifyTool, clipText, extractPaths, isTestCommand, patchFileOp, textOfContent } from './classify.js'
import { classifyIntent } from './claims.js'

const HASH_LENGTH = 24
const MAX_FACTS = 80
const MAX_FAULTS = 60
const MAX_READ_CHAIN = 20
const READ_FAMILIES = new Set(['read'])
const PROGRESS_FAMILIES = new Set(['write', 'shell', 'task', 'ptc', 'other'])

export function sha(value, length = HASH_LENGTH) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, length)
}

function stableValue(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => stableValue(item, depth + 1))
  const out = {}
  for (const key of Object.keys(value).sort()) {
    const item = value[key]
    if (item !== undefined) out[key] = stableValue(item, depth + 1)
  }
  return out
}

export function hashArguments(args) {
  try {
    return sha(JSON.stringify(stableValue(args ?? {})))
  } catch {
    return sha(String(args ?? ''))
  }
}

export function hashResult(value, contentText = '') {
  try {
    if (value !== undefined) return sha(JSON.stringify(stableValue(value)))
    return sha(String(contentText ?? ''))
  } catch {
    return sha(String(contentText ?? ''))
  }
}

export function hashToolset(names, mode = 'native', preset = null) {
  const sorted = [...new Set(names)].sort()
  return sha(JSON.stringify({ tools: sorted, mode, preset }))
}

function safeJson(value, fallback = null) {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string' || !value.trim()) return fallback
  try { return JSON.parse(value) } catch { return fallback }
}

// Session timestamps, relative to turn/start. Keep only elapsed times.
// The first recorded frame may be reasoning, well before visible output.
function observeTiming(state, stream) {
  if (!Array.isArray(stream)) return
  const metrics = state.metrics
  for (const part of stream) {
    if (metrics.firstTextMs != null && metrics.firstToolMs != null) break
    const stamp = part?.time ?? part?.time0
    if (!Number.isFinite(stamp) || stamp < state.turnStartMs) continue
    const elapsed = stamp - state.turnStartMs
    metrics.firstStreamMs ??= elapsed
    if (part.type === 'text-chunks' && part.texts?.some?.(s => typeof s === 'string' && s.trim())) metrics.firstTextMs ??= elapsed
    if (part.type === 'tool-call-chunks' || part.chunk?.blockType === 'tool-call') metrics.firstToolMs ??= elapsed
  }
}

function turnMetrics() {
  return { inputTokens: null, peakInputTokens: null, totalInputTokens: 0, window: null,
    firstStreamMs: null, firstTextMs: null, firstToolMs: null, firstWriteMs: null,
    attemptsNotCommitted: 0, providerRetries: 0, firstWriteStep: null, firstTestStep: null,
    resultChars: 0, readStepsBeforeWrite: 0, lastReadStep: null }
}

export function newExecutionState({ agent, session, root = null, visibleTools = [], preset = null, now = Date.now() }) {
  const names = [...new Set(visibleTools.filter((name) => typeof name === 'string' && name))]
  const mode = names.length === 1 && (names[0] === 'run_code' || names[0] === 'cua_run_code') ? 'ptc' : 'native'
  return {
    agent,
    session,
    sessionId: String(session?.id ?? agent?.id ?? ''),
    agentId: String(agent?.id ?? session?.id ?? ''),
    root,
    attachedAt: now,
    evidenceComplete: true,
    attachedMidTurn: false,
    overflowTurn: null,
    turn: 0,
    step: 0,
    turnOpen: false,
    metrics: turnMetrics(),
    turnStartMs: now,
    userText: '',
    userIntent: 'analysis',
    userSeq: null,
    lastAssistantText: '',
    lastAssistantTurn: 0,
    lastAssistantStep: 0,
    assistantSeq: null,
    assistantInterrupted: false,
    assistantToolCalls: 0,
    visibleTools: new Set(names),
    declaredTools: new Set(),
    ptcTools: new Set(),
    toolMode: mode,
    agentPreset: preset ?? null,
    toolsetHash: hashToolset(names, mode, preset ?? null),
    toolsVersion: 0,
    entries: [],
    callIndex: new Map(),
    nextEntryId: 1,
    hasToolCallThisTurn: false,
    evidenceVersion: 0,
    turnRecoveries: 0,
    recoveries: 0,
    injectedKeys: new Map(),
    anomalies: [],
    lastProgress: null,
    lastTest: null,
    lastModificationAt: 0,
    readChain: null,
    failureChain: null,
    faults: new Map(),
    verifiedFacts: [],
    verifiedDirty: false,
    persistPromise: Promise.resolve(),
    stats: { events: 0, toolResults: 0, detections: 0, recoveries: 0, skipped: 0, analyses: 0, totalAnalysisMs: 0, lastAnalysisMs: 0 },
    pendingRecoveryKey: null,
    lastRecovery: null,
    lastRecoveryOutcome: null,
  }
}

export function refreshVisibleTools(state, names) {
  const old = state.visibleTools
  const next = new Set(names.filter((name) => typeof name === 'string' && name))
  let changed = old.size !== next.size
  if (!changed) for (const name of next) if (!old.has(name)) { changed = true; break }
  if (changed) {
    state.visibleTools = next
    const nextMode = next.size === 1 && (next.has('run_code') || next.has('cua_run_code')) ? 'ptc' : 'native'
    const modeChanged = nextMode !== state.toolMode
    state.toolMode = nextMode
    state.declaredTools.clear()
    state.ptcTools.clear()
    state.toolsetHash = hashToolset([...next], state.toolMode, state.agentPreset)
    state.toolsVersion += 1
    state.evidenceVersion += 1
    state.injectedKeys.clear()
    for (const fault of state.faults.values()) {
      if (fault.stale) continue
      if (modeChanged) {
        fault.stale = true
        fault.staleReason = 'mode_changed'
      } else if (fault.env === 'run_code' || fault.env === 'cua_run_code') {
        if (!next.has(fault.env)) {
          fault.stale = true
          fault.staleReason = 'environment_changed'
        }
      } else if (old.has(fault.tool) !== next.has(fault.tool)) {
        fault.stale = true
        fault.staleReason = 'tool_visibility_changed'
      }
    }
  }
  return changed
}

export function setDeclaredTools(state, names) {
  const list = Array.isArray(names) ? names.filter((name) => typeof name === 'string' && name) : []
  const next = new Set(list)
  let changed = next.size !== state.declaredTools.size
  if (!changed) for (const name of next) if (!state.declaredTools.has(name)) { changed = true; break }
  if (!changed) return false
  const oldMode = state.toolMode
  const nextMode = next.size === 1 && (next.has('run_code') || next.has('cua_run_code')) ? 'ptc' : 'native'
  state.declaredTools = next
  state.toolMode = nextMode
  state.toolsetHash = hashToolset([...state.visibleTools, ...state.declaredTools], state.toolMode, state.agentPreset)
  if (oldMode !== nextMode) {
    state.ptcTools.clear()
    state.toolsVersion += 1
    state.evidenceVersion += 1
    state.injectedKeys.clear()
    for (const fault of state.faults.values()) {
      fault.stale = true
      fault.staleReason = 'mode_changed'
    }
  }
  return true
}

export function markEnvironmentStale(state, reason) {
  state.toolsVersion += 1
  state.evidenceVersion += 1
  state.injectedKeys.clear()
  for (const fault of state.faults.values()) {
    fault.stale = true
    fault.staleReason = reason
  }
}

export function setAgentPreset(state, preset, reason = 'preset_changed') {
  const next = typeof preset === 'string' && preset ? preset : null
  if (state.agentPreset === next) return false
  state.agentPreset = next
  state.toolsetHash = hashToolset([...state.visibleTools, ...state.declaredTools], state.toolMode, state.agentPreset)
  markEnvironmentStale(state, reason)
  return true
}

function addEntry(state, entry, maxEntries) {
  entry.id = state.nextEntryId++
  state.entries.push(entry)
  if (entry.callId) state.callIndex.set(entry.callId, entry)
  while (state.entries.length > maxEntries) {
    const removed = state.entries.shift()
    if (removed?.callId && state.callIndex.get(removed.callId) === removed) state.callIndex.delete(removed.callId)
    if (removed?.turn === state.turn) state.overflowTurn = state.turn
  }
  return entry
}

function ensureEntry(state, { callId, tool, parentCallId, rootCallId, env, args, seq, now, maxEntries, startedAt }) {
  let entry = callId ? state.callIndex.get(callId) : null
  if (entry) {
    if (tool && !entry.tool) entry.tool = tool
    if (parentCallId && !entry.parentCallId) entry.parentCallId = parentCallId
    if (rootCallId && !entry.rootCallId) entry.rootCallId = rootCallId
    return entry
  }
  const info = classifyTool(tool)
  const paths = extractPaths(args)
  entry = {
    id: 0,
    callId: callId ?? null,
    tool: tool ?? 'unknown',
    family: info.family,
    env: env ?? tool ?? 'unknown',
    rootTool: env ?? null,
    parentCallId: parentCallId ?? null,
    rootCallId: rootCallId ?? callId ?? null,
    phase: 'requested',
    status: 'pending',
    seq: seq ?? null,
    resultSeq: null,
    turn: state.turn,
    step: state.step,
    ts: now,
    startedAt: startedAt ?? now,
    settledAt: null,
    durationMs: null,
    argsHash: hashArguments(args),
    resultHash: null,
    paths,
    fileOp: info.family === 'read' ? 'read' : info.family === 'write' ? (patchFileOp(args) ?? 'modify') : null,
    test: isTestCommand(args?.command) ? { isTest: true, passed: null, passedCount: null, failedCount: null } : null,
    exitCode: null,
    errorCode: null,
    blocker: false,
    pruned: false,
    ptc: false,
    resultRecorded: false,
    repeatCount: null,
    failureRepeat: null,
    toolsVersion: state.toolsVersion,
  }
  addEntry(state, entry, maxEntries)
  return entry
}

function envForNested(state, rootCallId, fallback) {
  if (!rootCallId) return fallback
  const root = state.callIndex.get(rootCallId)
  if (root?.tool) return root.tool
  return fallback
}

function entryWasSettled(entry) {
  return entry.phase === 'settled' || entry.phase === 'result'
}

function updateChainsAndProgress(state, entry, now) {
  const track = (object, field = 'seq') => {
    if (entry.resultSeq === null && object) (entry.pendingRefs ??= []).push({ object, field })
  }
  const record = fact => track(addVerifiedFact(state, fact))
  // Count each step once, including batched PTC reads. Shell commands may
  // have side effects, so only explicit write tools set firstWriteStep.
  const metrics = state.metrics
  if (entry.turn === state.turn) {
    if (entry.test?.isTest) metrics.firstTestStep ??= entry.step
    if (entry.status === 'success' && entry.family === 'write' && metrics.firstWriteStep === null) {
      metrics.firstWriteStep = entry.step
      if (now >= state.turnStartMs) metrics.firstWriteMs = now - state.turnStartMs
    }
    if (entry.family === 'read' && metrics.firstWriteStep === null && metrics.lastReadStep !== entry.step) {
      metrics.readStepsBeforeWrite++
      metrics.lastReadStep = entry.step
    }
  }
  // The most recently settled verification wins, including failures and unknowns.
  if (entry.test?.isTest) {
    const status = entry.status === 'unknown' ? 'unknown'
      : entry.status === 'success' && entry.test.passed === true ? 'passed' : 'failed'
    state.lastTest = {
      status, at: now, tool: entry.tool, exitCode: entry.exitCode, seq: entry.resultSeq,
      turn: entry.turn, step: entry.step, invalidatedByWrite: false,
    }
    track(state.lastTest)
    record({
      kind: 'verification', tool: entry.tool, env: entry.env, status: status === 'passed' ? 'success' : status,
      exitCode: entry.exitCode, at: now, turn: entry.turn, step: entry.step, seq: entry.resultSeq,
    })
    if (status === 'unknown') return
  }
  if (entry.status === 'success') {
    state.failureChain = null
    if (entry.family === 'read' && !entry.tool.startsWith('memory_') && !entry.tool.startsWith('task_')) {
      const key = `${entry.env}|${entry.tool}|${entry.argsHash}|${entry.resultHash}`
      if (state.readChain && state.readChain.key === key && state.lastModificationAt <= state.readChain.lastAt) {
        state.readChain.count += 1
        state.readChain.lastAt = now
      } else {
        state.readChain = { key, count: 1, lastAt: now }
      }
      entry.repeatCount = state.readChain.count
      if (entry.repeatCount === 1) state.lastProgress = { at: now, turn: state.turn, step: state.step, kind: 'read', tool: entry.tool }
    } else {
      state.readChain = null
      if (PROGRESS_FAMILIES.has(entry.family) || entry.test?.isTest) {
        state.lastProgress = { at: now, turn: state.turn, step: state.step, kind: entry.test?.isTest ? 'verification' : entry.fileOp ?? 'tool', tool: entry.tool, paths: entry.paths.slice(0, 4) }
      }
    }
    if (entry.family === 'write') {
      state.lastModificationAt = now
      if (state.lastTest) state.lastTest.invalidatedByWrite = true
      for (const fact of state.verifiedFacts) {
        if (fact.kind === 'verification' && !fact.invalidatedByWrite) fact.invalidatedByWrite = true
      }
      record({
        kind: 'file_modified', tool: entry.tool, env: entry.env, status: 'success',
        paths: entry.paths.slice(0, 8), at: now, turn: state.turn, step: state.step, seq: entry.resultSeq,
      })
    } else if (entry.tool === 'task_complete') {
      record({
        kind: 'task_completed', tool: entry.tool,
        env: entry.env, status: 'success', at: now, turn: state.turn, step: state.step, seq: entry.resultSeq,
      })
    }
    const faultKey = `${entry.env}\u0000${entry.tool}`
    const fault = state.faults.get(faultKey)
    if (fault && !fault.resolved) {
      fault.resolved = true
      fault.resolvedAt = now
      for (const fact of state.verifiedFacts) {
        if (fact.kind === 'tool_failure' && fact.env === entry.env && fact.tool === entry.tool && !fact.resolvedAt) {
          fact.resolvedAt = now
          fact.resolvedSeq = entry.resultSeq
          track(fact, 'resolvedSeq')
        }
      }
    }
  } else {
    state.readChain = null
    const key = `${entry.env}|${entry.tool}|${entry.argsHash}|${entry.status}|${entry.errorCode ?? ''}`
    if (state.failureChain && state.failureChain.key === key) {
      state.failureChain.count += 1
      state.failureChain.lastAt = now
    } else {
      state.failureChain = { key, count: 1, lastAt: now }
    }
    entry.failureRepeat = state.failureChain.count
    const faultKey = `${entry.env}\u0000${entry.tool}`
    if (state.faults.size >= MAX_FAULTS && !state.faults.has(faultKey)) {
      const oldest = state.faults.keys().next().value
      if (oldest !== undefined) state.faults.delete(oldest)
    }
    state.faults.set(faultKey, {
      tool: entry.tool, env: entry.env, status: entry.status, errorCode: entry.errorCode,
      at: now, turn: state.turn, seq: entry.resultSeq, stale: false, resolved: false,
    })
    track(state.faults.get(faultKey))
    record({
      kind: 'tool_failure', tool: entry.tool, env: entry.env, status: entry.status,
      errorCode: entry.errorCode, at: now, turn: state.turn, step: state.step, seq: entry.resultSeq,
    })
  }
}

export function addVerifiedFact(state, fact, maxFacts = MAX_FACTS) {
  if (!fact || !fact.kind) return
  const clean = { ...fact }
  if (Array.isArray(clean.paths)) clean.paths = clean.paths.filter((item) => typeof item === 'string').slice(0, 8).map((item) => clipText(item, 180))
  clean.at = Number.isFinite(clean.at) ? clean.at : Date.now()
  state.verifiedFacts.push(clean)
  while (state.verifiedFacts.length > maxFacts) state.verifiedFacts.shift()
  state.verifiedDirty = true
  return clean
}

// The live callback often precedes session serialization. Retain references only
// to the compact facts for this call until its authoritative result seq arrives.
function bindResult(state, entry, seq) {
  entry.resultRecorded = true
  if (!Number.isInteger(seq) || entry.resultSeq !== null) return
  entry.resultSeq = seq
  for (const ref of entry.pendingRefs ?? []) ref.object[ref.field] = seq
  entry.pendingRefs = null
  state.verifiedDirty = true
}

function finalizeEntry(state, entry, input, { maxEntries, now }) {
  const wasSettled = entryWasSettled(entry)
  const analysis = analyzeToolResult(input)
  const resultSeq = input.seq ?? entry.resultSeq ?? null
  const duration = Number.isFinite(entry.startedAt) ? Math.max(0, now - entry.startedAt) : null
  if (input.args && typeof input.args === 'object') {
    entry.paths = [...new Set([...entry.paths, ...extractPaths(input.args)])].slice(0, 16)
    entry.argsHash = hashArguments(input.args)
    entry.test = isTestCommand(input.args.command) ? { isTest: true, passed: null, passedCount: null, failedCount: null } : entry.test
    if (entry.family === 'write') entry.fileOp = patchFileOp(input.args) ?? entry.fileOp ?? 'modify'
  }
  entry.tool = input.name ?? entry.tool
  entry.family = classifyTool(entry.tool).family
  entry.phase = 'settled'
  entry.status = analysis.status
  entry.exitCode = analysis.exitCode ?? entry.exitCode
  entry.errorCode = analysis.errorCode ?? entry.errorCode
  entry.blocker = analysis.blocker
  entry.pruned = entry.pruned || analysis.pruned
  entry.test = analysis.test ?? entry.test
  entry.resultHash = input.resultHash ?? hashResult(input.result?.value, input.text)
  entry.resultSeq = resultSeq
  entry.resultRecorded = input.resultRecorded === true || entry.resultRecorded
  if (entry.settledAt === null) entry.settledAt = now
  if (duration !== null) entry.durationMs = duration
  if (!wasSettled) {
    state.evidenceVersion += 1
    state.stats.toolResults += 1
    entry.resultOrder = state.stats.toolResults
    state.hasToolCallThisTurn = true
    if (entry.ptc && entry.status === 'success') state.ptcTools.add(entry.tool)
    updateChainsAndProgress(state, entry, now)
  }
  return entry
}

export function observeToolResult(state, exec, result, { maxEntries = 200, now = Date.now() } = {}) {
  if (!state || !exec) return null
  const nested = exec.parent !== undefined && exec.parent !== null
  const rootTool = nested ? envForNested(state, exec.rootCallId, 'nested') : exec.name
  const env = nested ? rootTool : exec.name
  const entry = ensureEntry(state, {
    callId: exec.callId,
    tool: exec.name,
    parentCallId: nested ? exec.rootCallId : null,
    rootCallId: exec.rootCallId ?? exec.callId,
    env,
    args: exec.arguments,
    seq: null,
    now,
    maxEntries,
    startedAt: now,
  })
  entry.ptc = entry.ptc || nested
  entry.rootTool = env
  entry.parentCallId = nested ? exec.rootCallId : entry.parentCallId
  const text = textOfContent(result?.content)
  return finalizeEntry(state, entry, {
    name: exec.name,
    args: exec.arguments,
    result,
    text,
    resultHash: hashResult(result?.value, text),
    seq: null,
    resultRecorded: false,
  }, { maxEntries, now })
}

export function observeSessionEvent(state, event, { maxEntries = 200, now = Date.now() } = {}) {
  if (!state || !event) return
  state.stats.events += 1
  const data = event.data ?? {}
  switch (event.type) {
    case 'turn/start': {
      state.turn = Number.isInteger(data.turn) ? data.turn : state.turn + 1
      state.step = 0
      state.turnOpen = true
      state.metrics = turnMetrics()
      state.turnStartMs = Number.isFinite(event.time) ? event.time : now
      state.turnRecoveries = 0
      state.pendingRecoveryKey = null
      state.hasToolCallThisTurn = false
      state.userText = ''
      state.userIntent = 'analysis'
      state.userSeq = null
      state.lastAssistantText = ''
      state.lastAssistantTurn = state.turn
      state.lastAssistantStep = 0
      state.assistantSeq = null
      state.assistantInterrupted = false
      state.assistantToolCalls = 0
      state.readChain = null
      state.failureChain = null
      if (state.attachedMidTurn) {
        state.attachedMidTurn = false
        state.evidenceComplete = true
      }
      if (state.overflowTurn !== state.turn) state.overflowTurn = null
      break
    }
    case 'turn/end': {
      state.turnOpen = false
      state.pendingRecoveryKey = null
      break
    }
    case 'step/start': {
      state.step = Number.isInteger(data.step) ? data.step : state.step
      break
    }
    case 'user/message': {
      if (data.role === 'user' && data.source?.kind === 'user') {
        const text = (Array.isArray(data.content) ? data.content : [])
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
        state.userText = text.length > 4000 ? clipText(text, 2000) + text.slice(-2000) : text
        state.userIntent = classifyIntent(state.userText)
        state.userSeq = event.seq ?? null
        state.evidenceVersion += 1
      }
      break
    }
    case 'request/context':
      if (Number.isFinite(data.contextWindow)) state.metrics.window = data.contextWindow
      break
    case 'assistant/attempt':
      state.metrics.attemptsNotCommitted++
      break
    case 'llm/retry':
      state.metrics.providerRetries++
      break
    case 'assistant/message': {
      observeTiming(state, data.stream)
      const u = data.usage
      if (Number.isFinite(u?.inputTokens)) {
        const input = u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
        state.metrics.inputTokens = input
        state.metrics.peakInputTokens = Math.max(state.metrics.peakInputTokens ?? 0, input)
        state.metrics.totalInputTokens += input
      }
      const message = data.message ?? {}
      const text = (Array.isArray(message.content) ? message.content : [])
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
      state.lastAssistantText = clipText(text, 6000)
      state.lastAssistantTurn = Number.isInteger(data.turn) ? data.turn : state.turn
      state.lastAssistantStep = Number.isInteger(data.step) ? data.step : state.step
      state.assistantSeq = event.seq ?? null
      state.assistantInterrupted = data.interrupted === true
      state.assistantToolCalls = Array.isArray(message.content)
        ? message.content.filter((block) => block?.type === 'tool-call').length
        : 0
      if (state.assistantToolCalls > 0) state.hasToolCallThisTurn = true
      break
    }
    case 'request/header': {
      if (!Array.isArray(data.header?.tools)) break
      const names = data.header.tools.map((tool) => tool?.name)
      setDeclaredTools(state, names)
      break
    }
    case 'agent-preset/selected': {
      setAgentPreset(state, data.agentPreset ?? data.preset ?? state.session?.header?.agentPreset, 'preset_changed')
      break
    }
    case 'tool/call': {
      const args = safeJson(data.arguments, {})
      const info = classifyTool(data.name)
      const entry = ensureEntry(state, {
        callId: data.callId,
        tool: data.name,
        env: data.name,
        args,
        seq: event.seq ?? null,
        now,
        maxEntries,
        startedAt: Number.isFinite(event.time) ? event.time : now,
      })
      entry.turn = Number.isInteger(data.turn) ? data.turn : state.turn
      entry.step = Number.isInteger(data.step) ? data.step : state.step
      entry.phase = 'requested'
      entry.family = info.family
      entry.rootTool = data.name
      entry.paths = extractPaths(args)
      entry.argsHash = hashArguments(args)
      entry.fileOp = info.family === 'read' ? 'read' : info.family === 'write' ? (patchFileOp(args) ?? 'modify') : null
      state.hasToolCallThisTurn = true
      state.evidenceVersion += 1
      break
    }
    case 'tool/ptc-dispatch-start': {
      const args = data.arguments && typeof data.arguments === 'object' ? data.arguments : {}
      const root = envForNested(state, data.rootCallId, envForNested(state, data.parentCallId, 'nested'))
      const entry = ensureEntry(state, {
        callId: data.subCallId,
        tool: data.name,
        parentCallId: data.parentCallId,
        rootCallId: data.rootCallId,
        env: root,
        args,
        seq: event.seq ?? null,
        now,
        maxEntries,
        startedAt: Number.isFinite(event.time) ? event.time : now,
      })
      entry.ptc = true
      entry.rootTool = root
      entry.phase = 'requested'
      state.hasToolCallThisTurn = true
      state.evidenceVersion += 1
      break
    }
    case 'tool/ptc-dispatch': {
      const args = data.arguments && typeof data.arguments === 'object' ? data.arguments : {}
      const root = envForNested(state, data.rootCallId, envForNested(state, data.parentCallId, 'nested'))
      const entry = ensureEntry(state, {
        callId: data.subCallId,
        tool: data.name,
        parentCallId: data.parentCallId,
        rootCallId: data.rootCallId,
        env: root,
        args,
        seq: event.seq ?? null,
        now,
        maxEntries,
        startedAt: Number.isFinite(event.time) ? event.time : now,
      })
      entry.ptc = true
      entry.rootTool = root
      if (!entryWasSettled(entry)) {
        finalizeEntry(state, entry, {
          name: data.name,
          args,
          event: { isError: data.isError === true, error: data.error, content: data.content },
          text: textOfContent(data.content),
          seq: event.seq ?? null,
          resultHash: hashResult(undefined, textOfContent(data.content)),
          resultRecorded: true,
        }, { maxEntries, now })
      } else {
        bindResult(state, entry, event.seq)
        entry.pruned = entry.pruned || /\[tool_budget:\s*result pruned|recover with tool_budget_restore/i.test(JSON.stringify(data.content ?? []))
      }
      break
    }
    case 'tool/result': {
      if (Array.isArray(data.message?.content)) {
        for (const block of data.message.content) {
          if (block?.type === 'text' && typeof block.text === 'string') state.metrics.resultChars += block.text.length
        }
      }
      const message = data.message ?? {}
      const callId = message.toolCallId ?? message.source?.callId ?? data.callId ?? null
      let entry = callId ? state.callIndex.get(callId) : null
      if (!entry) {
        entry = ensureEntry(state, {
          callId,
          tool: message.source?.kind === 'tool' ? 'tool' : 'unknown',
          env: 'unknown',
          args: {},
          seq: event.seq ?? null,
          now,
          maxEntries,
          startedAt: now,
        })
      }
      if (!entryWasSettled(entry)) {
        finalizeEntry(state, entry, {
          name: entry.tool,
          args: null,
          testCommand: entry.test?.isTest,
          event: { isError: message.isError === true, error: data.error, content: message.content },
          text: textOfContent(message.content),
          seq: event.seq ?? null,
          resultHash: hashResult(undefined, textOfContent(message.content)),
          resultRecorded: true,
        }, { maxEntries, now })
      } else {
        bindResult(state, entry, event.seq)
      }
      break
    }
    default:
      break
  }
}

export function currentTurnEntries(state, predicate = null) {
  const out = state.entries.filter((entry) => entry.turn === state.turn)
  return predicate ? out.filter(predicate) : out
}

export function settledCurrentEntries(state) {
  return currentTurnEntries(state, (entry) => entryWasSettled(entry))
}

export function toolFailureEntries(state) {
  return settledCurrentEntries(state).filter((entry) => !['success', 'unknown'].includes(entry.status))
}

export function successfulEntries(state) {
  return settledCurrentEntries(state).filter((entry) => entry.status === 'success')
}

export function isSettled(entry) {
  return entryWasSettled(entry)
}

export function isEntryStale(state, entry) {
  return entry.toolsVersion !== state.toolsVersion
}

export function snapshotState(state, { limit = 20 } = {}) {
  if (!state) return null
  return {
    sessionId: state.sessionId,
    agentId: state.agentId,
    turn: state.turn,
    step: state.step,
    toolMode: state.toolMode,
    agentPreset: state.agentPreset,
    visibleTools: [...state.visibleTools].sort(),
    declaredTools: [...state.declaredTools].sort(),
    ptcTools: [...state.ptcTools].sort(),
    toolsetHash: state.toolsetHash,
    evidenceComplete: state.evidenceComplete && state.overflowTurn !== state.turn,
    metrics: { ...state.metrics },
    lastProgress: state.lastProgress,
    lastTest: state.lastTest,
    recent: state.entries.slice(-Math.max(0, limit)).map((entry) => ({
      callId: entry.callId, tool: entry.tool, family: entry.family, env: entry.env,
      phase: entry.phase, status: entry.status, exitCode: entry.exitCode, errorCode: entry.errorCode,
      durationMs: entry.durationMs, fileOp: entry.fileOp, test: entry.test, pruned: entry.pruned, blocker: entry.blocker,
      ptc: entry.ptc, paths: entry.paths.slice(0, 4), turn: entry.turn, step: entry.step,
      repeatCount: entry.repeatCount, failureRepeat: entry.failureRepeat,
    })),
    verifiedFacts: state.verifiedFacts.slice(-limit).map((fact) => ({ ...fact, paths: fact.paths ? [...fact.paths] : undefined })),
    recoveries: state.recoveries,
    lastRecovery: state.lastRecovery,
    lastRecoveryOutcome: state.lastRecoveryOutcome,
    anomalies: state.anomalies.slice(-limit),
    stats: { ...state.stats },
  }
}
