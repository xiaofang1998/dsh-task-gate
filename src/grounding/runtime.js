import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { sessionRoot } from '../pathing.js'
import { clipText, classifyTool } from './classify.js'
import { detectLanguage } from './claims.js'
import { analyzeTurn, buildFeedback } from './detector.js'
import {
  newExecutionState, observeSessionEvent, observeToolResult, refreshVisibleTools,
  setAgentPreset, snapshotState, settledCurrentEntries,
} from './ledger.js'
import {
  applyLoadedGroundingState, incrementTaskRecoveryCount, loadGroundingState,
  persistGroundingState, readTaskRecoveryCount,
} from './store.js'

function toolNamesFrom(list) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.map((definition) => definition?.name).filter((name) => typeof name === 'string' && name))]
}

function collectVisibleTools(agent, ctx) {
  const names = []
  try { names.push(...toolNamesFrom(agent?.ctx?.tools?.getAll?.(agent))) } catch {}
  try { names.push(...toolNamesFrom(ctx.tools?.getAll?.(agent))) } catch {}
  return [...new Set(names)]
}

function collectPreset(agent, ctx) {
  const fromHeader = agent?.session?.header?.agentPreset
  if (typeof fromHeader === 'string' && fromHeader) return fromHeader
  try {
    const presets = ctx.get('agentPresets', false)
    const selected = presets?.presetForSession?.(agent.session)
    return typeof selected === 'string' && selected ? selected : null
  } catch {
    return null
  }
}

function registrationFor(agent, ctx, name) {
  const attempts = [
    () => agent?.ctx?.tools?.getRegistration?.(name, agent),
    () => agent?.ctx?.tools?.getRegistration?.(name),
    () => ctx.tools?.getRegistration?.(name, agent),
    () => ctx.tools?.getRegistration?.(name),
  ]
  for (const attempt of attempts) {
    try {
      const found = attempt()
      if (found) return found
    } catch {}
  }
  return undefined
}

