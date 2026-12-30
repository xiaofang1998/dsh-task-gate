import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import { apply } from '../index.js'

export function makeTempProject(prefix = 'dsh-task-gate-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' })
  return root
}

export function writeProjectFile(root, rel, content) {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
  return file
}

function runShell(shell, command, cwd, signal) {
  return new Promise((resolve) => {
    const isWindows = process.platform === 'win32'
    const env = { ...process.env }
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'Path'
    // npm prepends local node_modules/.bin directories to PATH. On Windows a
    // batch shim such as node.cmd can swallow a child exit code, which would
    // make verification tests observe 0 instead of the command's real code.
    // Use the exact Node running the tests so real shell exit codes survive.
    env[pathKey] = `${path.dirname(process.execPath)}${path.delimiter}${env[pathKey] ?? ''}`
    let executable
    let args
    if (shell === 'pwsh') {
      executable = isWindows ? 'powershell.exe' : 'pwsh'
      // Windows PowerShell 5.1 otherwise collapses a native command's exit 3 to 1.
      const script = `${command}\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`
      args = ['-NoProfile', '-NonInteractive', '-Command', script]
    } else {
      executable = isWindows ? 'bash.exe' : 'bash'
      args = ['-lc', command]
    }
    let child
    try {
      child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ spawnError: error, exitCode: null, stdout: '', stderr: '' })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const onAbort = () => child.kill()
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort)
      resolve({ spawnError: error, exitCode: null, stdout, stderr })
    })
    child.on('close', (code, signalName) => {
      signal?.removeEventListener('abort', onAbort)
      resolve({ exitCode: code, signal: signalName, stdout, stderr })
    })
  })
}

class FakeTools {
  constructor(agentCwd) {
    this.defs = new Map()
    this.agentCwd = agentCwd
    this.shell = new Map()
    this.calls = []
    const shells = process.platform === 'win32' ? ['pwsh'] : ['bash', 'pwsh']
    for (const name of shells) {
      this.shell.set(name, { name, description: `fake ${name}`, parameters: {} })
    }
  }

  register(definition) {
    this.defs.set(definition.name, definition)
    return () => this.defs.delete(definition.name)
  }

  getRegistration(name) {
    if (this.shell.has(name)) return this.shell.get(name)
    return this.defs.get(name)
  }

  async execute({ calls, agent, signal }) {
    const results = []
    for (const call of calls) {
      this.calls.push({ ...call, agent })
      if (!this.shell.has(call.name)) {
        results.push({
          callId: call.id,
          result: { isError: true, error: { message: `unknown tool ${call.name}` }, content: [] },
        })
        continue
      }
      const args = JSON.parse(call.arguments)
      const cwd = args.workdir ?? this.agentCwd.get(agent.id) ?? process.cwd()
      const outcome = await runShell(call.name, args.command, cwd, signal)
      if (outcome.spawnError) {
        results.push({
          callId: call.id,
          result: { isError: true, error: { message: outcome.spawnError.message }, content: [{ type: 'text', text: outcome.spawnError.message }] },
        })
        continue
      }
      results.push({
        callId: call.id,
        result: {
          isError: false,
          value: {
            kind: 'foreground',
            cwd,
            exitCode: outcome.exitCode,
            signal: outcome.signal ?? null,
            timedOut: false,
            aborted: false,
            timeoutMs: 600000,
            stdout: { text: outcome.stdout, truncated: false },
            stderr: { text: outcome.stderr, truncated: false },
            sandbox: { mode: 'test', denied: false },
          },
          content: [],
        },
      })
    }
    return { results, additionalContexts: [], concluded: false }
  }
}

