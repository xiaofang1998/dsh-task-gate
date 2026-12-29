import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHarness, writeProjectFile, PASS_CHECK, READY_CHECK, READY_SCRIPT } from './helpers.js'
import { normalizeConfig } from '../src/config.js'
import { captureScopeBaseline } from '../src/scope.js'

function cleanup(h) {
  h.dispose()
  try { fs.rmSync(h.base, { recursive: true, force: true }) } catch {}
}

function status(h, id) {
  return JSON.parse(fs.readFileSync(path.join(h.base, '.dsh', 'tasks', id, 'STATUS.json'), 'utf8'))
}

test('a commit switch after verification invalidates the old scope', async () => {
  const h = createHarness()
  try {
    writeProjectFile(h.base, 'src/app.js', 'READY\n')
    writeProjectFile(h.base, 'scripts/ready-check.js', READY_SCRIPT)
    h.tools.agentCwd.set(h.sessionId, h.base)
    await h.call('task_init', {
      id: 'commit-switch',
      goal: 'Detect commit switches',
      checks: [{ id: 'ready', command: READY_CHECK }],
    })
    await h.call('task_set_phase', { phase: 'verify' })
    assert.equal((await h.call('task_verify')).ok, true)

    writeProjectFile(h.base, 'src/app.js', 'BROKEN\n')
    fs.mkdirSync(path.join(h.base, 'src'), { recursive: true })
    const git = (...args) => {
      const { execFileSync } = process.getBuiltinModule('node:child_process')
      return execFileSync('git', ['-C', h.base, ...args], { stdio: 'pipe', windowsHide: true })
    }
    git('add', 'src/app.js')
    git('-c', 'user.name=Regression', '-c', 'user.email=regression@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'switch')
    const stale = await h.call('task_status')
    assert.equal(stale.verification_freshness.valid, false)
    const complete = await h.call('task_complete')
    assert.equal(complete.ok, false)
  } finally {
    cleanup(h)
  }
})

test('deleting then restoring a tracked source keeps a re-verifiable path', async () => {
  const h = createHarness()
  try {
    writeProjectFile(h.base, 'src/app.js', 'READY\n')
    writeProjectFile(h.base, 'scripts/ready-check.js', READY_SCRIPT)
    await h.call('task_init', {
      id: 'delete-restore',
      goal: 'Detect deletion and restoration',
      checks: [{ id: 'ready', command: READY_CHECK }],
    })
    await h.call('task_set_phase', { phase: 'verify' })
    assert.equal((await h.call('task_verify')).ok, true)

    fs.unlinkSync(path.join(h.base, 'src/app.js'))
    const missing = await h.call('task_status')
    assert.equal(missing.verification_freshness.valid, false)
    assert.equal((await h.call('task_complete')).ok, false)

    writeProjectFile(h.base, 'src/app.js', 'READY\n')
    await h.call('task_verify')
    const complete = await h.call('task_complete')
    assert.equal(complete.ok, true)
    assert.equal(status(h, 'delete-restore').phase, 'done')
  } finally {
    cleanup(h)
  }
})
test('checklist content changes reset done unless explicitly confirmed, while unchanged items keep progress', async () => {
  const h = createHarness()
  try {
    await h.call('task_init', {
      id: 'checklist-change',
      goal: 'Keep checklist progress honest',
      checklist: [
        { id: 'manual', text: 'Check Windows', done: true },
        { id: 'stable', text: 'Keep existing progress', done: true },
      ],
    })
    const changed = await h.call('task_checklist_set', {
      items: [
        { id: 'manual', text: 'Check Android on device' },
        { id: 'stable', text: 'Keep existing progress' },
      ],
    })
    assert.equal(changed.checklist.find(item => item.id === 'manual').done, false)
    assert.equal(changed.checklist.find(item => item.id === 'stable').done, true)
    const confirmed = await h.call('task_checklist_set', {
      items: [{ id: 'manual', text: 'Check Android on device', done: true }],
    })
    assert.equal(confirmed.checklist[0].done, true)
    const unchanged = await h.call('task_checklist_set', {
      items: [{ id: 'manual', text: 'Check Android on device' }],
    })
    assert.equal(unchanged.checklist[0].done, true)
  } finally {
    cleanup(h)
  }
})
test('non-Git baseline tracks deletion of an old source file and blocks completion and bound goal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-gate-nongit-'))
  const h = createHarness({ projectRoot: root, config: { enforcement: 'hard' }, goalId: 'g1' })
  try {
    const file = writeProjectFile(h.base, 'src/app.js', 'READY\n')
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(file, old, old)
    const created = await h.call('task_init', {
      id: 'nongit-delete',
      goal: 'Verify old non-Git source',
      goal_id: 'g1',
      checks: [{ id: 'ready', command: READY_CHECK }],
    })
    assert.equal(created.scope_coverage.mode, 'baseline')
    await h.call('task_set_phase', { phase: 'verify' })
    assert.equal((await h.call('task_verify')).status, 'passed')
    fs.unlinkSync(file)
    const stale = await h.call('task_status')
    assert.equal(stale.verification_freshness.valid, false)
    assert.equal((await h.call('task_complete')).ok, false)
    const goal = await h.preExecute('update_goal', { action: 'complete', goal_id: 'g1', revision: 1 })
    assert.equal(goal.kind, 'deny')
  } finally {
    cleanup(h)
  }
})
test('non-Git plan files are still tracked when deleted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-gate-nongit-plan-'))
  const h = createHarness({ projectRoot: root })
  try {
    const file = writeProjectFile(h.base, 'src/app.js', 'READY\n')
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(file, old, old)
    await h.call('task_init', {
      id: 'nongit-plan-delete',
      goal: 'Verify planned source',
      checks: [{ id: 'ready', command: READY_CHECK }],
      plan: [{ title: 'Verify', steps: [{ title: 'Check source', files: ['src/app.js'] }] }],
    })
    await h.call('task_set_phase', { phase: 'verify' })
    assert.equal((await h.call('task_verify')).status, 'passed')
    fs.unlinkSync(file)
    assert.equal((await h.call('task_complete')).ok, false)
  } finally {
    cleanup(h)
  }
})
test('incomplete non-Git baseline scan reports coverage limits and asks for key files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-gate-nongit-limit-'))
  const h = createHarness({ projectRoot: root })
  try {
    writeProjectFile(h.base, 'src/old.js', 'old\n')
    await h.call('task_init', {
      id: 'nongit-limit',
      goal: 'Report incomplete baseline coverage',
      checks: [{ id: 'pass', command: PASS_CHECK }],
    })
    const task = JSON.parse(fs.readFileSync(path.join(h.base, '.dsh', 'tasks', 'nongit-limit', 'STATUS.json'), 'utf8'))
    const baseline = captureScopeBaseline(h.base, task, normalizeConfig({}), 1)
    assert.equal(baseline.truncated, true)
    await h.call('task_set_phase', { phase: 'verify' })
    const verify = await h.call('task_verify')
    assert.equal(verify.status, 'passed')
    assert.match(verify.coverage_warning, /Scope coverage limited/)
    assert.match(verify.text, /Scope coverage limited/)
    assert.ok(verify.next_actions.some(action => action.includes('plan steps')))
    const status = await h.call('task_status')
    assert.match(status.text, /Scope coverage limited/)
  } finally {
    cleanup(h)
  }
})
test('non-Git file copied with an old timestamp is tracked and deletion invalidates verification', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'task-gate-copy-old-'))
  const root = path.join(parent, 'workspace')
  fs.mkdirSync(root)
  const h = createHarness({ projectRoot: root, config: { enforcement: 'hard' }, goalId: 'g1' })
  try {
    const date = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000)
    const source = writeProjectFile(parent, 'release/app.js', 'READY\n')
    fs.utimesSync(source, date, date)
    await h.call('task_init', {
      id: 'copy-old',
      goal: 'Track copied old source',
      goal_id: 'g1',
      checks: [{ id: 'ready', command: READY_CHECK }],
    })
    const target = path.join(root, 'src/app.js')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.cpSync(source, target, { preserveTimestamps: true })
    await h.call('task_set_phase', { phase: 'verify' })
    assert.equal((await h.call('task_verify')).status, 'passed')
    assert.equal((await h.call('task_status')).verification_freshness.valid, true)
    fs.unlinkSync(target)
    const stale = await h.call('task_status')
    assert.equal(stale.verification_freshness.valid, false)
    assert.equal((await h.call('task_complete')).ok, false)
    assert.equal((await h.preExecute('update_goal', { action: 'complete', goal_id: 'g1', revision: 1 })).kind, 'deny')
    fs.cpSync(source, target, { preserveTimestamps: true })
    assert.equal((await h.call('task_verify')).status, 'passed')
    assert.equal((await h.call('task_complete')).ok, true)
    assert.equal((await h.preExecute('update_goal', { action: 'complete', goal_id: 'g1', revision: 1 })).kind, 'allow')
  } finally {
    cleanup(h)
    fs.rmSync(parent, { recursive: true, force: true })
  }
})
test('non-Git same-size same-timestamp replacement invalidates verification and re-verifies cleanly', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'task-gate-same-meta-'))
  const root = path.join(parent, 'workspace')
  fs.mkdirSync(root)
  const h = createHarness({ projectRoot: root, config: { enforcement: 'hard' }, goalId: 'g1' })
  try {
    const date = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000)
    const ready = writeProjectFile(parent, 'ready.js', 'READY')
    const wrong = writeProjectFile(parent, 'wrong.js', 'WRONG')
    fs.utimesSync(ready, date, date)
    fs.utimesSync(wrong, date, date)
    const target = writeProjectFile(root, 'src/app.js', 'READY')
    fs.utimesSync(target, date, date)
    await h.call('task_init', {
      id: 'same-meta',
      goal: 'Detect same metadata replacement',
      goal_id: 'g1',
      checks: [{ id: 'ready', command: READY_CHECK }],
    })
    await h.call('task_set_phase', { phase: 'verify' })
    assert.equal((await h.call('task_verify')).status, 'passed')
    assert.equal((await h.call('task_status')).verification_freshness.valid, true)
    fs.copyFileSync(wrong, target)
    fs.utimesSync(target, date, date)
    const stale = await h.call('task_status')
    assert.equal(stale.verification_freshness.valid, false)
    assert.equal((await h.call('task_complete')).ok, false)
    assert.equal((await h.preExecute('update_goal', { action: 'complete', goal_id: 'g1', revision: 1 })).kind, 'deny')
    fs.copyFileSync(ready, target)
    fs.utimesSync(target, date, date)
    assert.equal((await h.call('task_verify')).status, 'passed')
    assert.equal((await h.call('task_complete')).ok, true)
  } finally {
    cleanup(h)
    fs.rmSync(parent, { recursive: true, force: true })
  }
})
test('changing a non-Git source after task_complete blocks bound goal completion', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-gate-post-complete-'))
  const h = createHarness({ projectRoot: root, config: { enforcement: 'hard' }, goalId: 'g1' })
  try {
    const date = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000)
    const target = writeProjectFile(root, 'src/app.js', 'READY')
    fs.utimesSync(target, date, date)
    await h.call('task_init', {
      id: 'post-complete',
      goal: 'Block stale goal completion',
      goal_id: 'g1',
      checks: [{ id: 'ready', command: READY_CHECK }],
    })
    await h.call('task_set_phase', { phase: 'verify' })
    assert.equal((await h.call('task_verify')).status, 'passed')
    assert.equal((await h.call('task_complete')).ok, true)
    fs.writeFileSync(target, 'WRONG', 'utf8')
    fs.utimesSync(target, date, date)
    const goal = await h.preExecute('update_goal', { action: 'complete', goal_id: 'g1', revision: 1 })
    assert.equal(goal.kind, 'deny')
    assert.match(goal.reason, /completion_stale/)
  } finally {
    cleanup(h)
  }
})

