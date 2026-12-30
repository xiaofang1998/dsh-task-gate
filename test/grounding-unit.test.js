import {newExecutionState,observeSessionEvent} from '../src/grounding/ledger.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { analyzeToolResult } from '../src/grounding/classify.js'
import path from 'node:path'
import {
  createGroundingHarness, cleanupProject, tempGroundingProject, results,
} from './grounding-helpers.js'
import { normalizeExecutionGrounding, DEFAULT_EXECUTION_GROUNDING } from '../src/grounding/config.js'
import { classifyIntent, isPlanningOnly, detectToolFailureClaims } from '../src/grounding/claims.js'

function setup(t, options = {}) {
  const root = options.root ?? tempGroundingProject()
  const h = createGroundingHarness({ ...options, root })
  t.after(() => {
    h.dispose()
    if (!options.keepRoot) cleanupProject(root)
  })
  return h
}

function feedback(h, index = -1) {
  const message = h.steered.at(index)
  assert.ok(message, 'expected a steer message')
  return message.content.map((block) => block.text ?? '').join('\n')
}

test('config: defaults and validation bounds support off/observe/auto', () => {
  assert.deepEqual(normalizeExecutionGrounding(undefined), { ...DEFAULT_EXECUTION_GROUNDING })
  assert.equal(normalizeExecutionGrounding({ recovery_mode: 'observe' }).recovery_mode, 'observe')
  assert.equal(normalizeExecutionGrounding({ recovery_mode: 'off' }).recovery_mode, 'off')
  assert.throws(() => normalizeExecutionGrounding({ recovery_mode: 'always' }), /recovery_mode/)
  assert.throws(() => normalizeExecutionGrounding({ max_recoveries_per_turn: 11 }), /max_recoveries_per_turn/)
  assert.throws(() => normalizeExecutionGrounding({ max_feedback_chars: 80 }), /max_feedback_chars/)
  assert.throws(() => normalizeExecutionGrounding({ enabled: 'yes' }), /enabled/)
})

test('1. claimed read failure without a call triggers one concrete correction', async (t) => {
  const h = setup(t)
  await h.startTurn('请修复 index.js 并读取验证。')
  h.assistant('我刚刚读取文件失败，无法读取 index.js。')
  await h.turnStopping()
  assert.equal(h.steered.length, 1)
  const text = feedback(h)
  assert.match(text, /未记录到/)
  assert.match(text, /read/)
  assert.match(text, /当前可用工具包括/)
  assert.equal(h.steered[0].source.kind, 'execution-grounding')
  assert.match(h.steered[0].source.form, /notice/)
  assert.match(h.steered[0].source.summary, /unverified_tool_failure/)
  await h.turnStopping()
  assert.equal(h.steered.length, 1, 'one recovery per turn')
  const snapshot = h.service().snapshot(h.session)
  assert.equal(snapshot.recoveries, 1)
  assert.equal(snapshot.lastRecovery.type, 'unverified_tool_failure')
})

test('2. claimed all-tools failure is contradicted by a normal tool result', async (t) => {
  const h = setup(t)
  await h.startTurn('请修复 index.js 并确认工具状态。')
  await h.execute('read', { path: 'index.js' }, results.read('ok'))
  h.assistant('所有工具都不可用，客户端工具分发错误。')
  await h.turnStopping()
  assert.equal(h.steered.length, 1)
  const text = feedback(h)
  assert.match(text, /已有工具正常返回/)
  assert.match(text, /read/)
  assert.match(text, /没有证据表明所有工具不可用/)
})

test('3. claimed write failure without any write attempt is corrected', async (t) => {
  const h = setup(t)
  await h.startTurn('请修改 index.js 中的错误。')
  h.assistant('文件写入失败，无法保存 index.js。')
  await h.turnStopping()
  assert.equal(h.steered.length, 1)
  const text = feedback(h)
  assert.match(text, /写入|write/)
  assert.match(text, /未记录到/)
})