export function createHarness({ cwd, config = {}, goalId = null, approvalOutcome = 'allowed-once', projectRoot } = {}) {
  const base = projectRoot ?? makeTempProject()
  writeProjectFile(base, 'scripts/pass-check.js', PASS_SCRIPT)
  writeProjectFile(base, 'scripts/ready-check.js', READY_SCRIPT)
  writeProjectFile(base, 'scripts/exit3.js', EXIT3_SCRIPT)
  writeProjectFile(base, 'scripts/output-check.js', OUTPUT_SCRIPT)
  const sessionCwd = cwd ?? base
  const sessionId = `session-${crypto.randomBytes(4).toString('hex')}`
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: { id: sessionId, cwd: sessionCwd, version: 4, createdAt: Date.now(), isSeeded: false } },
  }
  const tools = new FakeTools(new Map([[sessionId, sessionCwd]]))
  const sections = []
  const listeners = []
  const cleanups = []
  const goals = new Map()
  const approvals = []
  const approvalState = { outcome: approvalOutcome }
  if (goalId) goals.set(sessionId, { id: goalId, phase: 'active', revision: 1 })
  const approval = {
    async request(req) {
      approvals.push(req)
      return approvalState.outcome
    },
  }
  const ctx = {
    tools,
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {
          const index = sections.indexOf(section)
          if (index >= 0) sections.splice(index, 1)
        }
      },
    },
    get(key, _fallback) {
      if (key === 'workingDirectory') return { get: (session) => tools.agentCwd.get(session.id) ?? session.header.cwd }
      if (key === 'goals') return { get: (target) => goals.get(target.id) }
      if (key === 'approval') return approval
      return undefined
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    on(event, handler) {
      if (event === 'tools/pre-execute') listeners.push(handler)
      return () => {
        const index = listeners.indexOf(handler)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    logger: { warn() {} },
  }
  apply(ctx, config)
  let counter = 0
  const call = async (name, args = {}, target = agent) => {
    const definition = tools.defs.get(name)
    if (!definition) throw new Error(`plugin tool not registered: ${name}`)
    return definition.execute(args, {
      callId: `test-${++counter}`,
      name,
      arguments: args,
      agent: target,
      signal: new AbortController().signal,
      deferContext() {},
      concludeTurn() {},
    })
  }
  const newSession = (cwdForSession = sessionCwd, id = `session-${crypto.randomBytes(4).toString('hex')}`) => {
    tools.agentCwd.set(id, cwdForSession)
    return {
      id,
      session: { id, header: { id, cwd: cwdForSession, version: 4, createdAt: Date.now(), isSeeded: false } },
    }
  }
  const preExecute = async (name, args, target = agent) => {
    const handler = listeners[0]
    if (!handler) throw new Error('no tools/pre-execute listener')
    const next = async () => ({ kind: 'allow' })
    return handler({ callId: 'gate', name, arguments: args, agent: target, signal: new AbortController().signal }, next)
  }
  const contract = (target = agent) => {
    if (!sections[0]) return ''
    return sections[0].text({ session: target.session, agent: target, scope: target })
  }
  const dispose = () => {
    for (const cleanup of cleanups.splice(0)) cleanup()
  }
  return { base, cwd: sessionCwd, agent, sessionId, tools, ctx, sections, listeners, goals, approvals, approvalState, call, newSession, preExecute, contract, dispose }
}

export function setGoal(harness, goalId) {
  harness.goals.set(harness.agent.id, { id: goalId, phase: 'active', revision: 1 })
}

export const READY_CHECK = 'node scripts/ready-check.js'
export const READY_SCRIPT = "const fs=require('fs'); if(fs.readFileSync('src/app.js','utf8').includes('READY')){console.log('all good');process.exit(0)} else {console.log('not ready');process.exit(1)}\n"

export const PASS_CHECK = 'node scripts/pass-check.js'
export const PASS_SCRIPT = "console.log('plain pass')\n"

export const OUTPUT_CHECK = 'node scripts/output-check.js'
export const OUTPUT_SCRIPT = "const fs=require('fs'); fs.mkdirSync('reports',{recursive:true}); fs.writeFileSync('reports/out.txt','ok'); console.log('artifact ok')\n"

export const EXIT3_CHECK = 'node scripts/exit3.js'
export const EXIT3_SCRIPT = "console.log(42); process.exit(3)\n"
