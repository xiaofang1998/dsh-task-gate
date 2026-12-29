import crypto from 'node:crypto'
import { TaskGateError } from './errors.js'
import { normalizeRelPath, slugify } from './pathing.js'

export const STATUS_VERSION = 1
export const PHASES = Object.freeze(['triage', 'explore', 'plan', 'implement', 'verify', 'blocked', 'done'])
export const SETTABLE_PHASES = Object.freeze(['triage', 'explore', 'plan', 'implement', 'verify'])
export const STEP_STATES = Object.freeze(['pending', 'in_progress', 'done'])
export const CHECK_SHELLS = Object.freeze(['auto', 'pwsh', 'bash'])

export function nowIso(value = Date.now()) {
  return new Date(value).toISOString()
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function clip(value, max) {
  const text = String(value ?? '')
  const points = [...text]
  return points.length <= max ? text : `${points.slice(0, Math.max(0, max - 1)).join('')}…`
}

export function stringList(value, field) {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return value.trim() ? [value.trim()] : []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new TaskGateError('invalid_argument', `${field} must be an array of strings`)
  }
  return value.map((item) => item.trim()).filter(Boolean)
}

function entryId(value, prefix, used) {
  let base = typeof value === 'string' && value.trim() ? value.trim() : ''
  if (!base) {
    let index = 1
    do {
      base = `${prefix}-${index++}`
    } while (used.has(base))
  }
  if (base.length > 80) throw new TaskGateError('invalid_id', `${prefix} id is too long`)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(base)) throw new TaskGateError('invalid_id', `${prefix} id contains unsupported characters: ${base}`)
  if (used.has(base)) throw new TaskGateError('duplicate_id', `duplicate ${prefix} id: ${base}`)
  used.add(base)
  return base
}

export function normalizeCheck(input, { defaultSource = 'agent', existing = null, now = Date.now() } = {}) {
  if (!input || typeof input !== 'object') throw new TaskGateError('invalid_check', 'check must be an object')
  const command = typeof input.command === 'string' ? input.command.trim() : ''
  if (!command) throw new TaskGateError('invalid_check', 'check.command is required')
  const source = input.source ?? existing?.source ?? defaultSource
  if (!['user', 'agent', 'suggested'].includes(source)) throw new TaskGateError('invalid_check', `unsupported check source: ${source}`)
  const expected = input.expected_exit_code ?? existing?.expected_exit_code ?? 0
  if (!Number.isInteger(expected)) throw new TaskGateError('invalid_check', 'expected_exit_code must be an integer')
  const shell = input.shell ?? existing?.shell ?? 'auto'
  if (!CHECK_SHELLS.includes(shell)) throw new TaskGateError('invalid_check', `shell must be one of ${CHECK_SHELLS.join(', ')}`)
  const timeout = input.timeout_ms ?? existing?.timeout_ms ?? null
  if (timeout !== null && (!Number.isInteger(timeout) || timeout < 1000 || timeout > 3600000)) {
    throw new TaskGateError('invalid_check', 'timeout_ms must be between 1000 and 3600000')
  }
  let outputMatch = input.output_match === undefined ? existing?.output_match ?? null : input.output_match
  if (outputMatch === '') outputMatch = null
  if (outputMatch !== null && typeof outputMatch !== 'string') throw new TaskGateError('invalid_check', 'output_match must be a string or null')
  const outputGlobs = stringList(input.output_globs ?? existing?.output_globs, 'output_globs')
    .map((item) => item.replace(/\\/g, '/'))
  const userLocked = source === 'user' ? true : Boolean(input.user_locked ?? existing?.user_locked ?? false)
  return {
    id: entryId(input.id ?? existing?.id, 'check', new Set()),
    label: clip(input.label ?? existing?.label ?? command.split(/\r?\n/)[0], 80),
    command,
    shell,
    expected_exit_code: expected,
    output_match: outputMatch,
    output_globs: outputGlobs,
    // Every configured acceptance gate is required. Optionality belongs to the
    // checklist, not to verification commands.
    required: true,
    source,
    user_locked: userLocked,
    timeout_ms: timeout,
    added_at: existing?.added_at ?? nowIso(now),
  }
}