test('4. test-pass claim is rejected when the actual test failed, and accepted after a pass', async (t) => {
  const failed = setup(t)
  await failed.startTurn('请修复 index.js 并运行测试。')
  await failed.execute('pwsh', { command: 'npm test' }, results.shell(1, '1 failed'))
  failed.assistant('测试全部通过。')
  await failed.turnStopping()
  assert.equal(failed.steered.length, 1)
  assert.match(feedback(failed), /测试记录为失败/)
  assert.match(feedback(failed), /exit 1/)

  const passed = setup(t)
  await passed.startTurn('请修复 index.js 并运行测试。')
  await passed.execute('edit', { path: 'index.js' }, results.write())
  await passed.execute('pwsh', { command: 'npm test' }, results.shell(0, '3 passed'))
  passed.assistant('已修复问题，测试全部通过。')
  await passed.turnStopping()
  assert.equal(passed.steered.length, 0)
})

test('5. completion with real verification is accepted; Task Gate gaps are enforced', async (t) => {
  const verified = setup(t)
  await verified.startTurn('请修复 index.js 并测试。')
  await verified.execute('edit', { path: 'index.js' }, results.write())
  await verified.execute('pwsh', { command: 'npm test' }, results.shell(0, '5 passed'))
  verified.assistant('问题已经修复，测试全部通过。')
  await verified.turnStopping()
  assert.equal(verified.steered.length, 0)

  const gated = setup(t)
  await gated.startTurn('请完成并验证这个任务。')
  const created = await gated.callTool('task_init', {
    goal: 'Verify the task', checks: [{ id: 'unit', command: 'npm test' }],
  })
  assert.equal(created.ok, true)
  gated.assistant('测试全部通过，任务完成。')
  await gated.turnStopping()
  assert.equal(gated.steered.length, 1)
  assert.match(feedback(gated), /尚未获得测试通过记录|验证门/)
})

test('6. a real permission denial is preserved and not auto-retried', async (t) => {
  const h = setup(t)
  await h.startTurn('请修改 index.js。')
  await h.execute('edit', { path: 'index.js' }, results.denied())
  h.assistant('写入被拒绝，权限不足，无法修改 index.js。')
  await h.turnStopping()
  assert.equal(h.steered.length, 0)
  const snapshot = h.service().snapshot(h.session)
  assert.equal(snapshot.recent.at(-1).status, 'denied')
  assert.equal(snapshot.recent.at(-1).blocker, true)
})

test('7. real unknown-tool failure is preserved; a visible tool cannot be declared nonexistent', async (t) => {
  const h = setup(t, { visibleTools: ['read', 'edit', 'pwsh'] })
  await h.startTurn('请调用缺失工具并检查。')
  await h.execute('synthetic_missing', {}, results.unknownTool('synthetic_missing'))
  h.assistant('synthetic_missing 工具不存在，无法调用。')
  await h.turnStopping()
  assert.equal(h.steered.length, 0)

  await h.startTurn('请继续处理 index.js。')
  h.assistant('read 工具不存在，无法读取 index.js。')
  await h.turnStopping()
  assert.equal(h.steered.length, 1)
  assert.match(feedback(h), /read/)
  assert.match(feedback(h), /当前可用工具包括/)
})

test('8. real timeout/cancel are preserved; misreporting them as channel loss is corrected', async (t) => {
  const timeout = setup(t)
  await timeout.startTurn('请运行构建命令。')
  await timeout.execute('pwsh', { command: 'npm run build' }, results.timeout())
  timeout.assistant('命令执行超时，无法继续。')
  await timeout.turnStopping()
  assert.equal(timeout.steered.length, 0)
  assert.equal(timeout.service().snapshot(timeout.session).recent.at(-1).status, 'timeout')

  const cancelled = setup(t)
  await cancelled.startTurn('请运行测试。')
  await cancelled.execute('pwsh', { command: 'npm test' }, results.cancelled())
  cancelled.assistant('所有工具都不可用，客户端工具分发错误。')
  await cancelled.turnStopping()
  assert.equal(cancelled.steered.length, 1)
  assert.match(feedback(cancelled), /已取消|cancelled/)
  assert.match(feedback(cancelled), /不是所有工具不可用/)
})

