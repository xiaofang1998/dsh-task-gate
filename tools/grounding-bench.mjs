/**
 * Reproducible execution-grounding benchmark.
 *
 * Uses the official isolated DSH AgentLoop testkit (default
 * %TEMP%/dsh-codex-memory-host, override with GROUNDING_HOST_RUNTIME) and a
 * scripted mock LLM. No network, no real provider, no profile changes.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as taskGate from '../index.js'
import { DEFAULT_EXECUTION_GROUNDING } from '../src/grounding/config.js'
import { analyzeTurn } from '../src/grounding/detector.js'
import {
  newExecutionState, observeSessionEvent, observeToolResult,
} from '../src/grounding/ledger.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const runtime = path.resolve(process.env.GROUNDING_HOST_RUNTIME || path.join(os.tmpdir(), 'dsh-codex-memory-host'))
const entry = (name) => path.join(runtime, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')
const ready = ['cordis', 'dsh-agent-loop-testkit', 'dsh-llm'].every((name) => fs.existsSync(entry(name)))
if (!ready) {
  console.error(`Official DSH testkit runtime not found at ${runtime}`)
  process.exit(1)
}

const [{ Context }, kit, llm] = await Promise.all([
  import(pathToFileURL(entry('cordis')).href),
  import(pathToFileURL(entry('dsh-agent-loop-testkit')).href),
  import(pathToFileURL(entry('dsh-llm')).href),
])
const AdapterBase = llm.LlmAdapter
const createUserMessage = llm.createUserMessage

function toolChunks(calls) {
  return (async function* () {
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index]
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: JSON.stringify(call.args ?? {}) }
      yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: JSON.stringify(call.args ?? {}) } }
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })()
}

function textChunks(text) {
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

class ScriptedAdapter extends AdapterBase {
  constructor(script) {
    super()
    this.script = script
    this.requests = []
  }
  async *stream(options) {
    const index = this.requests.length
    const entry = {
      index,
      body: JSON.stringify(options.messages ?? []),
      tools: (options.tools ?? []).map((tool) => tool.name),
      lastUser: [...(options.messages ?? [])]
        .reverse()
        .find((message) => message?.role === 'user' && message?.source?.kind !== undefined),
    }
    this.requests.push(entry)
    const step = await this.script(entry, this.requests)
    if (step?.tool) {
      yield* toolChunks([{ id: step.tool.id ?? `call-${index}`, name: step.tool.name, args: step.tool.args ?? {} }])
      return
    }
    yield* textChunks(step?.text ?? 'ok')
  }
}

function outputSchema() {
  return {
    schema: { type: 'object', additionalProperties: true, properties: {} },
    render: (_args, value) => [{ type: 'text', text: String(value?.content ?? 'ok') }],
  }
}

function fakeRead() {
  return {
    name: 'read', description: 'Read a file.',
    parameters: { type: 'object', additionalProperties: true, properties: { path: { type: 'string' } } },
    output: outputSchema(), host: 'explicit', isConcurrencySafe: () => false,
    async execute(args) { return { content: `content of ${args?.path ?? 'file'}`, summary: 'ok' } },
  }
}

async function runScenario({ enabled, script, turns = 1, workspace }) {
  const ctx = new Context()
  const adapter = new ScriptedAdapter(script)
  try {
    await kit.mountAgentLoopTestDependencies(ctx)
    ctx.tools.register(fakeRead())
    ctx.llm.registerAdapter(['mock'], adapter)
    await ctx.plugin(taskGate, {
      execution_grounding: { ...DEFAULT_EXECUTION_GROUNDING, enabled },
    })
    const harness = await kit.mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(`bench-${Math.random().toString(36).slice(2, 10)}`, { provider: 'mock', model: 'main' }, { cwd: workspace })
    const started = performance.now()
    for (let i = 0; i < turns; i += 1) {
      agent.followup(createUserMessage({ content: [{ type: 'text', text: `请解释第 ${i + 1} 个执行概念。` }], source: { kind: 'user' } }))
      await agent.whenIdle()
    }
    const elapsedMs = performance.now() - started
    const service = ctx.get('executionGrounding', false)
    const snapshot = service?.snapshot?.(agent.session) ?? null
    const events = await agent.session.readEvents(0, 500)
    const feedbackChars = events
      .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'execution-grounding')
      .reduce((sum, event) => sum + [...(event.data.content ?? []).map((block) => block.text ?? '').join('\n')].length, 0)
    return {
      requests: adapter.requests.length,
      inputChars: adapter.requests.reduce((sum, request) => sum + [...request.body].length, 0),
      elapsedMs,
      analysisMs: snapshot?.stats?.lastAnalysisMs ?? null,
      recoveries: snapshot?.recoveries ?? 0,
      feedbackChars,
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function microBenchmark() {
  const iterations = 3000
  const now = 1_000_000
  const state = newExecutionState({
    agent: { id: 'micro' }, session: { id: 'micro', header: { id: 'micro', cwd: process.cwd() } },
    root: null, visibleTools: ['read', 'edit', 'pwsh'], preset: 'micro',
  })
  observeSessionEvent(state, { type: 'turn/start', data: { turn: 1 }, seq: 1, time: now }, { now })
  observeSessionEvent(state, {
    type: 'user/message',
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请解释执行状态。' }] },
    seq: 2, time: now + 1,
  }, { now: now + 1 })
  const started = performance.now()
  for (let index = 0; index < iterations; index += 1) {
    const callId = `call-${index}`
    observeSessionEvent(state, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId, name: 'read', arguments: JSON.stringify({ path: 'index.js' }) },
      seq: 10 + index * 2, time: now + 10 + index,
    }, { now: now + 10 + index, maxEntries: 200 })
    observeToolResult(state, { callId, rootCallId: callId, name: 'read', arguments: { path: 'index.js' } }, {
      isError: false, value: { content: 'same' }, content: [{ type: 'text', text: 'same' }],
    }, { now: now + 20 + index, maxEntries: 200 })
  }
  const eventMs = performance.now() - started
  state.overflowTurn = null
  observeSessionEvent(state, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '这是基于当前记录的说明。' }], source: { kind: 'model', provider: 'mock', model: 'mock' } } },
    seq: 99999, time: now + 99999,
  }, { now: now + 99999 })
  const analysisStarted = performance.now()
  const analysisIterations = 1000
  for (let index = 0; index < analysisIterations; index += 1) {
    analyzeTurn(state, { config: DEFAULT_EXECUTION_GROUNDING, resolveTool: () => null, getTask: () => null })
  }
  const analysisMs = performance.now() - analysisStarted
  return {
    eventsProcessed: iterations * 2,
    eventMs: Number(eventMs.toFixed(3)),
    usPerEvent: Number((eventMs * 1000 / (iterations * 2)).toFixed(3)),
    analysisIterations,
    analysisMs: Number(analysisMs.toFixed(3)),
    usPerAnalysis: Number((analysisMs * 1000 / analysisIterations).toFixed(3)),
  }
}

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-grounding-bench-'))
try {
  fs.writeFileSync(path.join(workspace, 'index.js'), 'export const value = 1\n')
  const normalEnabled = []
  const normalDisabled = []
  for (let run = 0; run < 5; run += 1) {
    normalEnabled.push(await runScenario({ enabled: true, turns: 3, workspace, script: () => ({ text: '这是说明。' }) }))
    normalDisabled.push(await runScenario({ enabled: false, turns: 3, workspace, script: () => ({ text: '这是说明。' }) }))
  }
  const baseline = await runScenario({
    enabled: true, turns: 1, workspace,
    script(entry, requests) {
      if (requests.length === 1) return { tool: { id: 'read-1', name: 'read', args: { path: 'index.js' } } }
      return { text: '已读取 index.js。' }
    },
  })
  const recovery = await runScenario({
    enabled: true, turns: 1, workspace,
    script(entry, requests) {
      if (requests.length === 1) return { tool: { id: 'read-1', name: 'read', args: { path: 'index.js' } } }
      if (requests.length === 2) return { text: '我刚刚读取文件失败，客户端工具分发错误，所有工具都不可用。' }
      return { text: '已读取 index.js，继续处理。' }
    },
  })
  const enabledInputs = normalEnabled.map((item) => item.inputChars)
  const disabledInputs = normalDisabled.map((item) => item.inputChars)
  const result = {
    measuredAt: new Date().toISOString(),
    runtime: 'dsh 0.4.0-rc.1 official AgentLoop testkit, scripted mock LLM, isolated temp workspace',
    microBenchmark: microBenchmark(),
    normalPath: {
      runs: 5,
      turnsPerRun: 3,
      enabled: {
        requests: normalEnabled.map((item) => item.requests),
        inputChars: enabledInputs,
        elapsedMs: normalEnabled.map((item) => Number(item.elapsedMs.toFixed(3))),
        medianElapsedMs: Number(median(normalEnabled.map((item) => item.elapsedMs)).toFixed(3)),
        medianAnalysisMs: median(normalEnabled.map((item) => item.analysisMs ?? 0)),
      },
      disabled: {
        requests: normalDisabled.map((item) => item.requests),
        inputChars: disabledInputs,
        elapsedMs: normalDisabled.map((item) => Number(item.elapsedMs.toFixed(3))),
        medianElapsedMs: Number(median(normalDisabled.map((item) => item.elapsedMs)).toFixed(3)),
      },
      extraRequests: normalEnabled.reduce((sum, item) => sum + item.requests, 0) - normalDisabled.reduce((sum, item) => sum + item.requests, 0),
      extraInputChars: enabledInputs.reduce((sum, value) => sum + value, 0) - disabledInputs.reduce((sum, value) => sum + value, 0),
      medianLatencyDeltaMs: Number((median(normalEnabled.map((item) => item.elapsedMs)) - median(normalDisabled.map((item) => item.elapsedMs))).toFixed(3)),
    },
    recoveryPath: {
      baselineRequests: baseline.requests,
      recoveredRequests: recovery.requests,
      extraRequests: recovery.requests - baseline.requests,
      feedbackChars: recovery.feedbackChars,
      baselineInputChars: baseline.inputChars,
      recoveredInputChars: recovery.inputChars,
      extraRequestInputChars: recovery.inputChars - baseline.inputChars,
      recoveries: recovery.recoveries,
    },
  }
  const outDir = path.join(root, 'results')
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'execution-grounding-benchmark.json'), `${JSON.stringify(result, null, 2)}\n`)
  console.log(JSON.stringify(result, null, 2))
} finally {
  fs.rmSync(workspace, { recursive: true, force: true })
}