export function normalizeChecks(inputs, { defaultSource = 'agent', existing = [], now = Date.now() } = {}) {
  if (!Array.isArray(inputs)) throw new TaskGateError('invalid_checks', 'checks must be an array')
  const byId = new Map(existing.map((check) => [check.id, check]))
  const used = new Set()
  return inputs.map((input) => {
    const prior = input?.id ? byId.get(input.id) : input?.command ? existing.find((check) => check.command === input.command && check.label === (input.label ?? check.label)) : null
    const normalized = normalizeCheck(input, { defaultSource, existing: prior, now })
    if (used.has(normalized.id)) {
      let suffix = 2
      while (used.has(`${normalized.id}-${suffix}`)) suffix++
      normalized.id = `${normalized.id}-${suffix}`
    }
    used.add(normalized.id)
    return normalized
  })
}

export function normalizeChecklist(inputs, { existing = [], now = Date.now() } = {}) {
  if (!Array.isArray(inputs)) throw new TaskGateError('invalid_checklist', 'checklist must be an array')
  const byId = new Map(existing.map((item) => [item.id, item]))
  const used = new Set()
  return inputs.map((input) => {
    if (!input || typeof input !== 'object') throw new TaskGateError('invalid_checklist', 'checklist item must be an object')
    const text = typeof input.text === 'string' ? input.text.trim() : ''
    if (!text) throw new TaskGateError('invalid_checklist', 'checklist item text is required')
    const id = entryId(input.id, 'todo', used)
    const prior = byId.get(id)
    const textChanged = prior !== undefined && prior.text !== text
    return {
      id,
      text,
      required: input.required !== undefined ? input.required !== false : prior?.required !== false,
      done: input.done !== undefined ? input.done === true : prior?.done === true && !textChanged,
      updated_at: nowIso(now),
    }
  })
}

function normalizePhaseId(value, title, used) {
  if (typeof value === 'string' && value.trim()) return entryId(value, 'phase', used)
  const slug = slugify(title, '')
  const base = slug ? `phase-${slug}` : `phase-${sha256(title).slice(0, 8)}`
  let candidate = base
  let suffix = 2
  while (used.has(candidate)) candidate = `${base}-${suffix++}`
  used.add(candidate)
  return candidate
}

export function normalizePlan(inputs, { existing = [], now = Date.now() } = {}) {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new TaskGateError('invalid_plan', 'phases must be a non-empty array')
  const priorSteps = new Map()
  for (const phase of existing) for (const step of phase.steps ?? []) priorSteps.set(step.id, step)
  const usedPhases = new Set()
  const usedSteps = new Set()
  return inputs.map((phase, phaseIndex) => {
    if (!phase || typeof phase !== 'object') throw new TaskGateError('invalid_plan', 'phase must be an object')
    const title = typeof phase.title === 'string' ? phase.title.trim() : ''
    if (!title) throw new TaskGateError('invalid_plan', `phase ${phaseIndex + 1} needs a title`)
    const id = normalizePhaseId(phase.id, title, usedPhases)
    const steps = Array.isArray(phase.steps) ? phase.steps : []
    return {
      id,
      title: clip(title, 160),
      steps: steps.map((step, stepIndex) => {
        if (!step || typeof step !== 'object') throw new TaskGateError('invalid_plan', 'step must be an object')
        const stepTitle = typeof step.title === 'string' ? step.title.trim() : ''
        if (!stepTitle) throw new TaskGateError('invalid_plan', `step ${stepIndex + 1} in ${id} needs a title`)
        const stepId = entryId(step.id, `step-${stepIndex + 1}`, usedSteps)
        const prior = priorSteps.get(stepId)
        const status = step.status ?? prior?.status ?? 'pending'
        if (!STEP_STATES.includes(status)) throw new TaskGateError('invalid_plan', `step status must be one of ${STEP_STATES.join(', ')}`)
        const files = stringList(step.files, 'step.files').map(normalizeRelPath).filter(Boolean)
        return {
          id: stepId,
          title: clip(stepTitle, 200),
          status,
          files: [...new Set(files)],
          completion: clip(step.completion ?? prior?.completion ?? '', 400),
        }
      }),
    }
  })
}

