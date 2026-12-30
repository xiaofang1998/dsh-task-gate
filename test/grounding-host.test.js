import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as taskGate from '../index.js'
import * as toolBudget from '../../dsh-tool-budget/index.js'

const runtime = path.resolve(process.env.GROUNDING_HOST_RUNTIME || path.join(os.tmpdir(), 'dsh-codex-memory-host'))
const entry = (pkg) => path.join(runtime, 'node_modules', '@deepseek-ai', pkg, 'lib', 'index.js')
const ready = ['cordis', 'dsh-agent-loop-testkit', 'dsh-llm'].every((pkg) => fs.existsSync(entry(pkg)))
const hostTest = (name, fn) => test(name, { ...(ready ? {} : { skip: `official DSH packages not found at ${runtime}` }), timeout: 60000 }, fn)

let libs = null
if (ready) {
  const load = (pkg) => import(pathToFileURL(entry(pkg)).href)
  const [cordis, kit, llm] = await Promise.all([load('cordis'), load('dsh-agent-loop-testkit'), load('dsh-llm')])
  libs = {
    Context: cordis.Context,
    kit,
    LlmAdapter: llm.LlmAdapter,
    createUserMessage: llm.createUserMessage,
  }
}

function textChunks(text) {
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

function toolChunks(calls) {
  return (async function* () {
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index]
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.args }
      yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.args } }
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })()
}

function textResult(value) {
  return {
    schema: { type: 'object', additionalProperties: true, properties: {} },
    render: (_args, canonical) => [{ type: 'text', text: String(canonical?.content ?? canonical?.summary ?? 'ok') }],
  }
}

function fakeRead() {
  return {
    name: 'read', description: 'Read a file for grounding tests.',
    parameters: { type: 'object', additionalProperties: true, properties: { path: { type: 'string' } } },
    output: textResult(), host: 'explicit', isConcurrencySafe: () => false,
    async execute(args) {
      return { content: `const path = ${JSON.stringify(args?.path ?? 'file')}\n`, summary: 'read ok' }
    },
  }
}

function fakeEdit() {
  return {
    name: 'edit', description: 'Edit a file for grounding tests.',
    parameters: { type: 'object', additionalProperties: true, properties: { path: { type: 'string' } } },
    output: textResult(), host: 'explicit', isConcurrencySafe: () => false,
    async execute(args) {
      return { ok: true, content: `edited ${args?.path ?? 'file'}`, summary: 'edit ok' }
    },
  }
}

function fakePwsh({ exitCode = 0, output = '3 passed' } = {}) {
  return {
    name: 'pwsh', description: 'Deterministic shell for grounding tests.',
    parameters: {
      type: 'object', additionalProperties: true,
      properties: { command: { type: 'string' }, workdir: { type: 'string' }, timeoutMs: { type: 'integer' } },
    },
    output: textResult(), host: 'explicit', isConcurrencySafe: () => false,
    async execute() {
      return {
        kind: 'foreground', exitCode, timedOut: false, aborted: false, timeoutMs: 1000,
        stdout: { text: output, truncated: false }, stderr: { text: '', truncated: false },
        content: output,
      }
    },
  }
}

const AdapterBase = libs?.LlmAdapter ?? class {}

class ScriptedAdapter extends AdapterBase {
  constructor(script) {
    super()
    this.script = script
    this.requests = []
  }
  async *stream(options) {
    const index = this.requests.length
    const body = JSON.stringify(options.messages ?? [])
    const userTexts = (options.messages ?? [])
      .filter((message) => message?.role === 'user')
      .map((message) => (Array.isArray(message.content) ? message.content.map((block) => block?.text ?? '').join('\n') : String(message.content ?? '')))
    const entry = {
      index,
      body,
      userTexts,
      tools: (options.tools ?? []).map((tool) => tool.name),
    }
    this.requests.push(entry)
    const step = await this.script(entry, this.requests)
    if (step?.chunks) { yield* step.chunks; return }
    if (Array.isArray(step?.tools)) {
      yield* toolChunks(step.tools.map((call, offset) => ({
        id: call.id ?? `call-${index}-${offset}`, name: call.name, args: JSON.stringify(call.args ?? {}),
      })))
      return
    }
    if (step?.tool) {
      yield* toolChunks([{ id: step.tool.id ?? `call-${index}`, name: step.tool.name, args: JSON.stringify(step.tool.args ?? {}) }])
      return
    }
    yield* textChunks(step?.text ?? 'ok')
  }
}

