import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { TaskGateError } from './errors.js'

export const TASK_ROOT = '.dsh/tasks'
export const BINDINGS = '.bindings'
export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
export const DEFAULT_EXCLUDES = Object.freeze([
  '.git',
  '.git/**',
  '.dsh/tasks',
  '.dsh/tasks/**',
  'node_modules/**',
  'coverage/**',
  '.nyc_output/**',
  'test-results/**',
  'playwright-report/**',
  '.pytest_cache/**',
  '__pycache__/**',
  '.cache/**',
  '.tmp/**',
  '*.log',
  '*.tmp',
])

export function isTaskId(value) {
  return typeof value === 'string' && TASK_ID_RE.test(value)
}

export function assertTaskId(value) {
  if (!isTaskId(value)) throw new TaskGateError('invalid_task_id', 'task_id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$')
  return value
}

export function slugify(value, fallback = 'task') {
  const slug = String(value ?? '')
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, ' ')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
    .slice(0, 40)
  return slug || fallback
}

export function makeTaskId(goal, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-')
  return `${stamp}-${slugify(goal)}-${crypto.randomBytes(3).toString('hex')}`.slice(0, 80)
}

export function normalizeRelPath(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new TaskGateError('invalid_path', 'file paths must be non-empty strings')
  const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '')
  if (path.isAbsolute(value) || /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/')) {
    throw new TaskGateError('invalid_path', `project files must be relative: ${value}`)
  }
  const clean = path.posix.normalize(normalized)
  if (clean === '..' || clean.startsWith('../')) throw new TaskGateError('invalid_path', `project files must stay inside the project: ${value}`)
  return clean === '.' ? '' : clean
}

export function findProjectRoot(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') throw new TaskGateError('cwd_missing', 'session has no working directory')
  let current = path.resolve(cwd)
  try {
    if (!fs.statSync(current).isDirectory()) current = path.dirname(current)
  } catch {
    throw new TaskGateError('cwd_missing', `working directory does not exist: ${cwd}`)
  }
  for (;;) {
    if (fs.existsSync(path.join(current, '.git'))) return current
    const parent = path.dirname(current)
    if (parent === current) return path.resolve(cwd)
    current = parent
  }
}

export function tasksRoot(root) {
  return path.join(root, TASK_ROOT)
}

export function taskDir(root, id) {
  return path.join(tasksRoot(root), assertTaskId(id))
}

export function bindingFile(root, sessionId) {
  const digest = crypto.createHash('sha256').update(String(sessionId)).digest('hex')
  return path.join(tasksRoot(root), BINDINGS, `${digest}.json`)
}

export function readBinding(root, sessionId) {
  try {
    const value = JSON.parse(fs.readFileSync(bindingFile(root, sessionId), 'utf8'))
    return isTaskId(value?.task_id) ? value : null
  } catch {
    return null
  }
}

export function writeBinding(root, sessionId, taskId, nowIso) {
  const dir = path.join(tasksRoot(root), BINDINGS)
  fs.mkdirSync(dir, { recursive: true })
  const file = bindingFile(root, sessionId)
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify({ session_id: String(sessionId), task_id: taskId, bound_at: nowIso }, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

export function listTaskIds(root) {
  const dir = tasksRoot(root)
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isTaskId(entry.name) && fs.existsSync(path.join(dir, entry.name, 'STATUS.json')))
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

function globToRegExp(pattern) {
  let out = '^'
  const value = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
  for (let index = 0; index < value.length; index++) {
    const char = value[index]
    if (char === '*') {
      if (value[index + 1] === '*') {
        index++
        if (value[index + 1] === '/') {
          index++
          out += '(?:.*/)?'
        } else {
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
    } else if (char === '?') {
      out += '[^/]'
    } else {
      out += char.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
    }
  }
  return new RegExp(`${out}$`)
}

export function compileExcludes(extra = []) {
  return [...DEFAULT_EXCLUDES, ...extra].map((pattern) => ({ pattern, re: globToRegExp(pattern) }))
}

export const DEFAULT_OUTPUT_PATTERNS = Object.freeze([
  '*.log',
  '*.tmp',
  'coverage/**',
  'test-results/**',
  'playwright-report/**',
  '.pytest_cache/**',
  '__pycache__/**',
  '.nyc_output/**',
  '.cache/**',
  '*.tsbuildinfo',
  'junit*.xml',
])

export function compileOutputPatterns(extra = []) {
  return [...DEFAULT_OUTPUT_PATTERNS, ...extra].map((pattern) => ({ pattern, re: globToRegExp(pattern) }))
}

export function matchesAny(rel, compiled) {
  const value = rel.replace(/\\/g, '/')
  return compiled.some(({ re }) => re.test(value))
}

export function isExcluded(rel, compiled) {
  const value = rel.replace(/\\/g, '/')
  return compiled.some(({ re }) => re.test(value))
}

export function resolveSessionCwd(session, ctx) {
  const id = session?.header?.id ?? session?.id
  if (!id) throw new TaskGateError('session_missing', 'this tool requires a bound Agent session')
  let cwd
  try {
    cwd = ctx.get('workingDirectory', false)?.get?.(session)
  } catch {
    cwd = undefined
  }
  cwd = cwd ?? session.header.cwd
  if (!cwd) throw new TaskGateError('cwd_missing', 'session has no working directory')
  return { sessionId: String(id), cwd: path.resolve(cwd) }
}

export function sessionRoot(session, ctx) {
  const { sessionId, cwd } = resolveSessionCwd(session, ctx)
  return { sessionId, cwd, root: findProjectRoot(cwd) }
}

export function safeReadJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}
