import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHarness, makeTempProject, writeProjectFile, setGoal, READY_CHECK, READY_SCRIPT, PASS_CHECK, PASS_SCRIPT } from './helpers.js'

function cleanup(h) {
  h.dispose()
  try { fs.rmSync(h.base, { recursive: true, force: true }) } catch {}
}

function parseStatus(h, id) {
  return JSON.parse(fs.readFileSync(path.join(h.base, '.dsh', 'tasks', id, 'STATUS.json'), 'utf8'))
}

test('full lifecycle: create, plan, fail, fix, pass, invalidate, reverify, complete, restore', async () => {
  const h = createHarness()
  try {
    writeProjectFile(h.base, 'src/app.js', 'console.log("not ready yet")\n')
    writeProjectFile(h.base, 'scripts/ready-check.js', READY_SCRIPT)
    writeProjectFile(h.base, 'scripts/pass-check.js', PASS_SCRIPT)

    const created = await h.call('task_init', {
      goal: 'Ship the READY feature',
      constraints: ['No new dependencies'],
      acceptance: ['src/app.js prints READY', 'the ready gate passes'],
      checks: [{ id: 'ready', label: 'Ready check', command: READY_CHECK, expected_exit_code: 0, output_match: 'all good' }],
      checklist: [{ id: 'impl', text: 'Implement READY', done: false }],
      plan: [{ id: 'build', title: 'Build', steps: [{ id: 's1', title: 'Implement', files: ['src/app.js'], completion: 'READY output' }] }],
    })
    const id = created.task_id
    assert.equal(created.phase, 'triage')
    assert.equal(created.revision, 1)
    for (const name of ['TASK.md', 'PLAN.md', 'STATUS.json']) {
      assert.ok(fs.existsSync(path.join(h.base, '.dsh', 'tasks', id, name)), `${name} exists`)
    }
    assert.match(fs.readFileSync(path.join(h.base, '.dsh', 'tasks', id, 'TASK.md'), 'utf8'), /Ship the READY feature/)

    const planned = await h.call('task_plan_update', {
      expected_revision: 1,
      phases: [{
        id: 'build',
        title: 'Build and verify',
        steps: [{ id: 's1', title: 'Implement READY', files: ['src/app.js'], completion: 'prints READY', status: 'in_progress' }],
      }],
    })
    assert.equal(planned.revision, 2)
    assert.match(fs.readFileSync(path.join(h.base, '.dsh', 'tasks', id, 'PLAN.md'), 'utf8'), /Build and verify/)

    const verifyPhase = await h.call('task_set_phase', { phase: 'verify', expected_revision: 2 })
    assert.equal(verifyPhase.phase, 'verify')
    assert.equal(verifyPhase.revision, 3)

    const firstVerify = await h.call('task_verify', { expected_revision: 3 })
    assert.equal(firstVerify.ok, false)
    assert.equal(firstVerify.status, 'failed')
    assert.equal(firstVerify.failed[0].id, 'ready')
    assert.equal(firstVerify.failed[0].exit_code, 1)
    assert.match(firstVerify.text, /not ready/)
    assert.equal(parseStatus(h, id).last_verify.status, 'failed')

    writeProjectFile(h.base, 'src/app.js', 'console.log("READY")\n')
    const checked = await h.call('task_checklist_set', {
      expected_revision: 4,
      items: [{ id: 'impl', text: 'Implement READY', done: true }],
    })
    assert.equal(checked.checklist[0].done, true)

    const secondVerify = await h.call('task_verify', { expected_revision: 5 })
    assert.equal(secondVerify.ok, true)
    assert.equal(secondVerify.status, 'passed')
    assert.equal(secondVerify.passed, 1)
    assert.equal(secondVerify.failed.length, 0)
    assert.match(secondVerify.text, /Scope hash/)
    assert.ok(h.tools.calls.length >= 2, 'checks ran through the DSH tool service')
    const firstCallArgs = JSON.parse(h.tools.calls[0].arguments)
    assert.equal(firstCallArgs.workdir, h.base, 'verification runs in the project root')
    assert.ok(['pwsh', 'bash'].includes(h.tools.calls[0].name))

    const verifiedRevision = secondVerify.revision ?? parseStatus(h, id).revision
    writeProjectFile(h.base, 'src/app.js', 'console.log("READY")\n// relevant change after verification\n')
    const staleStatus = await h.call('task_status')
    assert.equal(staleStatus.verification_freshness.valid, false)
    assert.equal(staleStatus.verification_freshness.reason, 'scope_changed')
    assert.equal(staleStatus.verification_passed, false)

    const blockedComplete = await h.call('task_complete', { expected_revision: verifiedRevision })
    assert.equal(blockedComplete.ok, false)
    assert.ok(blockedComplete.unmet.some((item) => item.code === 'verification_stale'))
    assert.notEqual(parseStatus(h, id).phase, 'done')

    const thirdVerify = await h.call('task_verify', { expected_revision: parseStatus(h, id).revision })
    assert.equal(thirdVerify.ok, true)
    assert.notEqual(thirdVerify.scope_hash, secondVerify.scope_hash)

    const resumed = h.newSession()
    const opened = await h.call('task_open', { id }, resumed)
    assert.equal(opened.task_id, id)
    assert.equal(opened.phase, 'verify')
    assert.equal(opened.last_verify.status, 'passed')
    assert.equal(h.contract(resumed).includes(id), true)

    const completed = await h.call('task_complete', { expected_revision: parseStatus(h, id).revision }, resumed)
    assert.equal(completed.ok, true)
    assert.equal(completed.phase, 'done')
    assert.equal(completed.completion.verification, 'passed')
    const status = parseStatus(h, id)
    assert.equal(status.phase, 'done')
    assert.equal(status.completion.verification, 'passed')
    assert.ok(fs.existsSync(path.join(h.base, '.dsh', 'tasks', id, 'COMPLETED.md')))
    const completedMd = fs.readFileSync(path.join(h.base, '.dsh', 'tasks', id, 'COMPLETED.md'), 'utf8')
    assert.match(completedMd, /Verification evidence/)
    assert.match(completedMd, /PASS/)
    assert.match(completedMd, new RegExp(thirdVerify.scope_hash))
    assert.match(h.contract(resumed), /Phase: done/)

    await assert.rejects(() => h.call('task_set_phase', { phase: 'implement' }, resumed), /already done/)
  } finally {
    cleanup(h)
  }
})

