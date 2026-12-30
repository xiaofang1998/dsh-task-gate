import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { normalizeConfig } from './src/config.js'
import { TaskGateError } from './src/errors.js'
import {
  assertTaskId,
  makeTaskId,
  sessionRoot,
  readBinding,
  writeBinding,
  taskDir,
  tasksRoot,
  normalizeRelPath,
  isTaskId,
} from './src/pathing.js'
import {
  PHASES,
  SETTABLE_PHASES,
  normalizeChecks,
  normalizeChecklist,
  normalizePlan,
  normalizeBlocker,
  activeBlockers,
  pendingChecklist,
  planFiles,
  setGoalBinding,
  goalBindingFor,
  gateFingerprint,
  nowIso,
  clip,
} from './src/model.js'
import { initTask, readTask, mutateTask, mutateTaskWithCompletion, listTasks, taskStatusFile } from './src/task-store.js'
import { collectScope, diffScopes, acceptanceScopeSummary, ensureScopeBaseline, sealScopeBaseline, scopeCoverageWarning } from './src/scope.js'
import { runChecks } from './src/verify.js'
import { evaluateCompletion, evaluateWaiver } from './src/gate.js'
import { buildContract, contractNextAction } from './src/contract.js'
import { suggestChecks } from './src/suggestions.js'
import { createGroundingRuntime } from './src/grounding/runtime.js'

export const name = 'task-gate'
export const inject = ['tools', 'systemPrompt']

export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-task-gate',
    validate(value) {
      try {
        return { value: normalizeConfig(value ?? {}) }
      } catch (error) {
        return { issues: [{ message: error.message ?? 'invalid_config' }] }
      }
    },
  },
}

const CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['command'],
  properties: {
    id: { type: 'string', description: 'Stable gate id. Generated when omitted.' },
    label: { type: 'string', description: 'Short human-readable label.' },
    command: { type: 'string', description: 'Command run through the current Agent pwsh or bash tool.' },
    shell: { type: 'string', enum: ['auto', 'pwsh', 'bash'], description: 'Shell tool. auto selects pwsh on Windows and bash elsewhere.' },
    expected_exit_code: { type: 'integer', description: 'Expected exit code. Default 0.' },
    output_match: { type: 'string', description: 'Optional JavaScript regular expression matched against combined stdout and stderr.' },
    output_globs: { type: 'array', items: { type: 'string' }, description: 'Paths created by this check that are test output, not source.' },
    timeout_ms: { type: 'integer', description: '1000..3600000 ms, validated when a check is saved.' },
    source: { type: 'string', enum: ['user', 'agent', 'suggested'], description: 'user gates are locked and need user confirmation to remove or loosen.' },
  },
}

const PHASE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title'],
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
          files: { type: 'array', items: { type: 'string' } },
          completion: { type: 'string' },
        },
      },
    },
  },
}

const CHECKLIST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text'],
  properties: {
    id: { type: 'string' },
    text: { type: 'string' },
    required: { type: 'boolean' },
    done: { type: 'boolean' },
  },
}

function outputSchema() {
  return { type: 'object', additionalProperties: true }
}

function render(_, value) {
  const text = value?.text ?? JSON.stringify(value)
  return [{ type: 'text', text: String(text) }]
}

function tool(name, description, parameters, execute) {
  return {
    name,
    description,
    parameters,
    output: { schema: outputSchema(), render },
    host: 'explicit',
    isConcurrencySafe: () => false,
    execute,
  }
}

function computeFreshness(task, root, config, { strict = false } = {}) {
  if (!task.last_verify) return { valid: false, reason: 'no_verification' }
  if (task.last_verify.valid === false) return { valid: false, reason: task.last_verify.reason ?? 'invalid' }
  if (!task.last_verify.scope_hash) return { valid: false, reason: 'not_bound' }
  const scope = collectScope(root, task, config, { strict })
  if (scope.hash !== task.last_verify.scope_hash) return { valid: false, reason: 'scope_changed', coverage: scope.coverage }
  return { valid: true, reason: 'current', coverage: scope.coverage }
}

function verifySummary(task) {
  const verify = task.last_verify
  if (!verify) return null
  return {
    id: verify.id,
    status: verify.status,
    valid: verify.valid !== false,
    scope_hash: verify.scope_hash ?? null,
    started_at: verify.started_at,
    finished_at: verify.finished_at,
    duration_ms: verify.duration_ms,
    reason: verify.reason ?? null,
    output_files: verify.output_files ?? [],
    checks: (verify.checks ?? []).map((check) => ({
      id: check.id,
      label: check.label,
      command: check.command,
      shell: check.shell,
      expected_exit_code: check.expected_exit_code,
      exit_code: check.exit_code,
      passed: check.passed,
      required: check.required !== false,
      duration_ms: check.duration_ms,
      failure: check.failure ?? null,
      output_match: check.output_match ?? null,
      log_truncated: check.log_truncated === true,
      ...(check.passed ? {} : { log: clip(check.log ?? '', 2000) }),
    })),
  }
}