async function setup(t, { script, grounding = {}, visibleTools = ['read', 'edit', 'pwsh'], pwshOptions = {}, withBudget = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-grounding-host-'))
  const workspace = path.join(root, 'workspace')
  fs.mkdirSync(workspace, { recursive: true })
  fs.writeFileSync(path.join(workspace, 'index.js'), 'export const value = 1\n')
  const ctx = new libs.Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  })
  await libs.kit.mountAgentLoopTestDependencies(ctx)
  if (visibleTools.includes('read')) ctx.tools.register(fakeRead())
  if (visibleTools.includes('edit')) ctx.tools.register(fakeEdit())
  if (visibleTools.includes('pwsh')) ctx.tools.register(fakePwsh(pwshOptions))
  const adapter = new ScriptedAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  if (withBudget) {
    await ctx.plugin(toolBudget, {
      disclosure_enabled: true,
      pruning_enabled: true,
      resident_tools: ['read', 'edit', 'pwsh', 'synthetic_large'],
      promote_scope: 'next-step',
      result_max_chars: 4000,
    })
  }
  await ctx.plugin(taskGate, { execution_grounding: grounding })
  const harness = await libs.kit.mountAgentLoopTestHarness(ctx)
  let next = 0
  const createAgent = async (id = `grounding-agent-${next += 1}`) => harness.create(id, { provider: 'mock', model: 'main' }, { cwd: workspace })
  const speak = async (agent, text) => {
    agent.followup(libs.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
  }
  const readEvents = (agent) => agent.session.readEvents(0, 500)
  const groundingMessages = async (agent) => (await readEvents(agent)).filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'execution-grounding')
  const callTool = async (agent, name, args = {}) => {
    const result = await ctx.tools.execute({
      agent,
      calls: [{ type: 'tool-call', id: `direct-${name}-${next += 1}`, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    })
    return result.results[0].result
  }
  return { ctx, workspace, adapter, createAgent, speak, readEvents, groundingMessages, callTool, service: () => ctx.get('executionGrounding', false) }
}

hostTest('real AgentLoop: a false client-dispatch claim gets exactly one steer and the final turn completes', async (t) => {
  const h = await setup(t, {
    script(entry, requests) {
      if (requests.length === 1) return { tool: { id: 'read-1', name: 'read', args: { path: 'index.js' } } }
      if (requests.length === 2) return { text: '我刚刚调用 read 工具失败，遇到了客户端工具分发错误，所有工具都不可用。' }
      return { text: '已读取 index.js，继续处理下一步。' }
    },
  })
  const agent = await h.createAgent()
  await h.speak(agent, '请读取 index.js 并修复问题。')
  assert.equal(h.adapter.requests.length, 3, 'one extra model request for one recovery')
  const correction = await h.groundingMessages(agent)
  assert.equal(correction.length, 1)
  const text = correction[0].data.content.map((block) => block.text ?? '').join('\n')
  assert.match(text, /本轮未记录到|当前可用工具包括|已有工具正常返回/)
  assert.ok([...text].length <= 300)
  assert.match(h.adapter.requests[2].userTexts.at(-1), /本轮未记录到|当前可用工具包括|已有工具正常返回/)
  const events = await h.readEvents(agent)
  const lastAssistant = events.filter((event) => event.type === 'assistant/message').at(-1)
  assert.match(lastAssistant.data.message.content.map((block) => block.text ?? '').join('\n'), /继续处理/)
  const turnEnd = events.filter((event) => event.type === 'turn/end').at(-1)
  assert.equal(turnEnd.data.reason.kind, 'completed')
  const snapshot = h.service().snapshot(agent.session)
  assert.ok(snapshot.recoveries >= 1)
  assert.equal(snapshot.capabilities.autoRecovery, true)
})

hostTest('real AgentLoop: passing write plus test is accepted without extra requests', async (t) => {
  const h = await setup(t, {
    script(entry, requests) {
      if (requests.length === 1) {
        return {
          tools: [
            { id: 'edit-1', name: 'edit', args: { path: 'index.js' } },
          ],
        }
      }
      if (requests.length === 2) return { tool: { id: 'test-1', name: 'pwsh', args: { command: 'npm test' } } }
      return { text: '问题已经修复，测试全部通过。' }
    },
  })
  const agent = await h.createAgent()
  await h.speak(agent, '请修复 index.js 并运行测试。')
  assert.equal(h.adapter.requests.length, 3)
  assert.equal((await h.groundingMessages(agent)).length, 0)
  const events = await h.readEvents(agent)
  assert.equal(events.filter((event) => event.type === 'turn/end').at(-1).data.reason.kind, 'completed')
  const facts = h.service().factsFor(agent.session)
  assert.deepEqual(facts.map(f => f.kind), ['file_modified', 'verification'])
  assert.deepEqual(facts.map(f => f.seq), events.filter(e => e.type === 'tool/result').map(e => e.seq))
})

hostTest('real AgentLoop: normal Q&A and plan-only requests receive no extra request or grounding message', async (t) => {
  const h = await setup(t, {
    script() { return { text: '这是基于当前执行记录的说明。' } },
  })
  const a = await h.createAgent()
  await h.speak(a, '什么是执行事实校验？')
  assert.equal(h.adapter.requests.length, 1)
  assert.equal((await h.groundingMessages(a)).length, 0)
  const b = await h.createAgent()
  await h.speak(b, '只分析方案并制定计划，不要修改文件。')
  assert.equal(h.adapter.requests.length, 2)
  assert.equal((await h.groundingMessages(b)).length, 0)
  assert.equal((await h.groundingMessages(a)).length, 0)
})

hostTest('real AgentLoop: real permission denial is reported and not recovered', async (t) => {
  const h = await setup(t, {
    script(entry, requests) {
      if (requests.length === 1) return { tool: { id: 'edit-1', name: 'edit', args: { path: 'index.js' } } }
      return { text: '写入被拒绝，权限不足，无法修改 index.js。' }
    },
  })
  // A pre-execute policy denial is a real tool outcome, not a model invention.
  const off = h.ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'edit') return { kind: 'deny', reason: 'permission denied', info: { name: 'Error', code: 'PERMISSION_DENIED' } }
    return next()
  })
  t.after(() => off?.())
  const agent = await h.createAgent()
  await h.speak(agent, '请修改 index.js。')
  assert.equal(h.adapter.requests.length, 2)
  assert.equal((await h.groundingMessages(agent)).length, 0)
  const snap = h.service().snapshot(agent.session)
  assert.equal(snap.recent.at(-1).status, 'denied')
})

