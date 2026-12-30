const READ_TOOL_NAMES = new Set([
  'read', 'read_file', 'view_image', 'glob', 'grep', 'list_dir', 'list_files', 'search_files', 'ls',
])
const WRITE_TOOL_NAMES = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'apply_patch', 'str_replace_editor', 'create_file',
  'delete_file', 'move_file', 'rename_file', 'replace_file', 'patch',
])
const SHELL_TOOL_NAMES = new Set(['pwsh', 'bash', 'shell', 'terminal', 'exec', 'command', 'powershell', 'cmd'])
const PTC_TOOL_NAMES = new Set(['run_code', 'cua_run_code'])
const META_TOOL_NAMES = new Set([
  'tool_budget', 'tool_budget_restore', 'todo_write', 'update_goal', 'get_goal', 'ask_user_question',
  'wait_agent', 'list_agents', 'send_message', 'job_output', 'job_list', 'job_kill', 'job_start',
])

const TEST_COMMAND = /(?:^|[\s&|;])(?:node\s+--test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|pytest|python\s+-m\s+pytest|vitest|jest|mocha|ava|go\s+test|cargo\s+test|dotnet\s+test|mvn\s+test|gradle\s+test|make\s+test)\b/i

const BLOCKING_CODES = new Set([
  'APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE', 'PERMISSION_DENIED',
  'ACCESS_DENIED', 'SANDBOX_DENIED', 'EACCES', 'EPERM', 'ABORTED', 'ABORTED_BEFORE_DISPATCH',
  'CANCELLED', 'CANCELED', 'TIMEOUT', 'ETIMEDOUT', 'DEADLINE_EXCEEDED', 'INPUT_REQUIRED',
  'MISSING_INPUT', 'USER_CANCELLED',
])

export function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

export function clipText(value, max, ellipsis = '…') {
  const text = String(value ?? '')
  if (max <= 0) return ''
  const chars = [...text]
  if (chars.length <= max) return text
  const tail = [...ellipsis]
  if (max <= tail.length) return tail.slice(0, max).join('')
  return chars.slice(0, max - tail.length).join('') + ellipsis
}

export function classifyTool(name) {
  const tool = String(name ?? '')
  if (READ_TOOL_NAMES.has(tool) || /^(?:read|view|list|search)[_-]?(?:file|image|dir|files)?$/i.test(tool)) {
    return { family: 'read', readOnly: true, meta: false }
  }
  if (WRITE_TOOL_NAMES.has(tool) || /^(?:write|edit|patch|create|delete|remove|rename|move|save|replace)[_-]?(?:file|patch|editor)?$/i.test(tool)) {
    return { family: 'write', readOnly: false, meta: false }
  }
  if (SHELL_TOOL_NAMES.has(tool)) return { family: 'shell', readOnly: false, meta: false }
  if (PTC_TOOL_NAMES.has(tool)) return { family: 'ptc', readOnly: false, meta: false }
  if (tool.startsWith('task_')) return { family: 'task', readOnly: false, meta: false }
  if (META_TOOL_NAMES.has(tool) || tool.startsWith('memory_')) return { family: 'meta', readOnly: true, meta: true }
  return { family: 'other', readOnly: false, meta: false }
}

// Direct offline Node fixtures are common in small projects. Only accept one
// unambiguous script invocation: the exit status of a chain can mask failures.
const NODE_FIXTURE = /^\s*node(?:\.exe)?[ \t]+(?:\.[\\/])?tests?[\\/][\w.-]+(?:[\\/][\w.-]+)*\.[cm]?js\s*$/i