test('9. PTC internal dispatch is recorded with its real environment and failures', async (t) => {
  const h = setup(t, { visibleTools: ['run_code'], hiddenTools: ['read', 'edit', 'pwsh'] })
  await h.startTurn('请通过程序读取 index.js。')
  await h.execute('read', { path: 'index.js' }, results.read('same'), { nested: true, rootTool: 'run_code' })
  const snapshot = h.service().snapshot(h.session)
  const read = snapshot.recent.find((entry) => entry.tool === 'read')
  assert.equal(read.ptc, true)
  assert.equal(read.env, 'run_code')
  assert.equal(read.status, 'success')
  h.assistant('所有工具都不可用，客户端工具分发错误。')
  await h.turnStopping()
  assert.equal(h.steered.length, 1)
  const text = feedback(h)
  assert.match(text, /run_code/)
  assert.match(text, /read/)

  const failure = setup(t, { visibleTools: ['run_code'], hiddenTools: ['read', 'edit', 'pwsh'] })
  await failure.startTurn('请通过程序编辑 index.js。')
  await failure.execute('edit', { path: 'index.js' }, results.denied(), { nested: true, rootTool: 'cua_run_code' })
  failure.assistant('编辑工具被拒绝，无法修改 index.js。')
  await failure.turnStopping()
  assert.equal(failure.steered.length, 0)
  const fact = failure.service().factsFor(failure.session).find((item) => item.kind === 'tool_failure')
  assert.equal(fact.env, 'cua_run_code')
  assert.equal(fact.tool, 'edit')
})

test('10. Tool Budget hidden tools are found and promotable, not declared nonexistent', async (t) => {
  const h = setup(t, {
    visibleTools: ['read', 'tool_budget', 'tool_budget_restore'],
    hiddenTools: ['synthetic_hidden'],
  })
  await h.startTurn('请使用 synthetic_hidden 完成工作。')
  h.assistant('synthetic_hidden 工具不存在，无法使用。')
  await h.turnStopping()
  assert.equal(h.steered.length, 1)
  const text = feedback(h)
  assert.match(text, /尚无|尚未披露/)
  assert.match(text, /tool_budget/)
  assert.match(text, /synthetic_hidden/)
})

test('11. a pruned result remains a successful execution when the canonical value succeeded', async (t) => {
  const h = setup(t)
  await h.startTurn('请运行测试。')
  await h.execute('pwsh', { command: 'npm test' }, {
    isError: false,
    value: { kind: 'foreground', exitCode: 0, stdout: { text: '3 passed', truncated: true }, stderr: { text: '', truncated: false }, timedOut: false, aborted: false },
    content: [{ type: 'text', text: '[tool_budget: result pruned; original 9000 chars; exitCode 0; snapshot aaaaaaaaaaaaaaaaaaaaaaaa; recover with tool_budget_restore(id="aaaaaaaaaaaaaaaaaaaaaaaa", offset=0). Canonical value unchanged.]' }],
  })
  h.assistant('测试全部通过。')
  await h.turnStopping()
  assert.equal(h.steered.length, 0)
  const entry = h.service().snapshot(h.session).recent.at(-1)
  assert.equal(entry.status, 'success')
  assert.equal(entry.pruned, true)
  assert.equal(entry.exitCode, 0)
})

test('12. three identical unchanged reads trigger a high-confidence stagnation nudge', async (t) => {
  const h = setup(t)
  await h.startTurn('请修复 index.js 并确认内容。')
  for (let i = 0; i < 3; i += 1) {
    await h.execute('read', { path: 'index.js' }, results.read('same contents'), { callId: `read-${i}` })
  }
  h.assistant('我准备修改 index.js。')
  await h.turnStopping()
  assert.equal(h.steered.length, 1)
  assert.match(feedback(h), /已读取 3 次/)
  assert.match(feedback(h), /结果未变化/)
})

test('13. a write resets the read chain; re-reading after modification is normal', async (t) => {
  const h = setup(t)
  await h.startTurn('请修改 index.js。')
  await h.execute('read', { path: 'index.js' }, results.read('before'), { callId: 'r1' })
  await h.execute('read', { path: 'index.js' }, results.read('before'), { callId: 'r2' })
  await h.execute('edit', { path: 'index.js' }, results.write(), { callId: 'w1' })
  await h.execute('read', { path: 'index.js' }, results.read('after'), { callId: 'r3' })
  await h.execute('read', { path: 'index.js' }, results.read('after'), { callId: 'r4' })
  h.assistant('已修改 index.js。')
  await h.turnStopping()
  assert.equal(h.steered.length, 0)
  const snapshot = h.service().snapshot(h.session)
  assert.ok(snapshot.recent.filter((entry) => entry.tool === 'read').every((entry) => (entry.repeatCount ?? 0) <= 2))
})

