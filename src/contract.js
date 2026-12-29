import { activeBlockers, clip, pendingChecklist } from './model.js'

export function contractNextAction(task, freshness) {
  if (task.phase === 'done') return 'Done. No further action for this task.'
  if (activeBlockers(task).length > 0) return 'Resolve the active blocker with task_block.'
  if (task.checks.length === 0) return 'Add an acceptance check with task_gate_set.'
  if (task.phase !== 'verify') return 'Set phase to verify, then run task_verify.'
  if (!task.last_verify) return 'Run task_verify.'
  if (task.last_verify.valid === false) return `Run task_verify (${task.last_verify.reason ?? 'previous result is invalid'}).`
  if (freshness?.valid === false) return `Run task_verify (${freshness.reason}).`
  if (task.last_verify.status === 'failed' || task.last_verify.status === 'invalid' || task.last_verify.status === 'empty') {
    return 'Fix the reported failures, then rerun task_verify.'
  }
  if (pendingChecklist(task).length > 0) return 'Finish required checklist items.'
  if (task.last_verify.status === 'passed') return 'Call task_complete.'
  return 'Run task_verify.'
}

export function buildContract(task, { maxChars = 1200, freshness } = {}) {
  const pending = pendingChecklist(task)
  const blockers = activeBlockers(task)
  const verify = task.last_verify
  const passed = (verify?.checks ?? []).filter((check) => check.passed).length
  const total = (verify?.checks ?? []).length
  const lastVerify = verify
    ? `${verify.status} at ${verify.finished_at ?? verify.started_at} (${passed}/${total} checks pass)${verify.valid === false || freshness?.valid === false ? ' [stale]' : ''}`
    : 'none'
  const todoText = task.checklist.length === 0
    ? 'none'
    : `${task.checklist.filter((item) => item.done).length}/${task.checklist.length} done${pending.length > 0 ? `; pending: ${pending.slice(0, 3).map((item) => clip(item.text, 70)).join(' | ')}` : ''}`
  const blockerText = blockers.length > 0 ? blockers.slice(0, 3).map((item) => clip(item.reason, 100)).join(' | ') : 'none'
  const text = [
    '[task-gate]',
    `Task: ${task.id}`,
    `Goal: ${clip(task.goal, 260)}`,
    `Phase: ${task.phase}`,
    `Todos: ${todoText}`,
    `Blockers: ${blockerText}`,
    `Last verify: ${lastVerify}`,
    `Next: ${contractNextAction(task, freshness)}`,
  ].join('\n')
  return clip(text, Math.max(400, Math.min(1200, maxChars)))
}
