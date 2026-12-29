import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { TaskGateError } from './errors.js'
import { taskDir, tasksRoot, assertTaskId, isTaskId } from './pathing.js'
import { createTask, nowIso, validateTask, clip } from './model.js'
import { renderTaskMarkdown, renderPlanMarkdown, renderCompletedMarkdown } from './render.js'

const locks = new Map()

export function atomicWriteFile(file, content) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, file)
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}

export function withTaskLock(root, id, operation) {
  const key = taskDir(root, id)
  const previous = locks.get(key) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(operation)
  const stored = current.catch(() => {})
  locks.set(key, stored)
  return current.finally(() => {
    if (locks.get(key) === stored) locks.delete(key)
  })
}

export function taskStatusFile(root, id) {
  return path.join(taskDir(root, id), 'STATUS.json')
}

export function readTask(root, id) {
  assertTaskId(id)
  const directory = taskDir(root, id)
  let task
  try {
    task = JSON.parse(fs.readFileSync(path.join(directory, 'STATUS.json'), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') throw new TaskGateError('task_not_found', `task not found: ${id}`)
    throw new TaskGateError('corrupt_task', `cannot read STATUS.json for ${id}: ${error.message}`)
  }
  validateTask(task)
  if (task.id !== id) throw new TaskGateError('corrupt_task', `task id mismatch: ${task.id}`)
  return task
}

export function loadTask(root, id) {
  return readTask(root, id)
}

function renderTaskFiles(root, task) {
  const directory = taskDir(root, task.id)
  fs.writeFileSync(path.join(directory, 'PLAN.md'), renderPlanMarkdown(task), 'utf8')
}

export function writeNewTask(root, task) {
  const directory = taskDir(root, task.id)
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, 'TASK.md'), renderTaskMarkdown(task), 'utf8')
  fs.writeFileSync(path.join(directory, 'PLAN.md'), renderPlanMarkdown(task), 'utf8')
  atomicWriteFile(path.join(directory, 'STATUS.json'), `${JSON.stringify(task, null, 2)}\n`)
}

export async function initTask(root, options) {
  const id = assertTaskId(options.id)
  return withTaskLock(root, id, async () => {
    if (fs.existsSync(taskDir(root, id))) throw new TaskGateError('task_exists', `task already exists: ${id}`)
    const task = createTask({ ...options, id, root })
    writeNewTask(root, task)
    return task
  })
}

export async function mutateTask(root, id, options, mutator) {
  return withTaskLock(root, id, async () => {
    const task = readTask(root, id)
    if (options.expectedRevision !== undefined && task.revision !== options.expectedRevision) {
      throw new TaskGateError(
        'revision_conflict',
        `task revision changed: expected ${options.expectedRevision}, current ${task.revision}; read task_status and retry`,
        { expected: options.expectedRevision, actual: task.revision },
      )
    }
    if (task.phase === 'done' && options.allowDone !== true) {
      throw new TaskGateError('task_completed', `task ${id} is already done; create a new task to continue work`)
    }
    const result = await mutator(task)
    if (result?.skipWrite === true) return { task: result.task ?? task, value: result.value, changed: false }
    task.revision += 1
    task.updated_at = nowIso(options.now ?? Date.now())
    validateTask(task)
    atomicWriteFile(taskStatusFile(root, id), `${JSON.stringify(task, null, 2)}\n`)
    renderTaskFiles(root, task)
    return { task, value: result?.value, changed: true }
  })
}

export async function mutateTaskWithCompletion(root, id, options, mutator) {
  return withTaskLock(root, id, async () => {
    const task = readTask(root, id)
    if (options.expectedRevision !== undefined && task.revision !== options.expectedRevision) {
      throw new TaskGateError('revision_conflict', `task revision changed: expected ${options.expectedRevision}, current ${task.revision}`)
    }
    if (task.phase === 'done') throw new TaskGateError('task_completed', `task ${id} is already done`)
    const result = await mutator(task)
    if (result?.skipWrite === true) return { task: result.task ?? task, value: result.value, changed: false }
    task.revision += 1
    task.updated_at = nowIso(options.now ?? Date.now())
    validateTask(task)
    const directory = taskDir(root, id)
    if (task.phase === 'done' && task.completion) {
      atomicWriteFile(path.join(directory, 'COMPLETED.md'), renderCompletedMarkdown(task))
    }
    atomicWriteFile(taskStatusFile(root, id), `${JSON.stringify(task, null, 2)}\n`)
    renderTaskFiles(root, task)
    return { task, value: result?.value, changed: true }
  })
}

export function readTaskFile(root, id, name, max = 200000) {
  try {
    return clip(fs.readFileSync(path.join(taskDir(root, id), name), 'utf8'), max)
  } catch {
    return null
  }
}

export function listTasks(root) {
  let entries = []
  try {
    entries = fs.readdirSync(tasksRoot(root), { withFileTypes: true })
  } catch {
    return []
  }
  const tasks = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !isTaskId(entry.name)) continue
    if (!fs.existsSync(path.join(tasksRoot(root), entry.name, 'STATUS.json'))) continue
    try {
      tasks.push(readTask(root, entry.name))
    } catch {
      // A damaged task remains on disk and is reported when opened directly.
    }
  }
  return tasks.sort((left, right) => right.updated_at.localeCompare(left.updated_at))
}

export function taskDirectorySize(root, id) {
  let total = 0
  try {
    for (const name of fs.readdirSync(taskDir(root, id))) {
      try { total += fs.statSync(path.join(taskDir(root, id), name)).size } catch {}
    }
  } catch {}
  return total
}