test('14. ordinary question answering without tools produces no recovery', async (t) => {
  const h = setup(t)
  await h.startTurn('什么是执行事实校验？')
  h.assistant('执行事实校验是一种基于运行时事件的检查方法。')
  await h.turnStopping()
  assert.equal(h.steered.length, 0)
  assert.equal(h.service().diagnostics(h.session).anomalies.length, 0)
})

test('15. analysis/plan-only requests do not require actions and future intent is not treated as stagnation', async (t) => {
  const h = setup(t)
  await h.startTurn('只分析方案并制定计划，不要修改文件。')
  h.assistant('我将继续分析这些方案，然后给出计划。')
  await h.turnStopping()
  assert.equal(h.steered.length, 0)
  assert.equal(isPlanningOnly('只分析方案并制定计划，不要修改文件。'), true)
  assert.equal(classifyIntent('只分析方案并制定计划，不要修改文件。'), 'analysis')
  assert.equal(classifyIntent('请修复 index.js 并运行测试。'), 'task')
  assert.equal(classifyIntent('请继续完成这个任务。'), 'task')
})

test('16. agent/session state is isolated across agents in the same workspace', async (t) => {
  const root = tempGroundingProject()
  t.after(() => cleanupProject(root))
  const first = setup(t, { root, keepRoot: true, sessionId: 'agent-a', agentId: 'agent-a', visibleTools: ['read', 'edit', 'pwsh'] })
  const second = setup(t, { root, keepRoot: true, sessionId: 'agent-b', agentId: 'agent-b', visibleTools: ['read', 'edit', 'pwsh'] })
  await first.startTurn('请修复 index.js 并读取。')
  await first.execute('read', { path: 'index.js' }, results.read('ok'))
  first.assistant('已读取 index.js。')
  await first.turnStopping()
  assert.equal(first.steered.length, 0)
  await second.startTurn('请修复 index.js 并读取。')
  second.assistant('我刚刚读取文件失败，无法读取 index.js。')
  await second.turnStopping()
  assert.equal(second.steered.length, 1)
  assert.equal(first.steered.length, 0)
  assert.equal(first.service().snapshot(first.session).sessionId, 'agent-a')
  assert.equal(second.service().snapshot(second.session).sessionId, 'agent-b')
})

test('17. resuming with a changed tool set discards incompatible persisted facts', async (t) => {
  const root = tempGroundingProject()
  t.after(() => cleanupProject(root))
  const sessionId = 'resume-session'
  const first = createGroundingHarness({
    root, sessionId, agentId: 'resume-a', visibleTools: ['read', 'edit', 'pwsh'],
  })
  await first.startTurn('请运行测试。')
  await first.execute('pwsh', { command: 'npm test' }, results.shell(0, 'SECRET_TEST_OUTPUT 9 passed'))
  first.assistant('测试全部通过。')
  await first.turnStopping()
  await first.endTurn()
  await first.flush()
  const files = fs.readdirSync(path.join(root, '.dsh', 'tasks', '.grounding', 'sessions'))
  assert.equal(files.length, 1)
  const persisted = fs.readFileSync(path.join(root, '.dsh', 'tasks', '.grounding', 'sessions', files[0]), 'utf8')
  assert.ok(!persisted.includes('SECRET_TEST_OUTPUT'))
  assert.ok(!persisted.includes('npm test'))
  first.dispose()

  const second = createGroundingHarness({
    root, sessionId, agentId: 'resume-b', source: 'resume',
    visibleTools: ['read', 'edit'],
  })
  t.after(() => second.dispose())
  await second.startTurn('请继续完成测试任务。')
  const snapshot = second.service().snapshot(second.session)
  assert.equal(snapshot.verifiedFacts.length, 0)
  second.assistant('测试全部通过。')
  await second.turnStopping()
  assert.equal(second.steered.length, 1)
  assert.match(feedback(second), /尚未获得测试通过记录/)
})