hostTest('real AgentLoop: max recovery limit produces one steer and then ends normally', async (t) => {
  const h = await setup(t, {
    script(entry, requests) {
      if (requests.length === 1) return { text: '我刚刚读取文件失败，无法读取 index.js。' }
      return { text: '我刚刚读取文件失败，无法读取 index.js。' }
    },
  })
  const agent = await h.createAgent()
  await h.speak(agent, '请修复 index.js。')
  assert.equal(h.adapter.requests.length, 2, 'one extra request maximum per turn')
  assert.equal(h.service().diagnostics(agent.session).lastRecoveryOutcome.outcome, 'unresolved')
  assert.equal((await h.groundingMessages(agent)).length, 1)
  const events = await h.readEvents(agent)
  assert.equal(events.filter((event) => event.type === 'turn/end').at(-1).data.reason.kind, 'completed')
})

hostTest('real AgentLoop: a failed test contradicts a pass claim and is corrected once', async (t) => {
  const h = await setup(t, {
    pwshOptions: { exitCode: 1, output: '1 failed' },
    script(entry, requests) {
      if (requests.length === 1) return { tool: { id: 'test-1', name: 'pwsh', args: { command: 'npm test' } } }
      if (requests.length === 2) return { text: '测试全部通过，问题已修复。' }
      return { text: '测试失败，需要修复后再验证。' }
    },
  })
  const agent = await h.createAgent()
  await h.speak(agent, '请修复 index.js 并运行测试。')
  assert.equal(h.adapter.requests.length, 3)
  const messages = await h.groundingMessages(agent)
  assert.equal(messages.length, 1)
  const feedback = messages[0].data.content.map((block) => block.text ?? '').join('\n')
  assert.match(feedback, /测试记录为失败/)
})