export function isTestCommand(command) {
  return typeof command === 'string' && (TEST_COMMAND.test(command) ||
    (NODE_FIXTURE.test(command) && !/(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(command.replace(/^\s*node(?:\.exe)?[ \t]+\.[\\/]/i, ''))))
}

function pushPath(out, value) {
  if (typeof value !== 'string') return
  const clean = value.trim().replace(/^["']|["']$/g, '')
  if (!clean || clean.length > 320 || out.includes(clean)) return
  out.push(clean)
}

export function extractPaths(args) {
  const out = []
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    for (const key of ['path', 'file_path', 'file', 'target', 'filename']) {
      pushPath(out, args[key])
    }
    for (const key of ['paths', 'files']) {
      if (Array.isArray(args[key])) for (const value of args[key]) pushPath(out, value)
    }
    for (const key of ['patch', 'raw', 'input', 'diff']) {
      if (typeof args[key] !== 'string') continue
      for (const match of args[key].matchAll(/^\*\*\*\s+(?:Add|Update|Delete|Move to)\s+File:\s*(.+)$/gm)) {
        pushPath(out, match[1])
      }
    }
  }
  return out.slice(0, 16)
}

export function patchFileOp(args) {
  if (!args || typeof args !== 'object') return null
  const patch = [args.input, args.patch, args.raw, args.diff].find(item => typeof item === 'string') ?? ''
  if (patch && /^\*\*\*\s+Delete\s+File:/m.test(patch)) return 'delete'
  if (patch && /^\*\*\*\s+(?:Add|Update|Move to)\s+File:/m.test(patch)) return 'modify'
  return null
}

function extractExitCode(value, text) {
  for (const candidate of [value?.exitCode, value?.exit_code, value?.code]) {
    if (Number.isInteger(candidate)) return candidate
  }
  const match = String(text ?? '').match(/(?:exit\s*code|exitCode|退出码|exited with code)\s*[:=]?\s*(-?\d+)/i)
  return match ? Number(match[1]) : null
}

export function parseTestCounts(text) {
  const source = String(text ?? '')
  // Do not let a number from the previous line become the next label's count.
  const count = label => {
    const before = new RegExp('(?:^|[^0-9])(\\d+)[ \\t]+(?:' + label + ')(?![a-z])', 'i')
    const after = new RegExp('^[ \\t#ℹ]*(?:' + label + ')[ \\t:：]+(\\d+)(?![0-9])', 'im')
    const match = source.match(after) ?? source.match(before)
    return match ? Number(match[1]) : null
  }
  const passedCount = count('passed|passing|pass|通过')
  const failedCount = count('failed|failing|fail|失败')
  return { passedCount, failedCount }
}

function normalizeErrorCode(value) {
  const raw = value?.info?.code ?? value?.code ?? value?.error?.code
  return typeof raw === 'string' && raw.trim() ? raw.trim().toUpperCase().slice(0, 64) : null
}

function isBlocking(code, message) {
  if (code && BLOCKING_CODES.has(code)) return true
  if (code && /^(?:APPROVAL_|PERMISSION_|ACCESS_|SANDBOX_|ABORT|CANCEL|TIMEOUT|ETIMEDOUT|DEADLINE)/.test(code)) return true
  return /(?:permission denied|access denied|拒绝访问|没有权限|未授权|user (?:rejected|cancelled|canceled)|approval (?:rejected|cancelled|unavailable)|timed out|timeout|超时|aborted|cancelled|canceled|已取消|缺少必要|missing (?:input|required)|unavailable|service unavailable|外部服务|sandbox denied)/i.test(message)
}

/**
 * Normalize a native or PTC tool outcome into compact, non-sensitive execution facts.
 * Only status, exit code, counts, paths and error identity leave this function; result
 * text is inspected locally and never retained.
 */
export function analyzeToolResult({ name, args = {}, result, event, testCommand = false }) {
  const value = result?.value
  const isError = result?.isError === true || event?.isError === true
  const error = result?.error ?? event?.error ?? null
  const content = result?.content ?? event?.content
  const text = textOfContent(content)
  const info = classifyTool(name)
  const exitCode = info.family === 'shell' || name === 'task_verify'
    ? extractExitCode(value, text) : null
  const errorCode = normalizeErrorCode(error)
  const errorMessage = String(error?.message ?? error?.info?.reason ?? value?.error ?? '')
  const command = typeof args?.command === 'string' ? args.command : ''
  const test = testCommand || name === 'task_verify' || isTestCommand(command)
  let status = 'success'

  if (isError) {
    status = 'failed'
  } else if (value && typeof value === 'object') {
    if (value.timedOut === true) status = 'timeout'
    else if (value.aborted === true) status = 'cancelled'
    else if (value.sandbox?.denied === true) status = 'denied'
    else if (Number.isInteger(value.exitCode) && value.exitCode !== 0) status = 'failed'
    else if (value.ok === false) status = 'failed'
    else if (['failed', 'invalid', 'empty'].includes(value.status)) status = 'failed'
    else if (value.passed === false) status = 'failed'
  }
  if (status === 'success' && exitCode !== null && exitCode !== 0) status = 'failed'
  if (status === 'failed') {
    if (errorCode && /TIMEOUT|ETIMEDOUT|DEADLINE/.test(errorCode)) status = 'timeout'
    else if (errorCode && /ABORT|CANCEL/.test(errorCode)) status = 'cancelled'
    else if (errorCode && /PERMISSION|ACCESS|SANDBOX|APPROVAL/.test(errorCode)) status = 'denied'
    else if (/timed out|timeout|超时/i.test(errorMessage || text)) status = 'timeout'
    else if (/aborted|cancelled|canceled|已取消/i.test(errorMessage || text)) status = 'cancelled'
    else if (/permission denied|access denied|拒绝访问|approval rejected|user rejected|sandbox denied/i.test(errorMessage || text)) status = 'denied'
  }

  let testPassed = null
  let counts
  if (test) {
    counts = parseTestCounts(text)
    if (status === 'success' && (counts.failedCount ?? 0) > 0) status = 'failed'
    if (status === 'success' && value?.status && value.status !== 'passed' && name === 'task_verify') status = 'failed'
    const confirmed = (exitCode === 0 && counts.passedCount !== 0) || (counts.passedCount ?? 0) > 0
      || value?.passed === true || value?.status === 'passed'
    if (status === 'success' && (!confirmed || value?.kind === 'background')) status = 'unknown'
    testPassed = status === 'unknown' ? null : status === 'success'
  }
  const fileOp = info.family === 'read' ? 'read' : info.family === 'write' ? (patchFileOp(args) ?? 'modify') : null
  return {
    status,
    isError,
    errorCode,
    exitCode,
    test: test ? { isTest: true, passed: testPassed, passedCount: counts.passedCount, failedCount: counts.failedCount } : null,
    fileOp,
    pruned: /\[tool_budget:\s*result pruned|recover with tool_budget_restore/i.test(text),
    // Reading a source file containing "timeout" is not a failed operation.
    // PTC dispatches carry their own outcomes, independent of the display text.
    blocker: ['denied', 'timeout', 'cancelled'].includes(status) ||
      isBlocking(errorCode, errorMessage || (status === 'success' ? '' : text)),
    valueStatus: typeof value?.status === 'string' ? value.status : null,
  }
}