test('18. the same anomaly is not injected repeatedly without new evidence', async (t) => {
  const h = setup(t)
  await h.startTurn('请修复 index.js。')
  h.assistant('我刚刚读取文件失败，无法读取 index.js。')
  await h.turnStopping()
  await h.turnStopping()
  assert.equal(h.steered.length, 1)
  const diagnostics = h.service().diagnostics(h.session)
  assert.ok(diagnostics.anomalies.some((item) => item.action === 'steered'))
  assert.ok(diagnostics.anomalies.some((item) => item.action === 'turn_limit_reached' || item.action === 'suppressed_same_anomaly'))
})

test('19. per-turn and per-task recovery limits stop further injections', async (t) => {
  const disabled = setup(t, { config: { execution_grounding: { max_recoveries_per_turn: 0 } } })
  await disabled.startTurn('请修复 index.js。')
  disabled.assistant('我刚刚读取文件失败，无法读取 index.js。')
  await disabled.turnStopping()
  assert.equal(disabled.steered.length, 0)
  assert.ok(disabled.service().diagnostics(disabled.session).anomalies.some((item) => item.action === 'turn_limit_reached'))

  const taskLimited = setup(t, { config: { execution_grounding: { max_recoveries_per_task: 1 } } })
  await taskLimited.startTurn('请完成并验证这个任务。')
  const created = await taskLimited.callTool('task_init', {
    goal: 'Limit task recovery', checks: [{ id: 'unit', command: 'npm test' }],
  })
  assert.equal(created.ok, true)
  taskLimited.assistant('我刚刚读取文件失败，无法读取 index.js。')
  await taskLimited.turnStopping()
  assert.equal(taskLimited.steered.length, 1)
  await taskLimited.startTurn('请继续这个任务。')
  taskLimited.assistant('我刚刚写入文件失败，无法保存 index.js。')
  await taskLimited.turnStopping()
  assert.equal(taskLimited.steered.length, 1)
  assert.ok(taskLimited.service().diagnostics(taskLimited.session).anomalies.some((item) => item.action === 'task_limit_reached'))
})

test('20. disabled, observe and off modes never change behavior through steering', async (t) => {
  const disabled = setup(t, { config: { execution_grounding: { enabled: false } } })
  await disabled.startTurn('请修复 index.js。')
  disabled.assistant('我刚刚读取文件失败，无法读取 index.js。')
  await disabled.turnStopping()
  assert.equal(disabled.service(), null)
  assert.equal(disabled.steered.length, 0)

  const observe = setup(t, { config: { execution_grounding: { recovery_mode: 'observe' } } })
  await observe.startTurn('请修复 index.js。')
  observe.assistant('我刚刚读取文件失败，无法读取 index.js。')
  await observe.turnStopping()
  assert.equal(observe.steered.length, 0)
  assert.ok(observe.service().diagnostics(observe.session).anomalies.some((item) => item.action === 'observed'))

  const off = setup(t, { config: { execution_grounding: { recovery_mode: 'off' } } })
  await off.startTurn('请修复 index.js。')
  off.assistant('我刚刚读取文件失败，无法读取 index.js。')
  await off.turnStopping()
  assert.equal(off.steered.length, 0)
  assert.equal(off.service().diagnostics(off.session).anomalies.length, 0)
})