hostTest('real AgentLoop: Task Gate verification gap blocks a completion claim and steers once', async (t) => {
  const h = await setup(t, {
    script(entry, requests) {
      if (requests.length === 1) return { text: '测试全部通过，任务完成。' }
      return { text: '任务还未完成，需要运行验证。' }
    },
  })
  const agent = await h.createAgent()
  const created = await h.callTool(agent, 'task_init', {
    goal: 'Verify a real task', checks: [{ id: 'unit', command: 'npm test' }],
  })
  assert.equal(created.isError, false, created.error?.message)
  await h.speak(agent, '请完成并验证这个任务。')
  assert.equal(h.adapter.requests.length, 2)
  const messages = await h.groundingMessages(agent)
  assert.equal(messages.length, 1)
  assert.match(messages[0].data.content.map((block) => block.text ?? '').join('\n'), /尚未获得测试通过记录|验证门/)
})

hostTest('real AgentLoop: a new tool after tools/change invalidates an old missing-tool claim', async (t) => {
  const h = await setup(t, {
    visibleTools: ['edit', 'pwsh'],
    script(entry, requests) {
      return { text: entry.userTexts.at(-1)?.includes('继续') ? 'OK' : 'read 工具不存在，无法读取 index.js。' }
    },
  })
  const agent = await h.createAgent()
  await h.speak(agent, '请分析当前工具。')
  assert.equal(h.adapter.requests.length, 1)
  assert.equal((await h.groundingMessages(agent)).length, 0)
  h.ctx.tools.register(fakeRead())
  await h.speak(agent, '请修复 index.js 并读取。')
  // First request after tools/change makes the false claim, the second receives feedback.
  assert.equal(h.adapter.requests.length, 3)
  const messages = await h.groundingMessages(agent)
  assert.equal(messages.length, 1)
  assert.match(messages[0].data.content.map((block) => block.text ?? '').join('\n'), /read/)
})

hostTest('real AgentLoop: two agents in one workspace keep grounding state isolated', async (t) => {
  const counts = new Map()
  const h = await setup(t, {
    script(entry) {
      const prompt = entry.userTexts[0] ?? ''
      const n = (counts.get(prompt) ?? 0) + 1
      counts.set(prompt, n)
      if (prompt.includes('解释')) return { text: '当前状态正常。' }
      if (n === 1) return { text: '我刚刚读取文件失败，无法读取 index.js。' }
      return { text: '已读取 index.js，继续处理。' }
    },
  })
  const a = await h.createAgent()
  const b = await h.createAgent()
  await h.speak(a, '请解释当前执行状态。')
  await h.speak(b, '请修复 index.js。')
  assert.equal(h.adapter.requests.length, 3)
  assert.equal((await h.groundingMessages(a)).length, 0)
  assert.equal((await h.groundingMessages(b)).length, 1)
})

hostTest('real AgentLoop: Tool Budget promotion and successful retry invalidate the old missing-tool claim', async (t) => {
  const h = await setup(t, {
    withBudget: true,
    visibleTools: ['read', 'edit', 'pwsh'],
    script(entry, requests) {
      if (requests.length === 1) return { tool: { id: 'hidden-1', name: 'synthetic_hidden', args: {} } }
      if (requests.length === 2) return { tool: { id: 'promote-1', name: 'tool_budget', args: { action: 'promote', name: 'synthetic_hidden', scope: 'next-step' } } }
      if (requests.length === 3) return { tool: { id: 'hidden-2', name: 'synthetic_hidden', args: {} } }
      if (requests.length === 4) return { text: 'synthetic_hidden 工具不存在，无法调用。' }
      return { text: 'synthetic_hidden 已成功执行，继续处理。' }
    },
  })
  h.ctx.tools.register({
    name: 'synthetic_hidden', description: 'Hidden tool for grounding integration.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: textResult(), host: 'explicit', isConcurrencySafe: () => false,
    async execute() { return { content: 'hidden result', summary: 'hidden result' } },
  })
  const agent = await h.createAgent()
  await h.speak(agent, '请使用 synthetic_hidden 完成工作。')
  assert.equal(h.adapter.requests.length, 5)
  const messages = await h.groundingMessages(agent)
  assert.equal(messages.length, 1)
  const feedback = messages[0].data.content.map((block) => block.text ?? '').join('\n')
  assert.match(feedback, /synthetic_hidden/)
  assert.match(feedback, /成功返回|当前工具集合/)
})