test('parallel tasks in one project stay isolated and can be opened independently', async () => {
  const h = createHarness()
  try {
    const sessionB = h.newSession()
    const a = await h.call('task_init', { id: 'task-a', goal: 'Task A', checklist: [{ id: 'a1', text: 'A item' }] })
    const b = await h.call('task_init', { id: 'task-b', goal: 'Task B', checklist: [{ id: 'b1', text: 'B item' }] }, sessionB)
    assert.notEqual(a.task_id, b.task_id)
    assert.equal(parseStatus(h, 'task-a').goal, 'Task A')
    assert.equal(parseStatus(h, 'task-b').goal, 'Task B')

    await h.call('task_checklist_set', { items: [{ id: 'a1', text: 'A item', done: true }] })
    const statusA = await h.call('task_status')
    const statusB = await h.call('task_status', {}, sessionB)
    assert.equal(statusA.checklist[0].done, true)
    assert.equal(statusB.checklist[0].done, false)
    assert.equal(statusB.goal, 'Task B')

    const reopened = await h.call('task_open', { id: 'task-a' }, sessionB)
    assert.equal(reopened.task_id, 'task-a')
    assert.equal((await h.call('task_status', {}, sessionB)).goal, 'Task A')
    assert.equal(parseStatus(h, 'task-b').goal, 'Task B')
  } finally {
    cleanup(h)
  }
})

test('empty checks cannot produce a passing completion', async () => {
  const h = createHarness()
  try {
    const created = await h.call('task_init', { id: 'empty-task', goal: 'No checks yet' })
    await h.call('task_set_phase', { phase: 'verify' })
    const verify = await h.call('task_verify')
    assert.equal(verify.ok, false)
    assert.equal(verify.error, 'no_checks')
    assert.equal(parseStatus(h, created.task_id).last_verify.status, 'empty')
    const complete = await h.call('task_complete')
    assert.equal(complete.ok, false)
    assert.ok(complete.unmet.some((item) => item.code === 'no_checks'))
    assert.notEqual(parseStatus(h, created.task_id).phase, 'done')
  } finally {
    cleanup(h)
  }
})

test('task_set_phase cannot write done directly', async () => {
  const h = createHarness()
  try {
    const created = await h.call('task_init', { id: 'direct-done', goal: 'No shortcuts' })
    await assert.rejects(() => h.call('task_set_phase', { phase: 'done' }), /only by task_complete/)
    assert.equal(parseStatus(h, created.task_id).phase, 'triage')
  } finally {
    cleanup(h)
  }
})

