import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { tasksRoot } from '../pathing.js'
import { hashToolset } from './ledger.js'

// v1 may attribute results to request events and lose later failures. Keep limits only.
const STORE_VERSION = 2
const MAX_FILE_BYTES = 262144
const MAX_FACTS = 80

export function groundingRoot(root) {
  return path.join(tasksRoot(root), '.grounding')
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex')
}

export function sessionGroundingFile(root, sessionId) {
  return path.join(groundingRoot(root), 'sessions', `${digest(sessionId)}.json`)
}

export function taskGroundingFile(root, taskId) {
  return path.join(groundingRoot(root), 'tasks', `${taskId}.json`)
}

function atomicWriteSync(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
}

function sanitizeRelativePaths(root, paths) {
  if (!Array.isArray(paths) || !root) return []
  const out = []
  for (const value of paths) {
    if (typeof value !== 'string' || !value) continue
    const absolute = path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value)
    const rel = path.relative(root, absolute)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
    const clean = rel.replace(/\\/g, '/')
    if (clean.startsWith('.dsh/tasks/')) continue
    if (clean.length > 180 || out.includes(clean)) continue
    out.push(clean)
    if (out.length >= 8) break
  }
  return out
}

function sanitizeFact(root, fact) {
  if (!fact || typeof fact !== 'object' || typeof fact.kind !== 'string') return null
  const out = {
    kind: fact.kind.slice(0, 40),
    tool: typeof fact.tool === 'string' ? fact.tool.slice(0, 80) : null,
    env: typeof fact.env === 'string' ? fact.env.slice(0, 80) : null,
    status: typeof fact.status === 'string' ? fact.status.slice(0, 24) : null,
    at: Number.isFinite(fact.at) ? fact.at : Date.now(),
    turn: Number.isInteger(fact.turn) ? fact.turn : null,
    step: Number.isInteger(fact.step) ? fact.step : null,
    seq: Number.isInteger(fact.seq) ? fact.seq : null,
  }
  if (Number.isInteger(fact.exitCode)) out.exitCode = fact.exitCode
  if (typeof fact.errorCode === 'string') out.errorCode = fact.errorCode.slice(0, 64)
  if (Number.isInteger(fact.resolvedAt)) out.resolvedAt = fact.resolvedAt
  if (Number.isInteger(fact.resolvedSeq)) out.resolvedSeq = fact.resolvedSeq
  if (fact.invalidatedByWrite === true) out.invalidatedByWrite = true
  if (Array.isArray(fact.paths)) {
    const paths = sanitizeRelativePaths(root, fact.paths)
    if (paths.length > 0) out.paths = paths
  }
  return out
}

export function loadGroundingState(root, sessionId) {
  if (!root || !sessionId) return null
  const file = sessionGroundingFile(root, sessionId)
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!value || ![1, STORE_VERSION].includes(value.version) || value.session_id !== String(sessionId)) return null
    return {
      toolsetHash: typeof value.toolset_hash === 'string' ? value.toolset_hash : null,
      agentPreset: typeof value.agent_preset === 'string' ? value.agent_preset : null,
      toolMode: value.tool_mode === 'ptc' ? 'ptc' : 'native',
      recoveries: Number.isInteger(value.recoveries) && value.recoveries >= 0 ? value.recoveries : 0,
      facts: value.version === STORE_VERSION && Array.isArray(value.verified_facts) ? value.verified_facts.slice(-MAX_FACTS) : [],
    }
  } catch {
    return null
  }
}

export function applyLoadedGroundingState(state, loaded) {
  if (!state || !loaded) return false
  state.recoveries = loaded.recoveries
  const sameEnvironment = loaded.toolsetHash === state.toolsetHash
    && (loaded.agentPreset ?? null) === (state.agentPreset ?? null)
    && loaded.toolMode === state.toolMode
  if (!sameEnvironment) return false
  const facts = loaded.facts.map((fact) => sanitizeFact(state.root, fact)).filter(Boolean).slice(-MAX_FACTS)
  state.verifiedFacts = facts
  state.verifiedDirty = false
  const verification = [...facts].reverse().find((fact) => fact.kind === 'verification' && fact.status)
  if (verification) {
    state.lastTest = {
      status: verification.status === 'success' ? 'passed' : verification.status === 'unknown' ? 'unknown' : 'failed',
      at: verification.at,
      tool: verification.tool ?? 'verification',
      exitCode: verification.exitCode ?? null,
      seq: verification.seq ?? null,
      turn: verification.turn ?? null,
      step: verification.step ?? null,
      invalidatedByWrite: verification.invalidatedByWrite === true,
    }
  }
  const modifications = facts.filter((fact) => fact.kind === 'file_modified' && Number.isFinite(fact.at))
  if (modifications.length > 0) state.lastModificationAt = Math.max(...modifications.map((fact) => fact.at))
  return true
}

export function serializeGroundingState(state) {
  return {
    version: STORE_VERSION,
    session_id: state.sessionId,
    agent_preset: state.agentPreset ?? null,
    tool_mode: state.toolMode,
    toolset_hash: state.toolsetHash,
    recoveries: state.recoveries,
    updated_at: new Date().toISOString(),
    verified_facts: state.verifiedFacts.slice(-MAX_FACTS).map((fact) => sanitizeFact(state.root, fact)).filter(Boolean),
  }
}

export function persistGroundingState(state) {
  if (!state?.root || !state.sessionId) return Promise.resolve(false)
  const file = sessionGroundingFile(state.root, state.sessionId)
  const payload = `${JSON.stringify(serializeGroundingState(state), null, 2)}\n`
  if (payload.length > MAX_FILE_BYTES) return Promise.resolve(false)
  const work = async () => {
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`
    try {
      await fsp.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
      await fsp.rename(tmp, file)
      return true
    } catch (error) {
      try { await fsp.unlink(tmp) } catch {}
      throw error
    }
  }
  const next = state.persistPromise.then(work, work)
  state.persistPromise = next.catch(() => false)
  return next
}

export function readTaskRecoveryCount(root, taskId) {
  if (!root || !taskId) return 0
  try {
    const value = JSON.parse(fs.readFileSync(taskGroundingFile(root, taskId), 'utf8'))
    return Number.isInteger(value?.recoveries) && value.recoveries >= 0 ? value.recoveries : 0
  } catch {
    return 0
  }
}

export function incrementTaskRecoveryCount(root, taskId) {
  if (!root || !taskId) return 0
  const next = readTaskRecoveryCount(root, taskId) + 1
  try {
    atomicWriteSync(taskGroundingFile(root, taskId), `${JSON.stringify({
      version: STORE_VERSION, task_id: taskId, recoveries: next, updated_at: new Date().toISOString(),
    }, null, 2)}\n`)
  } catch {
    // Recovery still works for this process; persistence is best-effort.
  }
  return next
}