// Regression: task_status must use the same content-based scope check as final acceptance.
async function assertStatusMatchesFinal(h, expectedValid, { complete = true } = {}) {
  const status = await h.call('task_status')
  const goal = await h.preExecute('update_goal', { action: 'complete', goal_id: 'g1', revision: 1 })
  assert.equal(status.verification_freshness.valid, expectedValid)
  assert.equal(status.verification_passed, expectedValid)
  assert.equal(goal.kind, expectedValid ? 'allow' : 'deny')
  if (!complete) return { status, goal }
  const completeResult = await h.call('task_complete')
  assert.equal(completeResult.ok, expectedValid)
  return { status, complete: completeResult, goal }
}

async function setupFreshnessCase(t, prefix) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const root = path.join(parent, 'workspace')
  fs.mkdirSync(root)
  const h = createHarness({ projectRoot: root, config: { enforcement: 'hard' }, goalId: 'g1' })
  t.after(() => { cleanup(h); fs.rmSync(parent, { recursive: true, force: true }) })
  const date = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000)
  const source = writeProjectFile(root, 'src/app.js', 'READY\n')
  fs.utimesSync(source, date, date)
  await h.call('task_init', {
    id: prefix,
    goal: 'Status agrees with final acceptance',
    goal_id: 'g1',
    checks: [{ id: 'ready', command: READY_CHECK }],
  })
  await h.call('task_set_phase', { phase: 'verify' })
  assert.equal((await h.call('task_verify')).status, 'passed')
  return { h, root, source, date }
}