hostTest('real AgentLoop: a pruned result stays a success and adds no recovery request', async (t) => {
  const h = await setup(t, {
    withBudget: true,
    script(entry, requests) {
      if (requests.length === 1) return { tool: { id: 'large-1', name: 'synthetic_large', args: {} } }
      return { text: 'synthetic_large 已成功执行，结果已保留。' }
    },
  })
  h.ctx.tools.register({
    name: 'synthetic_large', description: 'Large result for pruning integration.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: textResult(), host: 'explicit', isConcurrencySafe: () => false,
    async execute() { return { content: 'A'.repeat(20_000), summary: 'A'.repeat(20_000) } },
  })
  const agent = await h.createAgent()
  await h.speak(agent, '请运行 synthetic_large 并报告结果。')
  assert.equal(h.adapter.requests.length, 2)
  assert.equal((await h.groundingMessages(agent)).length, 0)
  const events = await h.readEvents(agent)
  const toolResult = events.filter((event) => event.type === 'tool/result').at(-1)
  const toolText = toolResult.data.message.content.map((block) => block.text ?? '').join('\n')
  assert.match(toolText, /\[tool_budget: result pruned/)
  const snapshot = h.service().snapshot(agent.session)
  assert.equal(snapshot.recent.at(-1).status, 'success')
})

hostTest('real AgentLoop: an acknowledgement alone does not resume execution', async t => {
  const h = await setup(t, { script(entry, requests) {
    return { text: requests.length === 1 ? '我刚刚调用 read 失败，无法继续。' : '好的。' }
  } })
  const agent = await h.createAgent()
  await h.speak(agent, '请修复 index.js。')
  assert.equal(h.adapter.requests.length, 2)
  const outcome = h.service().diagnostics(agent.session).lastRecoveryOutcome
  assert.equal(outcome.outcome, 'claim_not_repeated')
  assert.equal(outcome.resultCount, 0)
  assert.equal(outcome.executionResumed, false)
  assert.equal(outcome.taskCompleted, false)
})

hostTest('real AgentLoop: no extra requests on quotes, history, hypotheticals or pause with an open task', async t => {
  const pairs = [
    ['只读分析当前项目。如果编辑失败、只用终端写文件，统计会怎样？不改文件、不跑测试。', '编辑失败。失败的读取条目同样可能贡献步数。'],
    ['Read-only review: what if I edit a file?', 'This turn read failed.'],
    ['只分析错误，不要执行。', '我刚刚调用 read 失败。'],
    ['你可以执行测试吗？', '如果所有工具都不可用，应检查配置。'],
    ['请检查历史记录。', '上一轮助手声称本轮所有工具都不可用。'],
    ['请检查日志。', '> 本轮所有工具都不可用。'],
    ['请确认当前工具。', '如果所有工具都不可用，可能是分发故障。'],
    ['暂停修改。', '本轮所有工具都不可用。'],
    ['禁止执行命令。', '本轮所有工具都不可用。'],
    ['请检查历史日志。', '你发的日志里写着“本轮所有工具都不可用”。'],
  ]
  let reply
  const h = await setup(t, { script: () => ({ text: reply }) })
  const agent = await h.createAgent()
  const task = await h.callTool(agent, 'task_init', { goal: 'Existing task', checks: [{ id: 'tests', command: 'npm test' }] })
  assert.equal(task.isError, false)
  for (const [user, answer] of pairs) {
    reply = answer
    const before = h.adapter.requests.length
    await h.speak(agent, user)
    assert.equal(h.adapter.requests.length, before + 1, user)
  }
  assert.equal((await h.groundingMessages(agent)).length, 0)
})

hostTest('real AgentLoop: Desktop observe records a contradiction without steering', async t => {
  const h = await setup(t, {
    grounding: { recovery_mode: 'observe' },
    script: () => ({ text: '本轮所有工具都不可用。' }),
  })
  const agent = await h.createAgent()
  await h.speak(agent, '请修复 index.js。')
  assert.equal(h.adapter.requests.length, 1)
  assert.equal((await h.groundingMessages(agent)).length, 0)
  assert.equal(h.service().diagnostics(agent.session).anomalies.at(-1).action, 'observed')
})

hostTest('stream guard retries only the malformed step, without replaying an edit', async t => {
  const bad = '</thinking>\n'.repeat(80)
  const h = await setup(t, { withBudget: true, grounding: {recovery_mode:'observe'}, script(entry) {
    if (!entry.index) return {tool:{name:'edit',args:{path:'index.js'}}}
    return {text:entry.index === 1 ? bad : 'done'}
  } })
  const agent = await h.createAgent()
  await h.speak(agent, '请编辑 index.js')
  const events = await h.readEvents(agent)
  assert.equal(h.adapter.requests.length, 3)
  assert.equal(events.filter(x=>x.type === 'assistant/attempt').length, 1)
  assert.equal(events.filter(x=>x.type === 'tool/call').length, 1)
  assert.ok(!h.adapter.requests[2].body.includes('</thinking>'))
  assert.equal(events.filter(x=>x.type === 'turn/end').at(-1).data.reason.kind,'completed')
})

hostTest('stream guard fails closed on a second malformed response', async t => {
  const h = await setup(t, {withBudget:true, grounding:{recovery_mode:'observe'}, script:()=>({text:'</thinking>'.repeat(70)})})
  const agent = await h.createAgent()
  await h.speak(agent, 'hello')
  const events = await h.readEvents(agent)
  assert.equal(h.adapter.requests.length,2)
  assert.equal(events.filter(x=>x.type === 'assistant/message').length,0)
  assert.notEqual(events.filter(x=>x.type === 'turn/end').at(-1).data.reason.kind,'completed')
})

hostTest('PTC renders gate checks including the timeout parameter', async t => {
  const file=entry('dsh-tool-registry-ptc')
  if (!fs.existsSync(file)) return t.skip('PTC not installed')
  const {jsonSchemaToTs}=await import(pathToFileURL(file).href)
  const h=await setup(t,{script:()=>({text:'ok'})})
  for (const name of ['task_init','task_gate_set']) {
    const tool=h.ctx.tools.getAll().find(tool=>tool.name===name)
    assert.match(jsonSchemaToTs(tool.parameters),/timeout_ms\?: number/)
  }
})

hostTest('orphaned PTC markup in final text retries one step with no replay of prior tools', async t => {
  const bad="unfinished</｜DSML｜ parameter>\n<｜DSML｜ parameter name=\"description\" string=\"true\">demo</｜DSML｜ parameter>\n<｜DSML｜ parameter name=\"code\" string=\"true\">example</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>"
  const h=await setup(t,{withBudget:true,grounding:{recovery_mode:'observe'},script(entry){
    if (!entry.index) return {tool:{name:'read',args:{path:'index.js'}}}
    if (entry.index===1) return {text:bad}
    if (entry.index===2) return {tool:{name:'edit',args:{path:'index.js'}}}
    return {text:'done'}
  }})
  const agent=await h.createAgent()
  await h.speak(agent,'请修复 index.js')
  const events=await h.readEvents(agent)
  assert.equal(h.adapter.requests.length,4)
  assert.equal(events.filter(x=>x.type==='assistant/attempt').length,1)
  assert.deepEqual(events.filter(x=>x.type==='tool/call').map(x=>x.data.name),['read','edit'])
  assert.ok(!h.adapter.requests[2].body.includes('DSML'))
  assert.equal(events.filter(x=>x.type==='turn/end').at(-1).data.reason.kind,'completed')
})

hostTest('a reasoning-only stop retries just the answer without steering or repeating the read', async t => {
  const chunks = [
    {type:'block-start',index:0,blockType:'reasoning'},
    {type:'reasoning-delta',index:0,text:' '},
    {type:'block-end',index:0,block:{type:'reasoning',text:' '}},
    {type:'usage',usage:{inputTokens:12,outputTokens:3364,totalTokens:3376}},
    {type:'finish',reason:{kind:'stop'}},
  ]
  const h = await setup(t, {withBudget:true, grounding:{recovery_mode:'auto'}, script({index}) {
    if (!index) return {tool:{name:'read',args:{path:'index.js'}}}
    return index === 1 ? {chunks} : {text:'The value is 1.'}
  }})
  const agent = await h.createAgent()
  await h.speak(agent,'Read index.js and explain the value. Analysis only.')
  const events = await h.readEvents(agent)
  assert.equal(h.adapter.requests.length,3)
  assert.equal(events.filter(e=>e.type==='tool/call').length,1)
  assert.equal(events.filter(e=>e.type==='assistant/attempt').length,1)
  assert.equal((await h.groundingMessages(agent)).length,0)
  assert.equal(events.filter(e=>e.type==='assistant/message').at(-1).data.message.content[0].text,'The value is 1.')
  assert.equal(events.filter(e=>e.type==='turn/end').at(-1).data.reason.kind,'completed')
})
