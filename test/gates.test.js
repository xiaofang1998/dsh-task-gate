import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHarness, writeProjectFile, PASS_CHECK, PASS_SCRIPT, OUTPUT_CHECK, OUTPUT_SCRIPT, EXIT3_CHECK, EXIT3_SCRIPT } from './helpers.js'

function cleanup(h) {
  h.dispose()
  try { fs.rmSync(h.base, { recursive: true, force: true }) } catch {}
}

function status(h, id) {
  return JSON.parse(fs.readFileSync(path.join(h.base, '.dsh', 'tasks', id, 'STATUS.json'), 'utf8'))
}

test('verification binds file content, acceptance criteria and gate config; declared outputs are excluded', async () => {
  const h = createHarness()
  try {
    writeProjectFile(h.base, 'src/app.js', 'console.log("source")\n')
    writeProjectFile(h.base, 'scripts/output-check.js', OUTPUT_SCRIPT)
    const created = await h.call('task_init', {
      id: 'bound-scope',
      goal: 'Bind acceptance scope',
      acceptance: ['source is ready'],
      checks: [{ id: 'main', command: OUTPUT_CHECK, output_match: 'artifact ok', output_globs: ['reports/**'] }],
      checklist: [{ id: 'todo', text: 'Ready', done: true }],
    })
    assert.equal(created.revision, 1)
    await h.call('task_set_phase', { phase: 'verify' })
    const pass = await h.call('task_verify')
    assert.equal(pass.ok, true)
    const verified = status(h, created.task_id)
    assert.deepEqual(verified.last_verify.output_files, ['reports/out.txt'])
    assert.equal(verified.last_verify.valid, true)

    writeProjectFile(h.base, 'src/new.js', 'export const created = true\n')
    const stale = await h.call('task_status')
    assert.equal(stale.verification_freshness.valid, false)
    assert.equal(stale.verification_freshness.reason, 'scope_changed')

    const afterGateAdd = await h.call('task_gate_set', {
      add: [{ id: 'extra', command: PASS_CHECK }],
    })
    assert.equal(afterGateAdd.last_verify.status, 'passed')
    assert.equal(afterGateAdd.last_verify.valid, false)
    assert.equal(afterGateAdd.verification_freshness.valid, false)

    const verifyAfterGate = await h.call('task_verify')
    assert.equal(verifyAfterGate.ok, true)
    const taskDir = path.join(h.base, '.dsh', 'tasks', created.task_id)
    fs.appendFileSync(path.join(taskDir, 'TASK.md'), '\n## Extra acceptance criterion\n\nKeep this in scope.\n')
    const acceptanceStale = await h.call('task_status')
    assert.equal(acceptanceStale.verification_freshness.valid, false, 'TASK.md acceptance changes invalidate old results')

    const verifyAfterAcceptance = await h.call('task_verify')
    assert.equal(verifyAfterAcceptance.ok, true)
    const completed = await h.call('task_complete')
    assert.equal(completed.ok, true)
    assert.equal(completed.phase, 'done')
    assert.match(fs.readFileSync(path.join(taskDir, 'COMPLETED.md'), 'utf8'), /reports\/out\.txt is excluded|Verification evidence/)
  } finally {
    cleanup(h)
  }
})

test('expected revision is checked before concurrent updates', async () => {
  const h = createHarness()
  try {
    const created = await h.call('task_init', { id: 'revision-check', goal: 'Check revision' })
    await h.call('task_plan_update', {
      expected_revision: 1,
      phases: [{ id: 'p1', title: 'Phase one', steps: [{ id: 's1', title: 'Step one', files: ['a.js'] }] }],
    })
    await assert.rejects(
      () => h.call('task_checklist_set', { expected_revision: 1, items: [{ id: 'x', text: 'stale writer' }] }),
      (error) => error.code === 'revision_conflict',
    )
    const current = status(h, created.task_id)
    assert.equal(current.revision, 2)
    assert.equal(current.checklist.length, 0)
  } finally {
    cleanup(h)
  }
})