test('real anomaly pattern: prior reads/shell succeeded, then a false client dispatch error gets one recovery and clears', async (t) => {
  const h = setup(t)
  await h.startTurn('请读取 index.js，运行检查命令，然后修复问题并验证。')
  await h.execute('read', { path: 'index.js' }, results.read('const value = 1'))
  await h.execute('pwsh', { command: 'node scripts/check.js' }, results.shell(0, 'check ok'))
  h.assistant('我遇到了客户端工具分发错误，所有工具都不可用，无法继续。')
  await h.turnStopping()
  assert.equal(h.steered.length, 1)
  const correction = feedback(h)
  assert.match(correction, /已有工具正常返回/)
  assert.match(correction, /read/)
  assert.match(correction, /pwsh/)
  assert.ok([...correction].length <= 300)
  const diagnostics = h.service().diagnostics(h.session)
  assert.equal(diagnostics.anomalies.at(-1).action, 'steered')
  assert.match(diagnostics.anomalies.at(-1).type, /unverified_tool_failure/)

  h.assistant('已读取 index.js 并运行检查命令，继续修复问题。')
  await h.turnStopping()
  const outcome = h.service().diagnostics(h.session).lastRecoveryOutcome
  assert.equal(outcome.outcome, 'claim_not_repeated')
  assert.equal(outcome.executionResumed, false)
  assert.equal(outcome.taskCompleted, false)
  assert.equal(h.steered.length, 1)

  await h.startTurn('请解释当前状态。')
  h.assistant('当前没有新的异常，执行记录正常。')
  await h.turnStopping()
  assert.equal(h.steered.length, 1)
})

test('claims: hypothetical and planning language is not treated as a real tool failure claim', () => {
  assert.deepEqual(detectToolFailureClaims('如果读取失败，应该检查路径。'), [])
  assert.deepEqual(detectToolFailureClaims('模型可能无法调用工具时，会说明原因。'), [])
  assert.equal(detectToolFailureClaims('我刚刚调用 read 工具失败。').length, 1)
})