test('hard enforcement blocks bound update_goal(complete) until the same gate passes, and allows other actions', async () => {
  const h = createHarness({ config: { enforcement: 'hard' }, goalId: 'goal-1' })
  try {
    const created = await h.call('task_init', {
      id: 'goal-task',
      goal: 'Finish a goal through the gate',
      checks: [{ id: 'pass', command: PASS_CHECK }],
      goal_id: 'goal-1',
    })
    const status = parseStatus(h, created.task_id)
    assert.deepEqual(status.goal_bindings.map((item) => [item.session_id, item.goal_id]), [[h.sessionId, 'goal-1']])

    const before = await h.preExecute('update_goal', { action: 'complete', goal_id: 'goal-1', revision: 1 })
    assert.equal(before.kind, 'deny')
    assert.match(before.reason, /task-gate blocked update_goal/)

    const pause = await h.preExecute('update_goal', { action: 'pause', goal_id: 'goal-1', revision: 1 })
    assert.equal(pause.kind, 'allow')
    const otherGoal = await h.preExecute('update_goal', { action: 'complete', goal_id: 'goal-other', revision: 1 })
    assert.equal(otherGoal.kind, 'allow')

    await h.call('task_set_phase', { phase: 'verify' })
    const verify = await h.call('task_verify')
    assert.equal(verify.ok, true)
    const after = await h.preExecute('update_goal', { action: 'complete', goal_id: 'goal-1', revision: 1 })
    assert.equal(after.kind, 'allow')
  } finally {
    cleanup(h)
  }
})

test('task_bind_goal records the session and goal, and soft mode does not block update_goal', async () => {
  const h = createHarness({ config: { enforcement: 'soft' }, goalId: 'goal-2' })
  try {
    const created = await h.call('task_init', { id: 'bind-later', goal: 'Bind later', checks: [{ id: 'pass', command: PASS_CHECK }] })
    const bound = await h.call('task_bind_goal', { goal_id: 'goal-2' })
    assert.deepEqual(bound.goal_bindings.map((item) => [item.session_id, item.goal_id]), [[h.sessionId, 'goal-2']])
    const soft = await h.preExecute('update_goal', { action: 'complete', goal_id: 'goal-2', revision: 1 })
    assert.equal(soft.kind, 'allow')
    assert.equal(parseStatus(h, created.task_id).phase, 'triage')
  } finally {
    cleanup(h)
  }
})

test('removing or loosening a user-locked gate requires approval and rejection changes nothing', async () => {
  const h = createHarness({ approvalOutcome: 'rejected' })
  try {
    const created = await h.call('task_init', {
      id: 'locked-gate',
      goal: 'Keep user gates',
      checks: [{ id: 'unit', command: PASS_CHECK, expected_exit_code: 0, source: 'user' }],
    })
    await assert.rejects(() => h.call('task_gate_set', { remove: ['unit'] }), /did not confirm/)
    assert.equal(parseStatus(h, created.task_id).checks.length, 1)
    assert.equal(h.approvals.length, 1)

    h.approvalState.outcome = 'allowed-once'
    const removed = await h.call('task_gate_set', { remove: ['unit'] })
    assert.equal(removed.checks.length, 0)
    assert.equal(h.approvals.length, 2)
  } finally {
    cleanup(h)
  }
})

test('disabled switch registers no tools, prompt section or pre-execute listener', () => {
  const h = createHarness({ config: { enabled: false } })
  try {
    assert.equal(h.tools.defs.size, 0)
    assert.equal(h.sections.length, 0)
    assert.equal(h.listeners.length, 0)
  } finally {
    cleanup(h)
  }
})

test('contract is only injected for a bound session and stays within 1200 characters', async () => {
  const h = createHarness()
  try {
    const unbound = h.newSession()
    assert.equal(h.contract(unbound), '')
    const longGoal = 'x'.repeat(5000)
    const created = await h.call('task_init', {
      id: 'contract-task',
      goal: longGoal,
      checklist: Array.from({ length: 12 }, (_, index) => ({ id: `todo-${index}`, text: `Very long checklist item ${index} ${'y'.repeat(100)}` })),
    })
    const text = h.contract()
    assert.ok(text.length <= 1200, `contract length ${text.length}`)
    assert.ok([...text].length <= 1200)
    assert.match(text, /\[task-gate\]/)
    assert.match(text, new RegExp(created.task_id))
    for (const field of ['Goal:', 'Phase:', 'Todos:', 'Blockers:', 'Last verify:', 'Next:']) assert.ok(text.includes(field), field)
  } finally {
    cleanup(h)
  }
})

test('project root is the nearest git root even when the session starts in a subdirectory', async () => {
  const base = makeTempProject()
  const subdir = path.join(base, 'packages', 'app')
  fs.mkdirSync(subdir, { recursive: true })
  const h = createHarness({ projectRoot: base, cwd: subdir })
  try {
    const created = await h.call('task_init', { id: 'nested-cwd', goal: 'Find git root' })
    assert.equal(created.project_root, base)
    assert.ok(fs.existsSync(path.join(base, '.dsh', 'tasks', 'nested-cwd', 'STATUS.json')))
    assert.equal(fs.existsSync(path.join(subdir, '.dsh')), false)
  } finally {
    cleanup(h)
  }
})