function statusText(task, freshness) {
  const pending = pendingChecklist(task)
  const blockers = activeBlockers(task)
  const verify = task.last_verify
  const passed = verify ? (verify.checks ?? []).filter((check) => check.passed).length : 0
  const total = verify ? (verify.checks ?? []).length : 0
  const lines = [
    `Task ${task.id} [${task.phase}] rev ${task.revision}`,
    `Goal: ${clip(task.goal, 240)}`,
    `Project: ${task.project_root}`,
    `Todos: ${task.checklist.filter((item) => item.done).length}/${task.checklist.length} done${pending.length ? `; pending: ${pending.slice(0, 4).map((item) => clip(item.text, 80)).join(' | ')}` : ''}`,
    `Blockers: ${blockers.length ? blockers.map((item) => `${item.id}: ${clip(item.reason, 120)}`).join(' | ') : 'none'}`,
    `Checks: ${task.checks.length}`,
    `Last verify: ${verify ? `${verify.status} (${passed}/${total} pass), binding ${freshness?.valid ? 'current' : `stale:${freshness?.reason ?? 'unknown'}`}` : 'none'}`,
    `Next: ${contractNextAction(task, freshness)}`,
  ]
  const coverageWarning = scopeCoverageWarning(freshness?.coverage)
  if (coverageWarning) lines.push(coverageWarning)
  if (verify?.status === 'failed' || verify?.status === 'invalid') {
    const failed = (verify.checks ?? []).filter((check) => !check.passed)
    if (failed.length) lines.push('Failed checks:', ...failed.map((check) => `- ${check.id}: ${check.failure ?? 'failed'}`))
    if (verify.reason) lines.push(`Verification invalid reason: ${verify.reason}`)
  }
  if (task.completion) lines.push(`Completion: ${task.completion.verification}${task.completion.waiver_reason ? ` (${task.completion.waiver_reason})` : ''}`)
  return lines.join('\n')
}

function statusPayload(task, root, config, options = {}) {
  const freshness = options.freshness ?? computeFreshness(task, root, config, { strict: options.strict === true })
  const directory = taskDir(root, task.id)
  const verify = verifySummary(task)
  const active = activeBlockers(task)
  return {
    ok: true,
    task_id: task.id,
    project_root: root,
    revision: task.revision,
    goal: task.goal,
    constraints: task.constraints,
    acceptance: task.acceptance,
    phase: task.phase,
    previous_phase: task.previous_phase ?? null,
    checklist: task.checklist,
    checks: task.checks,
    plan: task.plan,
    blockers: active,
    blocker_history: task.blockers,
    last_verify: verify,
    verification_freshness: freshness,
    scope_coverage: freshness?.coverage ?? null,
    verification_passed: verify?.status === 'passed' && verify?.valid === true && freshness.valid === true,
    completion: task.completion ?? null,
    completion_history: task.completion_history ?? [],
    goal_bindings: task.goal_bindings ?? [],
    next_actions: [contractNextAction(task, freshness)],
    paths: {
      task_dir: directory,
      task: path.join(directory, 'TASK.md'),
      plan: path.join(directory, 'PLAN.md'),
      status: taskStatusFile(root, task.id),
      completed: path.join(directory, 'COMPLETED.md'),
    },
    text: statusText(task, freshness),
    ...(options.extra ?? {}),
  }
}

function requireSession(exec, ctx) {
  const session = exec?.agent?.session
  if (!session) throw new TaskGateError('session_missing', 'this tool requires a calling Agent session')
  return { session, ...sessionRoot(session, ctx) }
}

function currentTask(session, ctx) {
  const info = sessionRoot(session, ctx)
  const binding = readBinding(info.root, info.sessionId)
  if (!binding) return null
  return { ...info, task: readTask(info.root, binding.task_id), binding }
}

function requireCurrent(exec, ctx) {
  const { session, root, sessionId } = requireSession(exec, ctx)
  const binding = readBinding(root, sessionId)
  if (!binding) {
    throw new TaskGateError('no_current_task', 'no task is bound to this session; call task_init or task_open first')
  }
  return { session, root, sessionId, task: readTask(root, binding.task_id), binding }
}

function expectedRevision(args) {
  return args.expected_revision === undefined ? undefined : args.expected_revision
}

function revisionOrCurrent(args, current) {
  return args.expected_revision ?? current.revision
}

function validateGoalBinding(ctx, agent, goalId) {
  if (goalId === undefined) return
  if (typeof goalId !== 'string' || !goalId.trim()) throw new TaskGateError('invalid_goal', 'goal_id must be a non-empty string')
  const goals = ctx.get('goals', false)
  if (!goals?.get) return
  const current = goals.get(agent)
  if (!current || String(current.id) !== String(goalId)) {
    throw new TaskGateError('goal_mismatch', `goal_id ${goalId} is not the current goal for this session${current ? ` (current: ${current.id})` : ''}`)
  }
}