test('blockers pause phase changes and resolving the last blocker restores the previous phase', async () => {
  const h = createHarness()
  try {
    const created = await h.call('task_init', { id: 'blocked-task', goal: 'Block and resume' })
    await h.call('task_set_phase', { phase: 'explore' })
    const blocked = await h.call('task_block', { reason: 'Waiting for API credentials' })
    assert.equal(blocked.phase, 'blocked')
    assert.equal(blocked.blockers.length, 1)
    await assert.rejects(() => h.call('task_set_phase', { phase: 'verify' }), (error) => error.code === 'blocked')
    const resolved = await h.call('task_block', { resolved: true })
    assert.equal(resolved.phase, 'explore')
    assert.equal(resolved.blockers.length, 0)
    assert.equal(status(h, created.task_id).blockers[0].resolved_at !== null, true)

    await h.call('task_set_phase', { phase: 'plan' })
    await h.call('task_set_phase', { phase: 'triage' })
    const backwards = await h.call('task_status')
    assert.equal(backwards.phase, 'triage')
  } finally {
    cleanup(h)
  }
})

test('waiver is disabled by default, and records waived separately when configured', async () => {
  const disabled = createHarness()
  try {
    await disabled.call('task_init', { id: 'waiver-off', goal: 'Need verification' })
    await disabled.call('task_set_phase', { phase: 'verify' })
    const denied = await disabled.call('task_complete', { waive: true, waiver_reason: 'user asked to skip' })
    assert.equal(denied.ok, false)
    assert.equal(denied.error, 'waiver_not_allowed')
    assert.equal(status(disabled, 'waiver-off').phase, 'verify')
  } finally {
    cleanup(disabled)
  }

  const allowed = createHarness({ config: { allow_waiver: true } })
  try {
    await allowed.call('task_init', { id: 'waiver-on', goal: 'Skip with a recorded reason' })
    await allowed.call('task_set_phase', { phase: 'verify' })
    const noReason = await allowed.call('task_complete', { waive: true })
    assert.equal(noReason.ok, false)
    assert.equal(noReason.error, 'waiver_reason_required')
    const waived = await allowed.call('task_complete', { waive: true, waiver_reason: 'User explicitly requested a docs-only skip' })
    assert.equal(waived.ok, true)
    assert.equal(waived.phase, 'done')
    assert.equal(waived.completion.verification, 'waived')
    const current = status(allowed, 'waiver-on')
    assert.equal(current.completion.verification, 'waived')
    assert.equal(current.completion.waiver_reason, 'User explicitly requested a docs-only skip')
    const completedMd = fs.readFileSync(path.join(allowed.base, '.dsh', 'tasks', 'waiver-on', 'COMPLETED.md'), 'utf8')
    assert.match(completedMd, /not a passed verification/)
    assert.match(completedMd, /User explicitly requested a docs-only skip/)
  } finally {
    cleanup(allowed)
  }
})

test('hard goal enforcement also rejects a completion when verification is stale', async () => {
  const h = createHarness({ config: { enforcement: 'hard' }, goalId: 'goal-stale' })
  try {
    writeProjectFile(h.base, 'src/app.js', 'export const ready = true\n')
    writeProjectFile(h.base, 'scripts/pass-check.js', PASS_SCRIPT)
    await h.call('task_init', {
      id: 'stale-goal',
      goal: 'Gate a goal on fresh verification',
      checks: [{ id: 'pass', command: PASS_CHECK }],
      goal_id: 'goal-stale',
    })
    await h.call('task_set_phase', { phase: 'verify' })
    assert.equal((await h.call('task_verify')).ok, true)
    assert.equal((await h.preExecute('update_goal', { action: 'complete', goal_id: 'goal-stale' })).kind, 'allow')

    writeProjectFile(h.base, 'src/app.js', 'export const ready = false\n')
    const blocked = await h.preExecute('update_goal', { action: 'complete', goal_id: 'goal-stale' })
    assert.equal(blocked.kind, 'deny')
    assert.match(blocked.reason, /verification_stale/)
  } finally {
    cleanup(h)
  }
})

test('a gate where expected exit code or output match is changed is still a gate', async () => {
  const h = createHarness()
  try {
    writeProjectFile(h.base, 'scripts/pass-check.js', PASS_SCRIPT)
    writeProjectFile(h.base, 'scripts/exit3.js', EXIT3_SCRIPT)
    await h.call('task_init', {
      id: 'gate-shape',
      goal: 'Record commands',
      checks: [
        { id: 'one', command: PASS_CHECK, expected_exit_code: 0 },
        { id: 'two', command: EXIT3_CHECK, expected_exit_code: 3, output_match: '^42$' },
      ],
    })
    await h.call('task_set_phase', { phase: 'verify' })
    const verify = await h.call('task_verify')
    assert.equal(verify.ok, true)
    assert.equal(verify.passed, 2)
  } finally {
    cleanup(h)
  }
})
