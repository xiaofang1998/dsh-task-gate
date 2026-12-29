import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHarness, writeProjectFile, PASS_CHECK, PASS_SCRIPT } from './helpers.js'

function cleanup(h) {
  h.dispose()
  try { fs.rmSync(h.base, { recursive: true, force: true }) } catch {}
}

function status(h, id) {
  return JSON.parse(fs.readFileSync(path.join(h.base, '.dsh', 'tasks', id, 'STATUS.json'), 'utf8'))
}

test('changing a source file while verification is running makes that verification invalid', async () => {
  const h = createHarness()
  try {
    writeProjectFile(h.base, 'src/app.js', 'export const state = "before"\n')
    writeProjectFile(h.base, 'scripts/mutate-check.js', "const fs=require('fs'); fs.appendFileSync('src/app.js','// mutated during verify\\n'); console.log('mutated and exited zero')\n")
    const created = await h.call('task_init', {
      id: 'mutating-check',
      goal: 'Detect concurrent source changes',
      checks: [{ id: 'mutate', command: 'node scripts/mutate-check.js' }],
    })
    await h.call('task_set_phase', { phase: 'verify' })
    const verify = await h.call('task_verify')
    assert.equal(verify.ok, false)
    assert.equal(verify.status, 'invalid')
    assert.equal(verify.valid, false)
    assert.match(verify.text, /modified: src\/app\.js/)
    assert.equal(status(h, created.task_id).last_verify.valid, false)

    const complete = await h.call('task_complete')
    assert.equal(complete.ok, false)
    assert.ok(complete.unmet.some((item) => item.code === 'verification_invalid'))
    assert.notEqual(status(h, created.task_id).phase, 'done')
  } finally {
    cleanup(h)
  }
})

test('a new source file created during verification is included, not silently treated as output', async () => {
  const h = createHarness()
  try {
    writeProjectFile(h.base, 'scripts/generate-check.js', "const fs=require('fs'); fs.mkdirSync('src',{recursive:true}); fs.writeFileSync('src/generated.js','export const generated = true\\n'); console.log('generated')\n")
    const created = await h.call('task_init', {
      id: 'generated-source',
      goal: 'Do not hide generated source',
      checks: [{ id: 'gen', command: 'node scripts/generate-check.js' }],
    })
    await h.call('task_set_phase', { phase: 'verify' })
    const verify = await h.call('task_verify')
    assert.equal(verify.status, 'invalid')
    assert.match(verify.text, /added source files: src\/generated\.js/)
    assert.equal(status(h, created.task_id).last_verify.valid, false)
  } finally {
    cleanup(h)
  }
})

test('task_init suggests package.json test, build and lint scripts without silently running them', async () => {
  const h = createHarness()
  try {
    writeProjectFile(h.base, 'package.json', JSON.stringify({
      scripts: {
        test: 'node scripts/pass-check.js',
        build: 'node scripts/pass-check.js',
        lint: 'node scripts/pass-check.js',
      },
    }, null, 2))
    const created = await h.call('task_init', { id: 'suggestions', goal: 'Use project scripts' })
    assert.equal(created.suggested_checks.length, 3)
    assert.deepEqual(created.suggested_checks.map((item) => item.id), ['check-test', 'check-build', 'check-lint'])
    assert.equal(created.checks.length, 0)

    const accepted = await h.call('task_init', { id: 'suggested-accepted', goal: 'Accept project scripts', use_suggested: true })
    assert.equal(accepted.checks.length, 3)
    assert.deepEqual(accepted.checks.map((item) => item.source), ['suggested', 'suggested', 'suggested'])
  } finally {
    cleanup(h)
  }
})

test('loosening a user-locked gate needs confirmation just like removing it', async () => {
  const h = createHarness({ approvalOutcome: 'rejected' })
  try {
    const created = await h.call('task_init', {
      id: 'loosen-lock',
      goal: 'Protect gate strength',
      checks: [{ id: 'unit', command: PASS_CHECK, expected_exit_code: 0 }],
    })
    await assert.rejects(
      () => h.call('task_gate_set', { update: [{ id: 'unit', expected_exit_code: 1 }] }),
      /did not confirm/,
    )
    assert.equal(status(h, created.task_id).checks[0].expected_exit_code, 0)

    h.approvalState.outcome = 'allowed-once'
    const changed = await h.call('task_gate_set', { update: [{ id: 'unit', expected_exit_code: 1 }] })
    assert.equal(changed.checks[0].expected_exit_code, 1)
    assert.equal(h.approvals.length, 2)
  } finally {
    cleanup(h)
  }
})

test('one session binds one current task at a time while older tasks remain on disk', async () => {
  const h = createHarness()
  try {
    await h.call('task_init', { id: 'first-task', goal: 'First' })
    await h.call('task_init', { id: 'second-task', goal: 'Second' })
    assert.equal((await h.call('task_status')).task_id, 'second-task')
    assert.ok(fs.existsSync(path.join(h.base, '.dsh', 'tasks', 'first-task', 'STATUS.json')))
    assert.equal(status(h, 'first-task').goal, 'First')

    await h.call('task_open', { id: 'first-task' })
    assert.equal((await h.call('task_status')).task_id, 'first-task')
    assert.equal((await h.call('task_open', {})).current_task_id, 'first-task')
  } finally {
    cleanup(h)
  }
})

test('task_verify requires the verify phase and leaves the task untouched otherwise', async () => {
  const h = createHarness()
  try {
    writeProjectFile(h.base, 'scripts/pass-check.js', PASS_SCRIPT)
    const created = await h.call('task_init', { id: 'wrong-phase', goal: 'Phase gate', checks: [{ id: 'pass', command: PASS_CHECK }] })
    const result = await h.call('task_verify')
    assert.equal(result.ok, false)
    assert.equal(result.error, 'wrong_phase')
    const task = status(h, created.task_id)
    assert.equal(task.phase, 'triage')
    assert.equal(task.last_verify, null)
    assert.equal(task.revision, 1)
  } finally {
    cleanup(h)
  }
})