async function confirmLockedGateChange(ctx, exec, changes, config) {
  if (changes.length === 0 || config.require_gate_confirmation === false) return
  const approval = ctx.get('approval', false)
  if (!approval?.request) {
    throw new TaskGateError('user_confirmation_required', 'changing a user-locked acceptance gate requires user confirmation, but the approval service is unavailable')
  }
  const summary = changes.map((change) => `${change.id}: ${change.kind}`).join('; ')
  const outcome = await approval.request({
    agent: exec.agent,
    toolName: 'task_gate_set',
    callId: exec.callId,
    signal: exec.signal,
    reason: `task-gate wants to change user-locked acceptance gates (${summary}). Confirm only if the user explicitly approved removing or loosening these gates.`,
    displayReason: {
      en: 'Allow changing user-locked verification gates?',
      zh: '是否允许移除或放宽用户指定的验收项？',
    },
  })
  if (outcome !== 'allowed-once') {
    throw new TaskGateError('user_confirmation_denied', `user did not confirm the gate change (${outcome})`)
  }
}

async function confirmWaiver(ctx, exec, reason) {
  const approval = ctx.get('approval', false)
  if (!approval?.request) {
    throw new TaskGateError('user_confirmation_required', 'a verification waiver requires user confirmation, but the approval service is unavailable')
  }
  const outcome = await approval.request({
    agent: exec.agent,
    toolName: 'task_complete',
    callId: exec.callId,
    signal: exec.signal,
    reason: `task-gate asks to waive verification for this task. Model-supplied reason: ${reason}`,
    displayReason: {
      en: 'Skip verification and mark this task done with this recorded reason?',
      zh: '是否跳过验证并按所填原因关闭此任务？',
    },
  })
  if (outcome !== 'allowed-once') {
    throw new TaskGateError('user_confirmation_denied', `user did not confirm the verification waiver (${outcome})`)
  }
  return outcome
}

function lockedGateChanges(previous, next) {
  const changes = []
  for (const old of previous) {
    if (!old.user_locked) continue
    const replacement = next.find((check) => check.id === old.id)
    if (!replacement) {
      changes.push({ id: old.id, kind: 'removed' })
      continue
    }
    const changed =
      replacement.command !== old.command ||
      replacement.shell !== old.shell ||
      replacement.expected_exit_code !== old.expected_exit_code ||
      replacement.output_match !== old.output_match ||
      JSON.stringify(replacement.output_globs ?? []) !== JSON.stringify(old.output_globs ?? []) ||
      (replacement.required !== false) !== (old.required !== false) ||
      replacement.user_locked !== true ||
      replacement.source !== 'user'
    if (changed) changes.push({ id: old.id, kind: 'modified' })
  }
  return changes
}

function summarizePlanForText(task) {
  if (!task.plan.length) return 'Plan: none'
  return `Plan: ${task.plan.map((phase) => `${phase.title} (${phase.steps.length})`).join(' | ')}`
}

function suggestCheckList(root) {
  return suggestChecks(root)
}

