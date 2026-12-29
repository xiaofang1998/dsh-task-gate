import { activeBlockers, pendingChecklist } from './model.js'
import { collectScope } from './scope.js'

export function evaluateCompletion(task, { config, root, requirePhase = true } = {}) {
  const unmet = []
  const next = []
  if (task.phase === 'done') {
    const completion = task.completion
    if (completion?.verification === 'waived') {
      if (completion.waiver_confirmed !== true) {
        unmet.push({ code: 'waiver_unconfirmed', message: 'the recorded waiver was not confirmed by the user' })
        next.push('reopen the task with task_set_phase({"phase":"verify"}) and complete it again')
      }
      return { ok: unmet.length === 0, unmet, next, waived: true }
    }
    const snapshot = completion?.scope_hash ?? task.last_verify?.scope_hash ?? null
    if (!snapshot) {
      unmet.push({ code: 'completion_unbound', message: 'the completed task has no verification snapshot to compare' })
      next.push('task_set_phase({"phase":"verify"})')
      return { ok: false, unmet, next, waived: false }
    }
    if (root) {
      const scope = collectScope(root, task, config, { strict: true })
      if (scope.hash !== snapshot) {
        unmet.push({ code: 'completion_stale', message: 'the project changed after this task was completed; the completion snapshot is no longer current' })
        next.push('task_set_phase({"phase":"verify"}) then task_verify, or create a new task')
      }
    }
    return { ok: unmet.length === 0, unmet, next, waived: false }
  }

  if (requirePhase && task.phase !== 'verify') {
    unmet.push({ code: 'wrong_phase', message: `phase must be verify before completion (current: ${task.phase})` })
    next.push(`task_set_phase({"phase":"verify"})`)
  }
  const pending = pendingChecklist(task)
  if (pending.length > 0) {
    unmet.push({ code: 'checklist_incomplete', message: `${pending.length} required checklist item(s) are not done: ${pending.map((item) => item.id).join(', ')}` })
    next.push('task_checklist_set: mark completed items done')
  }
  const blockers = activeBlockers(task)
  if (blockers.length > 0) {
    unmet.push({ code: 'blocked', message: `${blockers.length} unresolved blocker(s): ${blockers.map((item) => item.id).join(', ')}` })
    next.push('task_block: resolve active blockers')
  }

  const checks = task.checks ?? []
  if (checks.length === 0) {
    unmet.push({ code: 'no_checks', message: 'no verification gate is configured; at least one valid check is required' })
    next.push('task_gate_set: add a check, or enable allow_waiver and complete with waive=true')
  }
  const verify = task.last_verify
  if (!verify) {
    unmet.push({ code: 'no_verification', message: 'no verification has been run' })
    next.push('task_verify')
  } else {
    if (verify.status === 'empty') {
      unmet.push({ code: 'no_checks', message: 'the last verification had no checks' })
      next.push('task_gate_set then task_verify')
    } else if (verify.status !== 'passed') {
      const failed = (verify.checks ?? []).filter((check) => !check.passed && check.required !== false)
      unmet.push({
        code: 'verification_failed',
        message: failed.length > 0
          ? `${failed.length} check(s) failed: ${failed.map((check) => `${check.id} (${check.failure ?? 'failed'})`).join('; ')}`
          : `last verification status is ${verify.status}`,
      })
      next.push('fix the failing checks, then task_verify')
    }
    if (verify.valid === false) {
      unmet.push({ code: 'verification_invalid', message: `last verification was invalid: ${verify.reason ?? 'scope changed during verification'}` })
      next.push('task_verify')
    }
    if (checks.length > 0 && root) {
      const scope = collectScope(root, task, config, { strict: true })
      if (scope.hash !== verify.scope_hash) {
        unmet.push({ code: 'verification_stale', message: 'acceptance scope changed after the last verification; old results are invalid' })
        next.push('task_verify')
      }
    }
    if (verify.scope_hash && !verify.valid) {
      unmet.push({ code: 'verification_not_bound', message: 'verification result is not bound to the current scope' })
    }
  }
  const uniqueUnmet = []
  const seen = new Set()
  for (const item of unmet) {
    if (seen.has(item.code)) continue
    seen.add(item.code)
    uniqueUnmet.push(item)
  }
  return { ok: uniqueUnmet.length === 0, unmet: uniqueUnmet, next: [...new Set(next)], waived: false }
}

export function evaluateWaiver(task) {
  const unmet = []
  const next = []
  if (task.phase === 'done') return { ok: true, unmet, next }
  const pending = pendingChecklist(task)
  if (pending.length > 0) {
    unmet.push({ code: 'checklist_incomplete', message: `${pending.length} required checklist item(s) are not done` })
    next.push('finish required checklist items')
  }
  const blockers = activeBlockers(task)
  if (blockers.length > 0) {
    unmet.push({ code: 'blocked', message: `${blockers.length} unresolved blocker(s) remain` })
    next.push('resolve blockers')
  }
  if (task.phase !== 'verify') {
    unmet.push({ code: 'wrong_phase', message: 'enter verify before completing, even with a waiver' })
    next.push('task_set_phase({"phase":"verify"})')
  }
  return { ok: unmet.length === 0, unmet, next }
}