export function normalizeBlocker(input, { now = Date.now() } = {}) {
  if (!input || typeof input !== 'object') throw new TaskGateError('invalid_blocker', 'blocker must be an object')
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (!reason) throw new TaskGateError('invalid_blocker', 'blocker reason is required')
  return {
    id: typeof input.id === 'string' && input.id ? input.id : `blocker-${crypto.randomBytes(4).toString('hex')}`,
    reason: clip(reason, 1000),
    created_at: input.created_at ?? nowIso(now),
    resolved_at: input.resolved_at ?? null,
  }
}

export function activeBlockers(task) {
  return (task.blockers ?? []).filter((blocker) => !blocker.resolved_at)
}

export function pendingChecklist(task) {
  return (task.checklist ?? []).filter((item) => item.required !== false && !item.done)
}

export function planFiles(task) {
  const files = []
  for (const phase of task.plan ?? []) {
    for (const step of phase.steps ?? []) {
      for (const file of step.files ?? []) files.push(file)
    }
  }
  return [...new Set(files)]
}

export function gateFingerprint(checks) {
  return checks
    .map((check) => ({
      id: check.id,
      command: check.command,
      shell: check.shell,
      expected_exit_code: check.expected_exit_code,
      output_match: check.output_match,
      output_globs: check.output_globs ?? [],
      required: check.required !== false,
    }))
    .sort((left, right) => left.id.localeCompare(right.id))
}

export function createTask(options) {
  const {
    id,
    root,
    goal,
    constraints = [],
    acceptance = [],
    checks = [],
    plan = [],
    checklist = [],
    goalBinding = null,
    now = Date.now(),
  } = options
  const timestamp = nowIso(now)
  const task = {
    version: STATUS_VERSION,
    id,
    project_root: root,
    goal,
    constraints: stringList(constraints, 'constraints'),
    acceptance: stringList(acceptance, 'acceptance'),
    created_at: timestamp,
    updated_at: timestamp,
    phase: 'triage',
    previous_phase: null,
    revision: 1,
    checklist: normalizeChecklist(checklist, { now }),
    checks: normalizeChecks(checks, { defaultSource: 'user', now }),
    plan: plan.length > 0 ? normalizePlan(plan, { now }) : [],
    blockers: [],
    last_verify: null,
    goal_bindings: goalBinding ? [goalBinding] : [],
    completion: null,
  }
  validateTask(task)
  return task
}

export function validateTask(task) {
  if (!task || typeof task !== 'object') throw new TaskGateError('corrupt_task', 'STATUS.json is not an object')
  if (task.version !== STATUS_VERSION) throw new TaskGateError('unsupported_task', `unsupported task format: ${task.version}`)
  if (typeof task.id !== 'string' || typeof task.goal !== 'string' || !task.goal.trim()) throw new TaskGateError('corrupt_task', 'task id or goal is missing')
  if (!PHASES.includes(task.phase)) throw new TaskGateError('corrupt_task', 'task phase is invalid')
  if (!Number.isInteger(task.revision) || task.revision < 1) throw new TaskGateError('corrupt_task', 'task revision is invalid')
  if (!Array.isArray(task.checks) || !Array.isArray(task.checklist) || !Array.isArray(task.plan) || !Array.isArray(task.blockers)) {
    throw new TaskGateError('corrupt_task', 'task collections are invalid')
  }
  return task
}

export function setGoalBinding(task, sessionId, goalId, now = Date.now()) {
  const bindings = (task.goal_bindings ?? []).filter((binding) => binding.session_id !== sessionId)
  bindings.push({ session_id: String(sessionId), goal_id: String(goalId), bound_at: nowIso(now) })
  task.goal_bindings = bindings
}

export function goalBindingFor(task, sessionId, goalId) {
  return (task.goal_bindings ?? []).find((binding) => binding.session_id === String(sessionId) && binding.goal_id === String(goalId))
}

export function taskIsDone(task) {
  return task.phase === 'done'
}