export function apply(ctx, input = {}) {
  const config = normalizeConfig(input)
  if (!config.enabled) return
  let stopped = false
  const active = () => !stopped && config.enabled
  const grounding = config.execution_grounding?.enabled
    ? createGroundingRuntime({
        ctx,
        config,
        taskApi: { currentTask, computeFreshness },
      })
    : null

  if (grounding && typeof ctx.provide === 'function') {
    ctx.provide('executionGrounding', grounding.service)
  }

  // Read-only optional service for loosely coupled consumers such as
  // dsh-codex-memory. It replaces no tool and keeps the existing tool contract.
  if (typeof ctx.provide === 'function') {
    ctx.provide('taskGate', {
      version: 1,
      current(session) {
        try {
          const bound = currentTask(session, ctx)
          return bound ? statusPayload(bound.task, bound.root, config) : null
        } catch {
          return null
        }
      },
      grounding(session) {
        try {
          return grounding?.service.snapshot(session) ?? null
        } catch {
          return null
        }
      },
    })
  }

  async function taskInit(args, exec) {
    const { session, sessionId, root } = requireSession(exec, ctx)
    const goal = typeof args.goal === 'string' ? args.goal.trim() : ''
    if (!goal) throw new TaskGateError('invalid_goal', 'goal is required')
    let id
    if (args.id !== undefined) id = assertTaskId(args.id)
    else {
      id = makeTaskId(goal)
      while (fs.existsSync(taskDir(root, id))) id = makeTaskId(goal)
    }
    const suggestions = suggestCheckList(root)
    const checks = Array.isArray(args.checks) ? [...args.checks] : []
    if (args.use_suggested === true) {
      for (const suggestion of suggestions) {
        if (!checks.some((check) => String(check.command ?? '').trim() === suggestion.command)) checks.push(suggestion)
      }
    }
    let goalBinding = null
    if (args.goal_id !== undefined) {
      validateGoalBinding(ctx, exec.agent, args.goal_id)
      goalBinding = { session_id: sessionId, goal_id: String(args.goal_id), bound_at: nowIso() }
    }
    const task = await initTask(root, {
      id,
      goal,
      constraints: args.constraints,
      acceptance: args.acceptance,
      checks,
      plan: args.plan ?? [],
      checklist: args.checklist ?? [],
      goalBinding,
    })
    const baseline = ensureScopeBaseline(root, task, config)
    const baselineCoverage = baseline ? {
      mode: 'baseline',
      baseline_files: baseline.files.length,
      scan_limit: baseline.limit,
      truncated: baseline.truncated,
    } : null
    writeBinding(root, sessionId, task.id, nowIso())
    const payload = statusPayload(task, root, config, { extra: { suggested_checks: suggestions, ...(baselineCoverage ? { scope_coverage: baselineCoverage } : {}) } })
    const coverageWarning = scopeCoverageWarning(baselineCoverage)
    payload.text = `Created ${task.id}.\n${payload.text}${suggestions.length ? `\nSuggested checks: ${suggestions.map((item) => `${item.id} (${item.command})`).join(', ')}` : ''}${coverageWarning ? `\n${coverageWarning}` : ''}`
    return payload
  }

  async function taskOpen(args, exec) {
    const { sessionId, root } = requireSession(exec, ctx)
    if (!args.id) {
      const binding = readBinding(root, sessionId)
      const tasks = listTasks(root).map((task) => ({
        id: task.id,
        goal: task.goal,
        phase: task.phase,
        revision: task.revision,
        updated_at: task.updated_at,
      }))
      return {
        ok: true,
        current_task_id: binding?.task_id ?? null,
        tasks,
        text: tasks.length
          ? `Tasks in ${root}:\n${tasks.map((task) => `- ${task.id} [${task.phase}] rev ${task.revision}: ${clip(task.goal, 120)}`).join('\n')}`
          : 'No tasks in this project.',
      }
    }
    assertTaskId(args.id)
    let task = readTask(root, args.id)
    if (args.goal_id !== undefined) {
      validateGoalBinding(ctx, exec.agent, args.goal_id)
      const result = await mutateTask(root, task.id, { expectedRevision: revisionOrCurrent(args, task) }, (mutable) => {
        setGoalBinding(mutable, sessionId, args.goal_id)
        return { value: true }
      })
      task = result.task
    }
    writeBinding(root, sessionId, task.id, nowIso())
    return statusPayload(task, root, config)
  }

  async function taskStatus(args, exec) {
    const { session, sessionId, root } = requireSession(exec, ctx)
    if (args.task_id) {
      assertTaskId(args.task_id)
      const task = readTask(root, args.task_id)
      return statusPayload(task, root, config, { strict: true })
    }
    const binding = readBinding(root, sessionId)
    if (!binding) {
      return {
        ok: false,
        error: 'no_current_task',
        text: 'No task is bound to this session. Use task_open to restore one or task_init to create one.',
      }
    }
    const task = readTask(root, binding.task_id)
    return statusPayload(task, root, config, { strict: true })
  }

  async function taskPlanUpdate(args, exec) {
    const { root, task: current } = requireCurrent(exec, ctx)
    const plan = normalizePlan(args.phases, { existing: current.plan })
    const result = await mutateTask(root, current.id, { expectedRevision: revisionOrCurrent(args, current) }, (task) => {
      task.plan = plan
      return { value: true }
    })
    const payload = statusPayload(result.task, root, config)
    payload.text = `${summarizePlanForText(result.task)}\n${payload.text}`
    return payload
  }

  async function taskChecklistSet(args, exec) {
    const { root, task: current } = requireCurrent(exec, ctx)
    const checklist = normalizeChecklist(args.items, { existing: current.checklist })
    const result = await mutateTask(root, current.id, { expectedRevision: revisionOrCurrent(args, current) }, (task) => {
      task.checklist = checklist
      return { value: true }
    })
    return statusPayload(result.task, root, config)
  }

  async function taskSetPhase(args, exec) {
    const { root, task: current } = requireCurrent(exec, ctx)
    const phase = args.phase
    if (phase === 'done') throw new TaskGateError('done_only_by_task_complete', 'done is written only by task_complete after the completion gate passes')
    if (phase === 'blocked') throw new TaskGateError('use_task_block', 'use task_block to enter the blocked phase')
    if (!SETTABLE_PHASES.includes(phase)) throw new TaskGateError('invalid_phase', `phase must be one of ${SETTABLE_PHASES.join(', ')}`)
    if (current.phase === 'done') {
      if (phase !== 'verify') throw new TaskGateError('task_completed', 'task is already done; it can only be reopened into verify before another completion')
      const reopened = await mutateTask(root, current.id, { expectedRevision: revisionOrCurrent(args, current), allowDone: true }, (task) => {
        task.completion_history = Array.isArray(task.completion_history) ? task.completion_history : []
        if (task.completion) task.completion_history.push(task.completion)
        task.completion = null
        task.previous_phase = 'done'
        task.phase = 'verify'
        if (task.last_verify) {
          task.last_verify.valid = false
          task.last_verify.reason = 'reopened_after_completion'
        }
        return { value: true }
      })
      return statusPayload(reopened.task, root, config)
    }
    if (activeBlockers(current).length > 0 && phase !== 'blocked') {
      throw new TaskGateError('blocked', 'resolve active blockers with task_block before leaving the blocked phase')
    }
    const result = await mutateTask(root, current.id, { expectedRevision: revisionOrCurrent(args, current) }, (task) => {
      if (task.phase === phase) return { skipWrite: true, value: true }
      task.previous_phase = task.phase
      task.phase = phase
      return { value: true }
    })
    return statusPayload(result.task, root, config)
  }

  async function taskBlock(args, exec) {
    const { root, task: current } = requireCurrent(exec, ctx)
    const resolveId = typeof args.blocker_id === 'string' ? args.blocker_id : null
    const resolveAll = args.resolved === true && !resolveId
    if (args.reason !== undefined && (resolveId || resolveAll)) {
      throw new TaskGateError('invalid_argument', 'provide either reason (add a blocker) or blocker_id/resolved (resolve blockers)')
    }
    if (!resolveId && !resolveAll && (typeof args.reason !== 'string' || !args.reason.trim())) {
      throw new TaskGateError('invalid_argument', 'reason is required to add a blocker, or blocker_id/resolved to resolve one')
    }
    const result = await mutateTask(root, current.id, { expectedRevision: expectedRevision(args) }, (task) => {
      if (resolveId || resolveAll) {
        const active = activeBlockers(task)
        if (resolveId) {
          const target = active.find((item) => item.id === resolveId)
          if (!target) throw new TaskGateError('blocker_not_found', `active blocker not found: ${resolveId}`)
          target.resolved_at = nowIso()
        } else {
          for (const blocker of active) blocker.resolved_at = nowIso()
        }
        if (activeBlockers(task).length === 0 && task.phase === 'blocked') {
          task.phase = SETTABLE_PHASES.includes(task.previous_phase) ? task.previous_phase : 'implement'
          task.previous_phase = null
        }
        return { value: true }
      }
      const blocker = normalizeBlocker({ reason: args.reason })
      if (task.phase !== 'blocked') {
        task.previous_phase = task.phase
        task.phase = 'blocked'
      }
      task.blockers.push(blocker)
      return { value: true }
    })
    return statusPayload(result.task, root, config)
  }

  async function taskGateSet(args, exec) {
    const { root, task: current } = requireCurrent(exec, ctx)
    const operations = ['checks', 'add', 'remove', 'update'].filter((key) => args[key] !== undefined)
    if (operations.length === 0) throw new TaskGateError('invalid_argument', 'provide checks, add, remove, or update')
    if (args.checks !== undefined && (args.add !== undefined || args.remove !== undefined || args.update !== undefined)) {
      throw new TaskGateError('invalid_argument', 'checks replaces the complete gate list; do not combine it with add/remove/update')
    }
    const fullReplace = args.checks !== undefined
    const result = await mutateTask(root, current.id, {
      expectedRevision: fullReplace || args.expected_revision !== undefined ? revisionOrCurrent(args, current) : undefined,
    }, async (task) => {
      let working = fullReplace ? args.checks.map((check) => ({ ...check })) : task.checks.map((check) => ({ ...check }))
      if (Array.isArray(args.remove)) {
        const remove = new Set(args.remove)
        const missing = [...remove].filter((id) => !working.some((check) => check.id === id))
        if (missing.length > 0) throw new TaskGateError('check_not_found', `cannot remove missing checks: ${missing.join(', ')}`)
        working = working.filter((check) => !remove.has(check.id))
      }
      if (Array.isArray(args.update)) {
        for (const change of args.update) {
          if (!change || typeof change.id !== 'string') throw new TaskGateError('invalid_argument', 'each update needs a check id')
          const index = working.findIndex((check) => check.id === change.id)
          if (index < 0) throw new TaskGateError('check_not_found', `cannot update missing check: ${change.id}`)
          const { id: _id, ...patch } = change
          working[index] = { ...working[index], ...patch }
        }
      }
      if (Array.isArray(args.add)) working.push(...args.add.map((check) => ({ ...check })))
      const nextChecks = normalizeChecks(working, { defaultSource: 'agent', existing: task.checks })
      const changes = lockedGateChanges(task.checks, nextChecks)
      if (changes.length > 0) await confirmLockedGateChange(ctx, exec, changes, config)
      // Approval may wait. The lock keeps plugin writers out, but a direct file
      // writer can still move the task. Never commit a stale approval result.
      const afterApproval = readTask(root, current.id)
      if (afterApproval.revision !== task.revision) {
        throw new TaskGateError('revision_conflict', `task revision changed while awaiting approval: expected ${task.revision}, current ${afterApproval.revision}`)
      }
      const gatesChanged = JSON.stringify(gateFingerprint(task.checks)) !== JSON.stringify(gateFingerprint(nextChecks))
      task.checks = nextChecks
      if (gatesChanged && task.last_verify) {
        task.last_verify.valid = false
        task.last_verify.reason = 'gates_changed'
        task.last_verify.invalidated = { at: nowIso(), reason: 'gates_changed' }
      }
      return { value: true }
    })
    return statusPayload(result.task, root, config)
  }

  async function taskVerify(args, exec) {
    const { root, task: current } = requireCurrent(exec, ctx)
    if (current.phase !== 'verify') {
      return {
        ok: false,
        error: 'wrong_phase',
        task_id: current.id,
        phase: current.phase,
        next_actions: ['task_set_phase({"phase":"verify"})'],
        text: `Task ${current.id} is in phase ${current.phase}; set phase to verify before running checks.`,
      }
    }
    const result = await mutateTask(root, current.id, { expectedRevision: expectedRevision(args) }, async (task) => {
      if (task.phase !== 'verify') throw new TaskGateError('wrong_phase', 'phase changed before verification could start')
      const startedAt = nowIso()
      const startMs = Date.now()
      if (task.checks.length === 0) {
        task.last_verify = {
          id: `verify-${crypto.randomBytes(4).toString('hex')}`,
          status: 'empty',
          valid: false,
          reason: 'no_checks',
          started_at: startedAt,
          finished_at: nowIso(),
          duration_ms: Date.now() - startMs,
          scope_hash: null,
          scope_summary: null,
          output_files: [],
          checks: [],
        }
        return {
          value: {
            ok: false,
            error: 'no_checks',
            task_id: task.id,
            status: 'empty',
            next_actions: ['task_gate_set({"add":[{"command":"..."}]})', 'task_verify'],
            text: `Task ${task.id}: verification has no checks. Add at least one gate with task_gate_set, then rerun task_verify.`,
          },
        }
      }
      const before = collectScope(root, task, config, { strict: true })
      const checks = await runChecks({ ctx, agent: exec.agent, signal: exec.signal, task, config, root })
      const finalScope = collectScope(root, task, config, { strict: true })
      const coverageWarning = scopeCoverageWarning(finalScope.coverage)
      const diff = diffScopes(before, finalScope)
      const outputs = finalScope.output_paths
      const scopeChanges = []
      if (diff.acceptance_changed) scopeChanges.push('acceptance criteria changed')
      if (diff.changed.length) scopeChanges.push(`modified: ${diff.changed.map((item) => item.path).join(', ')}`)
      if (diff.removed.length) scopeChanges.push(`removed: ${diff.removed.map((item) => item.path).join(', ')}`)
      if (diff.added.length) scopeChanges.push(`added source files: ${diff.added.map((item) => item.path).join(', ')}`)
      const bindingValid = scopeChanges.length === 0
      const allPassed = checks.every((check) => check.passed)
      const status = !bindingValid ? 'invalid' : allPassed ? 'passed' : 'failed'
      const failureReason = bindingValid ? null : `acceptance scope changed during verification (${scopeChanges.join('; ')})`
      if (status === 'passed' && finalScope.coverage?.mode === 'baseline') {
        sealScopeBaseline(root, task, finalScope.current_files ?? [], { truncated: finalScope.coverage?.truncated === true })
      }
      task.last_verify = {
        id: `verify-${crypto.randomBytes(4).toString('hex')}`,
        status,
        valid: bindingValid,
        reason: failureReason,
        started_at: startedAt,
        finished_at: nowIso(),
        duration_ms: Date.now() - startMs,
        started_scope_hash: before.hash,
        scope_hash: finalScope.hash,
        scope_summary: acceptanceScopeSummary(finalScope),
        output_files: outputs,
        checks,
      }
      const failed = checks.filter((check) => !check.passed)
      const next = []
      if (!bindingValid) next.push('keep acceptance files unchanged during verification, then rerun task_verify')
      if (failed.length) next.push(`fix ${failed.map((check) => check.id).join(', ')} and rerun task_verify`)
      if (coverageWarning) next.push('list key files in plan steps (task_plan_update) so they are always tracked')
      if (next.length === 0) next.push('task_complete')
      const lines = [
        `Verification ${status} for ${task.id} (${checks.filter((check) => check.passed).length}/${checks.length} pass).`,
        `Scope hash: ${finalScope.hash}`,
        ...(coverageWarning ? [coverageWarning] : []),
        ...(failureReason ? [`Invalid: ${failureReason}`] : []),
        ...failed.map((check) => `FAIL ${check.id}: ${check.failure ?? 'failed'}\n${clip(check.log ?? '', 1000)}`),
        `Next: ${next.join('; ')}`,
      ]
      return {
        value: {
          ok: status === 'passed',
          task_id: task.id,
          status,
          valid: bindingValid,
          scope_hash: finalScope.hash,
          scope_summary: acceptanceScopeSummary(finalScope),
          coverage_warning: coverageWarning,
          passed: checks.filter((check) => check.passed).length,
          failed: failed.map((check) => ({ id: check.id, label: check.label, failure: check.failure, exit_code: check.exit_code, expected_exit_code: check.expected_exit_code })),
          next_actions: next,
          text: lines.join('\n'),
        },
      }
    })
    return result.value
  }

  async function taskComplete(args, exec) {
    const { root, task: current } = requireCurrent(exec, ctx)
    if (current.phase === 'done') {
      return {
        ok: false,
        error: 'task_completed',
        task_id: current.id,
        text: `Task ${current.id} is already done.`,
      }
    }
    const waived = args.waive === true
    let waiverReason = ''
    let waiverApproval = null
    if (waived) {
      if (!config.allow_waiver) {
        return {
          ok: false,
          error: 'waiver_not_allowed',
          task_id: current.id,
          next_actions: ['enable allow_waiver in plugin config if the user explicitly asked to skip verification'],
          text: 'Verification waiver is disabled. Enable allow_waiver only for an explicit user request to skip verification.',
        }
      }
      waiverReason = typeof args.waiver_reason === 'string' ? args.waiver_reason.trim() : ''
      if (!waiverReason) {
        return {
          ok: false,
          error: 'waiver_reason_required',
          task_id: current.id,
          next_actions: ['call task_complete with waive=true and waiver_reason'],
          text: 'A waiver must record why verification was skipped.',
        }
      }
      waiverApproval = await confirmWaiver(ctx, exec, waiverReason)
    }
    const completionRevision = waived ? revisionOrCurrent(args, current) : expectedRevision(args)
    const result = await mutateTaskWithCompletion(root, current.id, { expectedRevision: completionRevision }, (task) => {
      if (waived) {
        const gate = evaluateWaiver(task)
        if (!gate.ok) {
          return {
            skipWrite: true,
            value: {
              ok: false,
              error: 'incomplete',
              task_id: task.id,
              unmet: gate.unmet,
              next_actions: gate.next,
              text: `Task ${task.id} cannot be completed with a waiver:\n${gate.unmet.map((item) => `- ${item.code}: ${item.message}`).join('\n')}\nNext: ${gate.next.join('; ')}`,
            },
          }
        }
        const completedAt = nowIso()
        task.previous_phase = task.phase
        task.phase = 'done'
        task.completion = {
          verification: 'waived',
          waiver_reason: waiverReason,
          waiver_confirmed: true,
          waiver_approval: waiverApproval,
          waiver_confirmed_at: completedAt,
          completed_at: completedAt,
          waived_at: completedAt,
        }
        return { value: { waived: true, completedAt } }
      }
      const gate = evaluateCompletion(task, { config, root, requirePhase: true })
      if (!gate.ok) {
        return {
          skipWrite: true,
          value: {
            ok: false,
            error: 'incomplete',
            task_id: task.id,
            unmet: gate.unmet,
            next_actions: gate.next,
            text: `Task ${task.id} cannot be completed:\n${gate.unmet.map((item) => `- ${item.code}: ${item.message}`).join('\n')}\nNext: ${gate.next.join('; ')}`,
          },
        }
      }
      const verify = task.last_verify
      const completedAt = nowIso()
      task.previous_phase = task.phase
      task.phase = 'done'
      task.completion = {
        verification: 'passed',
        verify_id: verify.id,
        scope_hash: verify.scope_hash,
        completed_at: completedAt,
      }
      return { value: { waived: false, completedAt } }
    })
    if (result.changed === false) return result.value
    const payload = statusPayload(result.task, root, config)
    payload.completion = result.task.completion
    payload.text = `Completed ${result.task.id} (${result.task.completion.verification}).\n${payload.text}\nCompletion file: ${payload.paths.completed}`
    return payload
  }

  async function taskBindGoal(args, exec) {
    const { root, task: current, sessionId } = requireCurrent(exec, ctx)
    if (args.unset === true) {
      const result = await mutateTask(root, current.id, { expectedRevision: expectedRevision(args) }, (task) => {
        task.goal_bindings = (task.goal_bindings ?? []).filter((binding) => binding.session_id !== sessionId)
        return { value: true }
      })
      return statusPayload(result.task, root, config)
    }
    validateGoalBinding(ctx, exec.agent, args.goal_id)
    if (typeof args.goal_id !== 'string' || !args.goal_id.trim()) {
      throw new TaskGateError('invalid_goal', 'goal_id is required unless unset=true')
    }
    const result = await mutateTask(root, current.id, { expectedRevision: expectedRevision(args) }, (task) => {
      setGoalBinding(task, sessionId, args.goal_id)
      return { value: true }
    })
    return statusPayload(result.task, root, config)
  }

  const tools = [
    tool(
      'task_init',
      'Create a durable task under .dsh/tasks/<id>/ (TASK.md, PLAN.md, STATUS.json) and bind this session to it. Checks supplied here are user-locked by default.',
      {
        type: 'object',
        additionalProperties: false,
        required: ['goal'],
        properties: {
          goal: { type: 'string', description: 'Concrete task goal.' },
          id: { type: 'string', description: 'Optional task id matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$.' },
          constraints: { type: 'array', items: { type: 'string' } },
          acceptance: { type: 'array', items: { type: 'string' }, description: 'Acceptance criteria in addition to command gates.' },
          checks: { type: 'array', items: CHECK_SCHEMA },
          plan: { type: 'array', items: PHASE_SCHEMA },
          checklist: { type: 'array', items: CHECKLIST_SCHEMA },
          use_suggested: { type: 'boolean', description: 'Include checks suggested from package.json scripts.' },
          goal_id: { type: 'string', description: 'Optional current DSH goal id to bind for hard enforcement.' },
        },
      },
      taskInit,
    ),
    tool(
      'task_open',
      'Bind this session to an existing task, restoring goal, plan, checklist and verification state. Omit id to list tasks in the project.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          goal_id: { type: 'string', description: 'Optional current DSH goal id to bind for hard enforcement.' },
          expected_revision: { type: 'integer' },
        },
      },
      taskOpen,
    ),
    tool(
      'task_status',
      'Read the current task (or a named task) and report phase, todos, blockers, last verification and whether that verification is still fresh.',
      {
        type: 'object',
        additionalProperties: false,
        properties: { task_id: { type: 'string' } },
      },
      taskStatus,
    ),
    tool(
      'task_plan_update',
      'Replace the task plan with phases and steps (files and completion conditions). PLAN.md and STATUS.json are written atomically.',
      {
        type: 'object',
        additionalProperties: false,
        required: ['phases'],
        properties: {
          phases: { type: 'array', items: PHASE_SCHEMA },
          expected_revision: { type: 'integer' },
        },
      },
      taskPlanUpdate,
    ),
    tool(
      'task_checklist_set',
      'Replace the task checklist. Required items must be done before task_complete; toggling done does not invalidate a verification.',
      {
        type: 'object',
        additionalProperties: false,
        required: ['items'],
        properties: {
          items: { type: 'array', items: CHECKLIST_SCHEMA },
          expected_revision: { type: 'integer' },
        },
      },
      taskChecklistSet,
    ),
    tool(
      'task_set_phase',
      'Move the task among triage, explore, plan, implement, verify, including backward moves. done is rejected here; use task_complete. blocked is entered with task_block.',
      {
        type: 'object',
        additionalProperties: false,
        required: ['phase'],
        properties: {
          phase: { type: 'string', enum: [...SETTABLE_PHASES] },
          expected_revision: { type: 'integer' },
        },
      },
      taskSetPhase,
    ),
    tool(
      'task_block',
      'Add a blocker (reason) or resolve blockers (blocker_id, or resolved=true for all). Resolving the last blocker restores the previous phase.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          reason: { type: 'string' },
          blocker_id: { type: 'string' },
          resolved: { type: 'boolean' },
          expected_revision: { type: 'integer' },
        },
      },
      taskBlock,
    ),
    tool(
      'task_gate_set',
      'Add, update, remove or replace verification gates. Each gate has a command, expected exit code and optional output regex. Removing or loosening a user-locked gate requires DSH user approval.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          checks: { type: 'array', items: CHECK_SCHEMA, description: 'Replace the complete gate list.' },
          add: { type: 'array', items: CHECK_SCHEMA },
          remove: { type: 'array', items: { type: 'string' } },
          update: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              required: ['id'],
              properties: { id: { type: 'string' } },
            },
          },
          expected_revision: { type: 'integer' },
        },
      },
      taskGateSet,
    ),
    tool(
      'task_verify',
      'In the verify phase, run every gate through the current Agent pwsh/bash tool with its approval and sandbox, record logs and exit codes, and bind the result to the acceptance scope hash. Any relevant change invalidates the result.',
      {
        type: 'object',
        additionalProperties: false,
        properties: { expected_revision: { type: 'integer' } },
      },
      taskVerify,
    ),
    tool(
      'task_complete',
      'Run the unified completion gate: required todos done, no blockers, at least one valid check, all checks passed and still fresh. Only this tool can write done and COMPLETED.md.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          expected_revision: { type: 'integer' },
          waive: { type: 'boolean', description: 'Only when allow_waiver is enabled and the user explicitly asked to skip verification.' },
          waiver_reason: { type: 'string' },
        },
      },
      taskComplete,
    ),
    tool(
      'task_bind_goal',
      'Bind the current DSH goal id to this task for this session so hard enforcement checks update_goal(action=complete) against the same completion gate.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          goal_id: { type: 'string' },
          unset: { type: 'boolean' },
          expected_revision: { type: 'integer' },
        },
      },
      taskBindGoal,
    ),
  ]

  const disposers = []
  ctx.effect(() => {
    try { grounding?.attach() } catch (error) { ctx.logger?.warn?.(`task-gate grounding attach unavailable: ${error?.message ?? error}`) }
    for (const definition of tools) disposers.push(ctx.tools.register(definition))
    disposers.push(ctx.systemPrompt.section({
      name: 'task-gate:contract',
      order: 74,
      interpolate: false,
      text: (assemble) => {
        if (!active()) return ''
        const session = assemble?.session ?? assemble?.agent?.session
        if (!session) return ''
        try {
          const bound = currentTask(session, ctx)
          if (!bound) return ''
          return buildContract(bound.task, { maxChars: config.contract_max_chars })
        } catch (error) {
          ctx.logger?.warn?.(`task-gate contract unavailable: ${error?.message ?? error}`)
          return ''
        }
      },
    }))
    const offGate = ctx.on('tools/pre-execute', async (exec, next) => {
      if (!active() || config.enforcement !== 'hard') return next()
      if (exec.name !== 'update_goal') return next()
      const args = exec.arguments
      if (!args || args.action !== 'complete' || typeof args.goal_id !== 'string') return next()
      const session = exec.agent?.session
      if (!session) return next()
      let bound
      try {
        bound = currentTask(session, ctx)
      } catch {
        return next()
      }
      if (!bound) return next()
      if (!goalBindingFor(bound.task, bound.sessionId, args.goal_id)) return next()
      const gate = evaluateCompletion(bound.task, { config, root: bound.root, requirePhase: true })
      if (gate.ok) return next()
      return {
        kind: 'deny',
        reason: `task-gate blocked update_goal(action=complete) for ${bound.task.id}: ${gate.unmet.map((item) => `${item.code}: ${item.message}`).join('; ')}. Next: ${gate.next.join('; ')}`,
      }
    }, { global: true })
    return () => {
      stopped = true
      try { grounding?.dispose() } catch {}
      try { offGate?.() } catch {}
      for (const dispose of disposers.splice(0)) {
        try { dispose?.() } catch {}
      }
    }
  }, 'task-gate tools and contract')
}

export const internals = Object.freeze({
  computeFreshness,
  statusPayload,
  currentTask,
})