export function createGroundingRuntime({ ctx, config, taskApi }) {
  const gc = config.execution_grounding
  const statesByAgent = new WeakMap()
  const statesBySession = new Map()
  const disposers = []
  let attached = false
  let disposed = false
  let refreshing = false
  let refreshAgain = false

  const warn = (message) => {
    try { ctx.logger?.warn?.(`task-gate execution-grounding: ${message}`) } catch {}
  }
  const info = (message) => {
    if (!gc.log_stats) return
    try {
      if (typeof ctx.logger?.info === 'function') ctx.logger.info(`task-gate execution-grounding: ${message}`)
      else ctx.logger?.warn?.(`task-gate execution-grounding: ${message}`)
    } catch {}
  }

  function lookupState(session) {
    if (!session) return null
    const id = String(session.id ?? session.header?.id ?? '')
    return statesBySession.get(id) ?? null
  }

  function resolveRoot(session) {
    try { return sessionRoot(session, ctx).root } catch { return null }
  }

  function ensureState(agent, { complete = false } = {}) {
    if (!agent || disposed) return null
    const existing = statesByAgent.get(agent)
    if (existing) return existing
    const session = agent.session
    const sessionId = String(session?.id ?? agent.id ?? '')
    if (!sessionId) return null
    const root = resolveRoot(session)
    const visibleTools = collectVisibleTools(agent, ctx)
    const preset = collectPreset(agent, ctx)
    const state = newExecutionState({ agent, session, root, visibleTools, preset, now: Date.now() })
    state.evidenceComplete = complete
    state.attachedMidTurn = !complete
    if (gc.persist_verified_facts && root) {
      applyLoadedGroundingState(state, loadGroundingState(root, sessionId))
    }
    statesByAgent.set(agent, state)
    statesBySession.set(sessionId, state)
    return state
  }

  function schedulePersist(state) {
    if (!gc.persist_verified_facts || !state?.root || !state.sessionId) return
    if (!state.verifiedDirty) return
    state.verifiedDirty = false
    try {
      void persistGroundingState(state).catch((error) => {
        state.verifiedDirty = true
        warn(`persist failed: ${error?.message ?? error}`)
      })
    } catch (error) {
      state.verifiedDirty = true
      warn(`persist failed: ${error?.message ?? error}`)
    }
  }

  function recordDiagnostic(state, diagnostic) {
    if (!gc.diagnostics) return
    state.anomalies.push({ at: Date.now(), turn: state.turn, ...diagnostic })
    while (state.anomalies.length > 20) state.anomalies.shift()
  }

  function resolveTool(state, name, family) {
    if (name) {
      if (state.visibleTools.has(name) || state.declaredTools.has(name)) {
        return { name, available: true, visible: true, hidden: false, program: false, via: 'visible' }
      }
      if (state.ptcTools.has(name)) {
        return { name, available: true, visible: false, hidden: false, program: state.toolMode === 'ptc', via: 'program' }
      }
      if (registrationFor(state.agent, ctx, name)) {
        if (state.toolMode === 'ptc') {
          return { name, available: true, visible: false, hidden: false, program: true, via: 'program' }
        }
        return {
          name, available: true, visible: false, hidden: true, program: false, via: 'hidden',
          promoteTool: state.visibleTools.has('tool_budget') ? 'tool_budget' : null,
        }
      }
      return { name, available: false, visible: false, hidden: false, program: false, via: null }
    }
    if (family) {
      const candidates = [...new Set([...state.visibleTools, ...state.declaredTools])]
        .filter((candidate) => classifyTool(candidate).family === family)
      if (candidates.length > 0) {
        return { name: candidates[0], available: true, visible: true, hidden: false, program: false, via: 'visible' }
      }
      const fallback = family === 'read' ? ['read', 'read_file']
        : family === 'write' ? ['write', 'edit', 'apply_patch']
          : family === 'shell' ? ['pwsh', 'bash']
            : []
      for (const candidate of fallback) {
        const capability = resolveTool(state, candidate, null)
        if (capability?.available) return capability
      }
    }
    return null
  }

  function fileChangedSince(state, paths, sinceMs) {
    if (!Array.isArray(paths) || paths.length === 0) return false
    const cwd = state.root ?? state.session?.header?.cwd
    if (!cwd) return false
    for (const value of paths) {
      try {
        const file = path.isAbsolute(value) ? value : path.resolve(cwd, value)
        const rel = path.relative(cwd, file)
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue
        if (rel.replace(/\\/g, '/').startsWith('.dsh/tasks/')) continue
        const stat = fs.statSync(file)
        if (stat.isFile() && stat.mtimeMs > sinceMs) return true
      } catch {}
    }
    return false
  }

  function getTaskFor(state) {
    try {
      const bound = taskApi?.currentTask?.(state.session, ctx)
      if (!bound) return null
      const freshness = taskApi?.computeFreshness?.(bound.task, bound.root, config, { strict: true }) ?? null
      return { task: bound.task, root: bound.root, freshness }
    } catch {
      return null
    }
  }

  async function onTurnStopping(payload) {
    if (disposed || !gc.enabled || gc.recovery_mode === 'off') return
    const agent = payload?.agent
    if (!agent) return
    const state = statesByAgent.get(agent)
    if (!state) return
    const startedAt = Date.now()
    const now = startedAt
    try {
      if (Number.isInteger(payload.turn)) state.turn = payload.turn
      if (!state.evidenceComplete || state.overflowTurn === state.turn) {
        recordDiagnostic(state, {
          type: 'insufficient_evidence', subtype: 'incomplete', action: 'skipped',
          reason: state.overflowTurn === state.turn ? 'ledger_overflow' : 'attached_mid_turn',
        })
        schedulePersist(state)
        return
      }
      const priorRecovery = state.pendingRecoveryKey
      const anomalies = analyzeTurn(state, {
        config: gc,
        resolveTool,
        getTask: () => getTaskFor(state),
        fileChangedSince: (paths, since) => fileChangedSince(state, paths, since),
      })
      state.stats.analyses += 1
      if (priorRecovery) {
        // A changed reply alone says nothing about tool execution or acceptance.
        const marker = state.lastRecovery
        const freshResults = settledCurrentEntries(state).filter(entry => entry.id >= marker.nextEntryId)
        const executionResumed = freshResults.some(entry => entry.status === 'success')
        const completed = freshResults.some(entry => entry.tool === 'task_complete' && entry.status === 'success')
        const bound = completed ? getTaskFor(state) : null
        const taskCompleted = Boolean(bound && bound.task.phase === 'done' &&
          (!marker.taskId || marker.taskId === bound.task.id) && bound.freshness?.valid === true)
        const changed = state.assistantSeq !== marker.assistantSeq && !state.assistantInterrupted &&
          state.userSeq === marker.userSeq && Boolean(state.lastAssistantText.trim())
        const outcome = !changed || anomalies.length ? 'unresolved'
          : taskCompleted ? 'task_completed'
            : executionResumed ? 'execution_resumed' : 'claim_not_repeated'
        state.lastRecoveryOutcome = {
          at: now, turn: state.turn, key: priorRecovery, outcome,
          executionResumed, taskCompleted, resultCount: freshResults.length,
        }
        state.pendingRecoveryKey = null
      }
      if (anomalies.length === 0) {
        schedulePersist(state)
        info(`turn ${state.turn}: no anomaly`)
        return
      }
      const fresh = anomalies.filter((anomaly) => state.injectedKeys.get(anomaly.key)?.version !== state.evidenceVersion)
      if (fresh.length === 0) {
        state.stats.skipped += 1
        recordDiagnostic(state, { ...anomalies[0], action: 'suppressed_same_anomaly' })
        schedulePersist(state)
        return
      }
      const anomaly = fresh[0]
      state.stats.detections += 1
      if (gc.recovery_mode === 'observe' || ['intent_without_action', 'repeated_failure'].includes(anomaly.subtype)) {
        recordDiagnostic(state, { ...anomaly, action: 'observed' })
        schedulePersist(state)
        info(`turn ${state.turn}: observed ${anomaly.type}/${anomaly.subtype}`)
        return
      }
      const canSteer = typeof agent.steer === 'function'
      if (!canSteer) {
        recordDiagnostic(state, { ...anomaly, action: 'unsupported_runtime' })
        schedulePersist(state)
        return
      }
      if (payload.signal?.aborted) return
      if (state.turnRecoveries >= gc.max_recoveries_per_turn) {
        state.stats.skipped += 1
        recordDiagnostic(state, { ...anomaly, action: 'turn_limit_reached' })
        schedulePersist(state)
        return
      }
      const taskInfo = getTaskFor(state)
      const taskId = taskInfo?.task?.id ?? null
      if (taskId && readTaskRecoveryCount(state.root, taskId) >= gc.max_recoveries_per_task) {
        state.stats.skipped += 1
        recordDiagnostic(state, { ...anomaly, action: 'task_limit_reached', taskId })
        schedulePersist(state)
        return
      }
      if (!taskId && state.recoveries >= gc.max_recoveries_per_task) {
        state.stats.skipped += 1
        recordDiagnostic(state, { ...anomaly, action: 'session_limit_reached' })
        schedulePersist(state)
        return
      }
      const language = detectLanguage(`${state.lastAssistantText ?? ''} ${state.userText ?? ''}`, 'zh')
      const feedback = buildFeedback(anomaly, state, gc, { language })
      if (!feedback) return
      const message = {
        id: crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: feedback }],
        source: { kind: 'execution-grounding', form: 'notice', summary: clipText(`grounding ${anomaly.type}/${anomaly.subtype}`, 120) },
      }
      agent.steer(message)
      state.turnRecoveries += 1
      state.recoveries += 1
      state.stats.recoveries += 1
      state.injectedKeys.set(anomaly.key, { version: state.evidenceVersion, at: now })
      while (state.injectedKeys.size > 40) state.injectedKeys.delete(state.injectedKeys.keys().next().value)
      state.lastRecovery = {
        at: now, turn: state.turn, type: anomaly.type, subtype: anomaly.subtype, key: anomaly.key,
        feedbackChars: [...feedback].length, taskId,
        nextEntryId: state.nextEntryId, assistantSeq: state.assistantSeq, userSeq: state.userSeq,
      }
      state.pendingRecoveryKey = anomaly.key
      state.lastRecoveryOutcome = null
      if (taskId) incrementTaskRecoveryCount(state.root, taskId)
      state.verifiedDirty = true
      schedulePersist(state)
      recordDiagnostic(state, {
        ...anomaly, action: 'steered', feedbackChars: [...feedback].length, taskId,
      })
      info(`turn ${state.turn}: steered once for ${anomaly.type}/${anomaly.subtype} (${[...feedback].length} chars)`)
    } catch (error) {
      warn(`turn-stopping analysis failed: ${error?.message ?? error}`)
    } finally {
      const elapsed = Math.max(0, Date.now() - startedAt)
      state.stats.lastAnalysisMs = elapsed
      state.stats.totalAnalysisMs += elapsed
    }
  }

  function refreshAll() {
    if (disposed || refreshing) {
      refreshAgain = true
      return
    }
    refreshing = true
    try {
      for (let pass = 0; pass < 2; pass++) {
        refreshAgain = false
        for (const state of statesBySession.values()) {
          try {
            const names = collectVisibleTools(state.agent, ctx)
            refreshVisibleTools(state, names)
          } catch (error) {
            warn(`tool refresh failed: ${error?.message ?? error}`)
          }
        }
        if (!refreshAgain) break
      }
    } finally {
      refreshing = false
    }
  }

  function attach() {
    if (attached || disposed || !gc.enabled) return
    attached = true
    const on = (event, handler) => {
      try {
        const off = ctx.on(event, handler, { global: true })
        if (typeof off === 'function') disposers.push(off)
      } catch (error) {
        warn(`listener ${event} unavailable: ${error?.message ?? error}`)
      }
    }
    on('agent/created', (payload) => {
      try { ensureState(payload?.agent, { complete: true }) } catch (error) { warn(`agent attach failed: ${error?.message ?? error}`) }
    })
    on('agent/disposed', (payload) => {
      try {
        const agent = payload?.agent
        const state = agent ? statesByAgent.get(agent) : null
        if (!state) return
        schedulePersist(state)
        if (statesBySession.get(state.sessionId) === state) statesBySession.delete(state.sessionId)
        statesByAgent.delete(agent)
      } catch (error) {
        warn(`agent detach failed: ${error?.message ?? error}`)
      }
    })
    // Only stage and counters are retained. No deltas enter the session,
    // memory store, prompt, logger or recovery policy through this observer.
    on('agent/assistant-stream', ({agent,frame}) => {
      const state = statesByAgent.get(agent)
      if (!state?.turnOpen || !frame || disposed) return
      if (frame.type === 'start') {
        state.live = { attempt:frame.attemptId, started:Date.now(), last:null, phase:'waiting', frames:0 }
        return
      }
      const live = state.live
      if (!live || live.attempt !== frame.attemptId) return
      if (frame.type === 'end') { state.live = null; return }
      const c = frame.chunk
      if (!c) return
      live.frames++
      live.last = Date.now()
      const kind = c.blockType ?? c.block?.type ?? c.type
      if (kind === 'reasoning' || kind === 'reasoning-delta') live.phase = 'reasoning'
      else if (kind === 'tool-call' || kind === 'tool-call-delta') live.phase = 'tool-call'
      else if (kind === 'text' || kind === 'text-delta') live.phase = 'text'
      else if (live.phase === 'waiting') live.phase = 'stream'
    })
    on('session/event', (session, event) => {
      try {
        const state = lookupState(session)
        if (!state) return
        if (event?.type === 'turn/start' || event?.type === 'turn/end' || event?.type === 'step/start') state.live = null
        observeSessionEvent(state, event, { maxEntries: gc.max_ledger_entries, now: Date.now() })
        if (event?.type === 'agent-preset/selected') {
          setAgentPreset(state, event.data?.agentPreset ?? event.data?.preset ?? session?.header?.agentPreset, 'preset_changed')
        }
        if (event?.type === 'turn/end') schedulePersist(state)
      } catch (error) {
        warn(`session event failed: ${error?.message ?? error}`)
      }
    })
    on('tools/result', (exec, result) => {
      try {
        if (!exec?.agent || disposed) return
        const state = statesByAgent.get(exec.agent) ?? ensureState(exec.agent, { complete: false })
        if (!state) return
        observeToolResult(state, exec, result, { maxEntries: gc.max_ledger_entries, now: Date.now() })
      } catch (error) {
        warn(`tool result failed: ${error?.message ?? error}`)
      }
    })
    on('tools/change', () => { refreshAll() })
    on('agent-preset/selected', (sessionId, agentPreset) => {
      try {
        const state = statesBySession.get(String(sessionId))
        if (state) setAgentPreset(state, agentPreset, 'preset_changed')
      } catch (error) {
        warn(`preset change failed: ${error?.message ?? error}`)
      }
    })
    on('agent/turn-stopping', (payload) => onTurnStopping(payload))
    try {
      const live = ctx.get('agents', false)?.list?.() ?? []
      for (const agent of live) ensureState(agent, { complete: false })
    } catch {}
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const state of statesBySession.values()) {
      try { schedulePersist(state) } catch {}
    }
    for (const off of disposers.splice(0)) {
      try { off() } catch {}
    }
    statesBySession.clear()
  }

  function flush() {
    const pending = []
    for (const state of statesBySession.values()) {
      schedulePersist(state)
      pending.push(state.persistPromise)
    }
    return Promise.allSettled(pending)
  }

  const service = {
    version: 1,
    snapshot(session, options = {}) {
      const state = lookupState(session)
      if (!state) return null
      const limit = Number.isInteger(options.limit) ? Math.min(Math.max(options.limit, 1), 100) : 20
      return {
        ...snapshotState(state, { limit }),
        live: liveActivity(state),
        capabilities: {
          autoRecovery: typeof state.agent?.steer === 'function',
          hook: 'agent/turn-stopping',
          delivery: 'agent.steer',
        },
      }
    },
    factsFor(session, options = {}) {
      const state = lookupState(session)
      if (!state) return []
      const limit = Number.isInteger(options.limit) ? Math.min(Math.max(options.limit, 1), 200) : 50
      return state.verifiedFacts.slice(-limit).map((fact) => ({
        ...fact,
        ...(Array.isArray(fact.paths) ? { paths: [...fact.paths] } : {}),
      }))
    },
    diagnostics(session) {
      const state = lookupState(session)
      if (!state) return null
      return {
        sessionId: state.sessionId,
        turn: state.turn,
        evidenceComplete: state.evidenceComplete && state.overflowTurn !== state.turn,
        stats: { ...state.stats },
        anomalies: state.anomalies.map((anomaly) => ({ ...anomaly })),
        recoveries: state.recoveries,
        lastRecovery: state.lastRecovery,
        lastRecoveryOutcome: state.lastRecoveryOutcome,
        capabilities: {
          autoRecovery: typeof state.agent?.steer === 'function',
          hook: 'agent/turn-stopping',
          delivery: 'agent.steer',
        },
      }
    },
    flush,
  }

  return { service, attach, dispose, flush }
}

function liveActivity(state, now = Date.now()) {
  if (!state.turnOpen) return null
  const live = state.live
  if (live) return {
    phase: live.phase, frames: live.frames, elapsedMs: Math.max(0,now-live.started),
    sinceFrameMs: live.last === null ? null : Math.max(0,now-live.last),
  }
  const pending = state.entries.filter(e => e.turn === state.turn && e.phase === 'requested')
  return pending.length ? {phase:'tool-pending', count:pending.length} : null
}