test('non-Git task_status stays valid after mtime-only touch and unchanged re-save', async t => {
  const { h, source, date } = await setupFreshnessCase(t, 'status-metadata-only')
  const later = new Date(date.getTime() + 30_000)
  fs.utimesSync(source, later, later)
  let state = await assertStatusMatchesFinal(h, true, { complete: false })
  assert.equal(state.status.verification_freshness.reason, 'current')
  fs.writeFileSync(source, 'READY\n', 'utf8')
  fs.utimesSync(source, date, date)
  state = await assertStatusMatchesFinal(h, true)
  assert.equal(state.status.verification_freshness.reason, 'current')
})
test('non-Git task_status detects a new source file with an old timestamp', async t => {
  const { h, root, date } = await setupFreshnessCase(t, 'status-new-old')
  const added = writeProjectFile(root, 'src/legacy.js', 'export const legacy = true\n')
  fs.utimesSync(added, date, date)
  let state = await assertStatusMatchesFinal(h, false)
  assert.equal(state.status.verification_freshness.reason, 'scope_changed')
  assert.equal(state.status.scope_coverage.mode, 'baseline')
  fs.rmSync(added)
  state = await assertStatusMatchesFinal(h, true)
})
test('non-Git task_status detects changed and deleted sources then recovers after re-verify', async t => {
  const { h, source, date } = await setupFreshnessCase(t, 'status-changed-deleted')
  fs.writeFileSync(source, 'WRONG\n', 'utf8')
  fs.utimesSync(source, date, date)
  let state = await assertStatusMatchesFinal(h, false)
  assert.equal(state.status.verification_freshness.reason, 'scope_changed')
  fs.writeFileSync(source, 'READY\n', 'utf8')
  fs.utimesSync(source, date, date)
  state = await assertStatusMatchesFinal(h, true, { complete: false })
  assert.equal(state.status.verification_freshness.reason, 'current')
  fs.rmSync(source)
  state = await assertStatusMatchesFinal(h, false)
  assert.equal(state.status.verification_freshness.reason, 'scope_changed')
  writeProjectFile(path.dirname(source), path.basename(source), 'READY\n')
  fs.utimesSync(source, date, date)
  await h.call('task_set_phase', { phase: 'verify' })
  assert.equal((await h.call('task_verify')).status, 'passed')
  state = await assertStatusMatchesFinal(h, true)
  assert.equal(state.status.verification_freshness.reason, 'current')
})
test('non-Git source change after task_status reports a completed task as stale', async t => {
  const { h, source, date } = await setupFreshnessCase(t, 'status-after-complete')
  let state = await assertStatusMatchesFinal(h, true)
  assert.equal(state.complete.ok, true)
  state = await assertStatusMatchesFinal(h, true, { complete: false })
  assert.equal(state.status.phase, 'done')
  fs.writeFileSync(source, 'WRONG\n', 'utf8')
  fs.utimesSync(source, date, date)
  state = await assertStatusMatchesFinal(h, false, { complete: false })
  assert.equal(state.status.verification_freshness.reason, 'scope_changed')
  assert.match(state.goal.reason, /completion_stale/)
})
test('non-Git completion state is unchanged when only the source mtime changes after complete', async t => {
  const { h, source, date } = await setupFreshnessCase(t, 'status-post-complete-touch')
  assert.equal((await h.call('task_complete')).ok, true)
  const later = new Date(date.getTime() + 30_000)
  fs.utimesSync(source, later, later)
  const state = await assertStatusMatchesFinal(h, true, { complete: false })
  assert.equal(state.status.phase, 'done')
})
