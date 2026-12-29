import crypto from 'node:crypto'
import { clip } from './model.js'

export function limitLog(value, max) {
  const text = String(value ?? '')
  if (text.length <= max) return { text, truncated: false }
  const head = Math.max(0, Math.floor((max - 64) / 2))
  const tail = Math.max(0, max - 64 - head)
  return {
    text: `${text.slice(0, head)}\n[log truncated: ${text.length - head - tail} characters omitted]\n${text.slice(-tail)}`,
    truncated: true,
  }
}

function toolNameFor(check) {
  if (check.shell === 'pwsh' || check.shell === 'bash') return check.shell
  return process.platform === 'win32' ? 'pwsh' : 'bash'
}

function combineOutput(value) {
  const stdout = value?.stdout?.text ?? ''
  const stderr = value?.stderr?.text ?? ''
  if (!stderr) return stdout
  return `${stdout}${stdout && !stdout.endsWith('\n') ? '\n' : ''}[stderr]\n${stderr}`
}

function checkOutputMatch(pattern, output) {
  if (!pattern) return { matched: true }
  try {
    return { matched: new RegExp(pattern, 'm').test(output) }
  } catch (error) {
    return { matched: false, error: `invalid output_match regex: ${error.message}` }
  }
}

export async function runCheck({ ctx, agent, signal, check, task, config, root }) {
  const started = Date.now()
  const shell = toolNameFor(check)
  const timeoutMs = check.timeout_ms ?? config.command_timeout_ms
  const base = {
    id: check.id,
    label: check.label,
    command: check.command,
    shell,
    expected_exit_code: check.expected_exit_code,
    output_match: check.output_match,
    required: check.required !== false,
    user_locked: check.user_locked === true,
    duration_ms: 0,
    exit_code: null,
    passed: false,
    failure: null,
    log: '',
    log_truncated: false,
  }

  let registration
  try {
    registration = ctx.tools.getRegistration?.(shell, agent)
  } catch (error) {
    return { ...base, duration_ms: Date.now() - started, failure: `cannot resolve ${shell}: ${error.message}` }
  }
  if (!registration) {
    return {
      ...base,
      duration_ms: Date.now() - started,
      failure: `the current Agent does not offer the ${shell} tool; install/enable it or use another shell`,
    }
  }

  let batch
  try {
    batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: `task-gate-${crypto.randomUUID()}`,
        name: shell,
        arguments: JSON.stringify({
          description: `Verify ${task.id}: ${check.label}`,
          command: check.command,
          workdir: root,
          timeoutMs,
        }),
      }],
      signal,
      agent,
      maxParallelToolCalls: 1,
    })
  } catch (error) {
    return {
      ...base,
      duration_ms: Date.now() - started,
      failure: `verification command could not be dispatched: ${error.message}`,
      log: clip(error?.stack ?? String(error), config.max_log_chars),
    }
  }

  const entry = batch?.results?.[0]
  const result = entry?.result
  if (!result) {
    return { ...base, duration_ms: Date.now() - started, failure: 'verification command returned no result' }
  }
  if (result.isError) {
    const message = result.error?.message ?? result.error ?? 'tool execution failed'
    const content = Array.isArray(result.content)
      ? result.content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
      : ''
    const log = limitLog(content || String(message), config.max_log_chars)
    return {
      ...base,
      duration_ms: Date.now() - started,
      failure: `tool error: ${String(message)}`,
      log: log.text,
      log_truncated: log.truncated,
    }
  }

  const value = result.value ?? {}
  if (value.kind !== 'foreground') {
    const detail = value.kind === 'promoted'
      ? `command exceeded its timeout and was promoted to background job ${value.jobId}; verification requires a foreground exit`
      : `unexpected command result kind: ${value.kind ?? 'unknown'}`
    return {
      ...base,
      duration_ms: Date.now() - started,
      failure: detail,
      log: limitLog(value.output ?? '', config.max_log_chars).text,
    }
  }

  const output = combineOutput(value)
  const limited = limitLog(output, config.max_log_chars)
  const expected = check.expected_exit_code
  const exitCode = value.exitCode === null || value.exitCode === undefined ? null : Number(value.exitCode)
  const outputMatch = checkOutputMatch(check.output_match, output)
  const failures = []
  if (value.aborted) failures.push('command was aborted')
  if (value.timedOut) failures.push(`timed out after ${value.timeoutMs ?? timeoutMs} ms`)
  if (value.sandbox?.denied) failures.push(`sandbox denied the command under ${value.sandbox.mode ?? 'unknown'} mode`)
  if (exitCode !== expected) failures.push(`exit code ${exitCode === null ? 'null' : exitCode} (expected ${expected})`)
  if (!outputMatch.matched) failures.push(outputMatch.error ?? `output did not match /${check.output_match}/`)

  return {
    ...base,
    duration_ms: Date.now() - started,
    exit_code: exitCode,
    passed: failures.length === 0,
    failure: failures.length > 0 ? failures.join('; ') : null,
    log: limited.text,
    log_truncated: limited.truncated || value.stdout?.truncated === true || value.stderr?.truncated === true,
    stdout_truncated: value.stdout?.truncated === true,
    stderr_truncated: value.stderr?.truncated === true,
    sandbox: value.sandbox ?? null,
  }
}

export async function runChecks({ ctx, agent, signal, task, config, root }) {
  const results = []
  for (const check of task.checks) {
    if (signal?.aborted) {
      results.push({
        id: check.id,
        label: check.label,
        command: check.command,
        shell: toolNameFor(check),
        expected_exit_code: check.expected_exit_code,
        output_match: check.output_match,
        required: check.required !== false,
        user_locked: check.user_locked === true,
        duration_ms: 0,
        exit_code: null,
        passed: false,
        failure: 'verification aborted before this check started',
        log: '',
        log_truncated: false,
      })
      continue
    }
    results.push(await runCheck({ ctx, agent, signal, check, task, config, root }))
  }
  return results
}