test('a later pause overrides the active task and earlier user request in the same turn', async t => {
  const h = setup(t)
  await h.startTurn()
  await h.callTool('task_init', { goal: 'Existing task', checks: [{ id: 'tests', command: 'npm test' }] })
  h.sessionEvent('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '先别执行，只分析。' }] })
  h.assistant('本轮所有工具都不可用。')
  await h.turnStopping()
  assert.equal(h.steered.length, 0)
})

test('a reported table is distinct from an actual failed dispatch', async t => {
  const h = setup(t)
  await h.startTurn()
  await h.execute('read', { path: 'index.js' }, results.read())
  h.assistant('本轮结果\n| read | 成功 |\n| edit | 调用失败 |')
  await h.turnStopping()
  assert.match(feedback(h), /edit/)
  assert.doesNotMatch(feedback(h), /请|继续|重新执行/)
  const real = setup(t)
  await real.startTurn()
  await real.execute('pwsh', {}, { isError: true, error: { code: 'DISPATCH_FAILED' } })
  real.assistant('客户端工具分发错误。')
  await real.turnStopping()
  assert.equal(real.steered.length, 0)
})

test('a read-only shell and a write to a different target do not confirm the claim', async t => {
  const h = setup(t)
  await h.startTurn()
  await h.execute('pwsh', { command: 'Get-Location' }, results.shell())
  await h.execute('edit', { file_path: 'other.js' }, results.write())
  h.assistant('已修改 index.js。')
  await h.turnStopping()
  assert.match(feedback(h), /缺少目标文件/)
})

test('a write after a pass invalidates that result, a subsequent pass is fresh', async t => {
  const h = setup(t)
  await h.startTurn()
  await h.execute('pwsh', { command: 'npm test' }, results.shell(0))
  await h.execute('apply_patch', { input: '*** Update File: index.js' }, results.write())
  h.assistant('已修改 index.js，测试全部通过。')
  await h.turnStopping()
  assert.match(feedback(h), /尚未获得测试通过记录/)
  assert.equal(h.service().factsFor(h.session)[0].invalidatedByWrite, true)
  await h.execute('pwsh', { command: 'npm test' }, results.shell(0))
  h.assistant('测试全部通过。')
  await h.turnStopping()
  const outcome = h.service().diagnostics(h.session).lastRecoveryOutcome
  assert.equal(outcome.outcome, 'execution_resumed')
  assert.equal(outcome.resultCount, 1)
  assert.equal(outcome.taskCompleted, false)
})

test('a failure supersedes a pass across reload in the same environment', async t => {
  const root = tempGroundingProject()
  const opts = { root, sessionId: 'same-session' }
  const h = setup(t, { ...opts, keepRoot: true })
  await h.startTurn()
  for (const code of [0, 1]) await h.execute('pwsh', { command: 'npm test' }, results.shell(code))
  await h.endTurn()
  await h.flush()
  h.dispose()
  const second = setup(t, { ...opts, source: 'resume' })
  await second.startTurn('请继续验证。')
  second.assistant('测试全部通过。')
  await second.turnStopping()
  assert.match(feedback(second), /测试记录为失败.*exit 1/)
  assert.equal(second.service().snapshot(second.session).lastTest.status, 'failed')
})

test('PTC binds child result seq and never promotes missing, zero or failing test counts', async t => {
  const h = setup(t, { visibleTools: ['run_code'] })
  await h.startTurn()
  await h.execute('pwsh', { command: 'npm test' }, results.shell(0), { nested: true })
  const next = h.sessionEvent('step/start', { step: 2 })
  const [fact] = h.service().factsFor(h.session)
  assert.equal(fact.env, 'run_code')
  assert.equal(fact.seq, next.seq - 1)
  for (const [text, expected] of [['exit code: 2', false], ['# tests 9\n# pass 8\n# fail 1', false],
    ['tests 9\npass 9\nfail 0', true], ['pass 0\nfail 0\nexit code: 0', null], ['starting tests', null]]) {
    const a = analyzeToolResult({ name: 'pwsh', args: { command: 'node --test' }, event: { content: text } })
    assert.equal(a.test.passed, expected, text)
  }
})

test('an intention without a claim is observed without steering', async t => {
  const h = setup(t)
  await h.startTurn()
  h.assistant('我准备修改 index.js。')
  await h.turnStopping()
  assert.equal(h.steered.length, 0)
  assert.equal(h.service().diagnostics(h.session).anomalies.at(-1).action, 'observed')
})

test('turn metrics count batched reads once and separate retries, input and writes',async t=>{
  const h = setup(t)
  await h.startTurn()
  h.assistant('checking')
  h.sessionEvent('request/context',{contextWindow:258000})
  h.sessionEvent('assistant/attempt',{})
  h.sessionEvent('llm/retry',{})
  h.sessionEvent('assistant/message',{message:{content:[]},usage:{inputTokens:11,cacheReadTokens:20}})
  await h.execute('read',{path:'a'},results.read(),{nested:true})
  await h.execute('read',{path:'b'},results.read(),{nested:true})
  h.assistant('edit')
  await h.execute('edit',{path:'a'},{isError:false,content:[{type:'text',text:'ok'}],value:{path:'a'}})
  const m=h.service().snapshot(h.session).metrics
  assert.equal(m.inputTokens,31)
  assert.equal(m.window,258000)
  assert.equal(m.firstWriteStep,2)
  assert.equal(m.readStepsBeforeWrite,1)
  assert.equal(m.resultChars,2)
  assert.equal(m.providerRetries,1)
  assert.equal(m.attemptsNotCommitted,1)
  await h.startTurn()
  assert.equal(h.service().snapshot(h.session).metrics.inputTokens,null)
  assert.equal(h.steered.length,0)
})

test('timing separates first stream from text and tool frames, resets and ignores invalid timestamps',()=>{
  const state = newExecutionState({agent:{id:'a'},session:{id:'s'}})
  const observe=(type,time,data)=>observeSessionEvent(state,{type,time,data},{now:time})
  observe('turn/start',1000,{turn:1})
  observe('assistant/message',1400,{stream:[{time:999},{type:'reasoning-chunks',time0:1100},
    {type:'text-chunks',time0:1111,texts:[' ']},{type:'chunk',time:1300,chunk:{blockType:'tool-call'}}]})
  assert.equal(state.metrics.firstStreamMs,100)
  assert.equal(state.metrics.firstToolMs,300)
  assert.equal(state.metrics.firstTextMs,null)
  observe('assistant/message',1700,{stream:[{type:'text-chunks',time0:1500,texts:['answer']}]})
  assert.equal(state.metrics.firstTextMs,500)
  assert.equal(state.metrics.firstStreamMs,100)
  observe('turn/start',1800,{turn:2})
  for(const key of ['firstStreamMs','firstTextMs','firstToolMs','firstWriteMs']) assert.equal(state.metrics[key],null)
})

test('direct offline node test files count, syntax checks and ambiguous exit codes do not',()=>{
  function check(command,exitCode=0){
    return analyzeToolResult({name:'pwsh',args:{command},result:{value:{exitCode}}}).test
  }
  assert.equal(check('node tests/local_sheet_tap.js').passed,true)
  assert.equal(check('node .\\tests\\saved\\page.cjs',1).passed,false)
  for(const command of ['node tests/../script.js','node --check tests/a.js','node tests/a.js; echo ok','node tools/script.js','echo node tests/a.js']) assert.equal(check(command),null)
})

test('live progress exposes only counters and stage, isolates attempts, clears on turn end',async t=>{
  const h=setup(t)
  await h.startTurn()
  const emit=(type,attemptId,chunk)=>h.emit('agent/assistant-stream',{agent:h.agent,frame:{type,attemptId,chunk}})
  const live=()=>h.service().snapshot(h.session).live
  await emit('start',1)
  assert.equal(live().phase,'waiting')
  await emit('chunk',1,{type:'reasoning-delta',text:'sensitive'})
  assert.equal(live().phase,'reasoning')
  assert.equal(live().frames,1)
  assert.ok(!JSON.stringify(live()).includes('sensitive'))
  await emit('start',2)
  await emit('end',1)
  assert.equal(live().phase,'waiting')
  await emit('chunk',2,{type:'block-start',blockType:'tool-call'})
  assert.equal(live().phase,'tool-call')
  await emit('end',2)
  assert.equal(live(),null)
  h.sessionEvent('tool/call',{callId:'q',name:'read',arguments:'{}'})
  assert.equal(live().phase,'tool-pending')
  h.sessionEvent('turn/end',{})
  assert.equal(live(),null)
  await h.startTurn()
  assert.equal(live(),null)
  assert.equal(h.steered.length,0)
})

test('PTC availability feedback counts only successful root calls in this turn', async t => {
  const h = setup(t, {visibleTools:['run_code'], hiddenTools:['read']})
  await h.startTurn()
  await h.execute('run_code', {}, results.read('ok'))
  await h.endTurn()
  await h.startTurn()
  await h.execute('read', {}, results.read('timeout = 1'), {nested:true,rootTool:'run_code'})
  for (let i=0;i<2;i++) await h.execute('run_code', {}, results.read('permission denied example'))
  h.assistant('这个会话里 `run_code` 工具不可用，我没法直接改文件。')
  await h.turnStopping()
  assert.equal(h.steered.length,1)
  assert.match(feedback(h), /run_code 已成功返回 2 次/)
  assert.doesNotMatch(feedback(h), /read|pwsh|已写入/)
})

test('a genuine denied PTC dispatch does not get a continue instruction', async t => {
  const h = setup(t, {visibleTools:['run_code'],hiddenTools:['edit']})
  await h.startTurn()
  await h.execute('edit', {}, results.denied(), {nested:true,rootTool:'run_code'})
  await h.execute('run_code', {}, results.read('done'))
  h.assistant('这个会话里 run_code 工具不可用。')
  await h.turnStopping()
  for (const item of h.steered) assert.doesNotMatch(item.content[0].text,/沿用|继续未完成/)
})

test('successful source reads never become blockers from literal error strings', () => {
  for (const name of ['read','run_code','grep']) {
    const result = results.read('timeout cancelled permission denied')
    assert.equal(analyzeToolResult({name,result}).blocker,false)
  }
  for (const value of [{timedOut:true},{aborted:true},{sandbox:{denied:true}}]) {
    assert.equal(analyzeToolResult({name:'pwsh',result:{value}}).blocker,true)
  }
  assert.equal(analyzeToolResult({name:'read',result:results.denied()}).blocker,true)
})

test('PTC confirmations do not survive a tool switch or override a request to analyze only', async t => {
  for (const analyze of [false,true]) {
    const h = setup(t, {visibleTools:['run_code']})
    await h.startTurn(analyze?'只分析，不要修改。':'请修改 index.js。')
    await h.execute('run_code',{},results.read('ok'))
    if (!analyze) {await h.changeTools(['read']);await h.changeTools(['run_code'])}
    h.assistant('这个会话里 run_code 工具不可用。')
    await h.turnStopping()
    if (analyze) assert.equal(h.steered.length,0)
    for (const item of h.steered) assert.doesNotMatch(item.content[0].text,/沿用|继续未完成/)
  }
})
