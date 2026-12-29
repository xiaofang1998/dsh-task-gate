import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { compileExcludes, compileOutputPatterns, isExcluded, matchesAny, normalizeRelPath, taskDir } from './pathing.js'
import { gateFingerprint, planFiles, sha256 } from './model.js'
import { atomicWriteFile } from './task-store.js'

const MAX_HASH_BYTES = 8 * 1024 * 1024
export const SCOPE_SCAN_LIMIT = 20000
const SCOPE_BASELINE_VERSION = 1

function hashFile(file, size) {
  const hash = crypto.createHash('sha256')
  if (size <= MAX_HASH_BYTES) {
    hash.update(fs.readFileSync(file))
    return hash.digest('hex')
  }
  const fd = fs.openSync(file, 'r')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    let read
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read))
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

function parseStatus(output) {
  const changed = new Map()
  const parts = output.split('\0')
  for (let index = 0; index < parts.length; index++) {
    const entry = parts[index]
    if (!entry) continue
    const xy = entry.slice(0, 2)
    const file = entry.slice(3)
    if (file) changed.set(file.replace(/\\/g, '/'), xy)
    if (/[RC]/.test(xy)) {
      const other = parts[++index]
      if (other) changed.set(other.replace(/\\/g, '/'), xy)
    }
  }
  return changed
}

function parseIndex(output) {
  const tracked = new Map()
  for (const entry of output.split('\0')) {
    if (!entry) continue
    const tab = entry.indexOf('\t')
    if (tab < 0) continue
    const [mode, sha, stage] = entry.slice(0, tab).split(' ')
    const file = entry.slice(tab + 1).replace(/\\/g, '/')
    if (!mode || !sha || !stage) continue
    const prior = tracked.get(file)
    if (!prior || stage === '0' || prior.stage !== '0') {
      tracked.set(file, { mode, sha, stage })
    }
  }
  return tracked
}

function gitScope(root) {
  try {
    const status = execFileSync(
      'git',
      ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const index = execFileSync(
      'git',
      ['-C', root, 'ls-files', '-s', '-z'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    return { changed: parseStatus(status), tracked: parseIndex(index) }
  } catch {
    return null
  }
}

function walkFiles(root, compiled, sinceMs = 0, limit = SCOPE_SCAN_LIMIT) {
  const files = []
  const pending = [root]
  let truncated = false
  while (pending.length > 0 && !truncated) {
    const current = pending.pop()
    let entries
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name)
      const rel = path.relative(root, absolute).replace(/\\/g, '/')
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!isExcluded(`${rel}/`, compiled) && !isExcluded(rel, compiled)) pending.push(absolute)
      } else if (entry.isFile()) {
        if (isExcluded(rel, compiled)) continue
        if (sinceMs > 0) {
          try {
            if (fs.statSync(absolute).mtimeMs < sinceMs) continue
          } catch {
            continue
          }
        }
        if (files.length >= limit) { truncated = true; break }
        files.push(rel)
      }
    }
  }
  return { files, truncated }
}

function scopeBaselineFile(root, task) {
  return path.join(taskDir(root, task.id), 'SCOPE_BASELINE.json')
}

function readScopeBaseline(root, task) {
  try {
    const value = JSON.parse(fs.readFileSync(scopeBaselineFile(root, task), 'utf8'))
    if (!value || value.version !== SCOPE_BASELINE_VERSION || path.resolve(value.root) !== path.resolve(root) || !Array.isArray(value.files)) return null
    const files = []
    for (const entry of value.files) {
      if (!entry || typeof entry.path !== 'string') return null
      let rel
      try { rel = normalizeRelPath(entry.path) } catch { return null }
      if (!rel) continue
      files.push({
        path: rel,
        size: Number.isInteger(entry.size) ? entry.size : null,
        mtime_ms: Number.isFinite(entry.mtime_ms) ? entry.mtime_ms : null,
        ctime_ms: Number.isFinite(entry.ctime_ms) ? entry.ctime_ms : null,
        sha256: typeof entry.sha256 === 'string' ? entry.sha256 : null,
      })
    }
    return {
      version: SCOPE_BASELINE_VERSION,
      root: path.resolve(root),
      limit: Number.isInteger(value.limit) ? value.limit : SCOPE_SCAN_LIMIT,
      truncated: value.truncated === true,
      files,
    }
  } catch {
    return null
  }
}

export function captureScopeBaseline(root, task, config, limit = SCOPE_SCAN_LIMIT) {
  const compiled = compileExcludes(config.extra_exclude)
  const walked = walkFiles(root, compiled, 0, limit)
  const rootResolved = path.resolve(root)
  const files = []
  for (const rel of walked.files) {
    const absolute = path.resolve(rootResolved, rel)
    if (!absolute.startsWith(rootResolved + path.sep) && absolute !== rootResolved) continue
    let stat
    try { stat = fs.lstatSync(absolute) } catch { continue }
    if (!stat.isFile() || stat.isSymbolicLink()) continue
    let digest = null
    try { digest = hashFile(absolute, stat.size) } catch {}
    files.push({ path: rel, size: stat.size, mtime_ms: Math.round(stat.mtimeMs), ctime_ms: Math.round(stat.ctimeMs), sha256: digest })
  }
  files.sort((left, right) => left.path.localeCompare(right.path))
  const baseline = {
    version: SCOPE_BASELINE_VERSION,
    root: rootResolved,
    limit,
    truncated: walked.truncated,
    files,
  }
  atomicWriteFile(scopeBaselineFile(root, task), `${JSON.stringify(baseline, null, 2)}\n`)
  return baseline
}

export function sealScopeBaseline(root, task, currentFiles, { truncated = false } = {}) {
  const existing = readScopeBaseline(root, task)
  const baseline = existing ?? { version: SCOPE_BASELINE_VERSION, root: path.resolve(root), limit: SCOPE_SCAN_LIMIT, truncated: false, files: [] }
  const byPath = new Map(baseline.files.map(entry => [entry.path, entry]))
  for (const file of Array.isArray(currentFiles) ? currentFiles : []) {
    if (!file || typeof file.path !== 'string' || !Number.isInteger(file.size) || !Number.isFinite(file.mtime_ms) || typeof file.sha256 !== 'string') continue
    byPath.set(file.path, {
      path: file.path,
      size: file.size,
      mtime_ms: file.mtime_ms,
      ctime_ms: Number.isFinite(file.ctime_ms) ? file.ctime_ms : null,
      sha256: file.sha256,
    })
  }
  const files = [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path))
  const next = {
    version: SCOPE_BASELINE_VERSION,
    root: path.resolve(root),
    limit: baseline.limit,
    truncated: baseline.truncated || truncated === true,
    files,
  }
  atomicWriteFile(scopeBaselineFile(root, task), `${JSON.stringify(next, null, 2)}\n`)
  return next
}

function loadOrCaptureScopeBaseline(root, task, config) {
  return readScopeBaseline(root, task) ?? captureScopeBaseline(root, task, config)
}

export function ensureScopeBaseline(root, task, config) {
  return gitScope(root) ? null : loadOrCaptureScopeBaseline(root, task, config)
}

export function collectScopePaths(root, task, config, { strict = false } = {}) {
  const compiled = compileExcludes(config.extra_exclude)
  const outputPatterns = compileOutputPatterns([
    ...(config.output_patterns ?? []),
    ...(task.checks ?? []).flatMap((check) => Array.isArray(check.output_globs) ? check.output_globs : []),
  ])
  const forced = new Set(planFiles(task).filter(Boolean))
  const candidates = new Set(forced)
  const git = gitScope(root)
  let baseline = null
  let scanTruncated = false
  if (git) {
    for (const file of git.tracked.keys()) candidates.add(file)
    for (const file of git.changed.keys()) candidates.add(file)
  } else {
    baseline = loadOrCaptureScopeBaseline(root, task, config)
    for (const entry of baseline.files) candidates.add(entry.path)
    const created = Date.parse(task.created_at)
    // Without Git the persisted baseline tracks old files; the mtime scan still finds
    // newer files without re-walking or rehashing every unchanged baseline entry.
    const since = Number.isFinite(created) ? created - 5000 : 0
    const scanned = walkFiles(root, compiled, strict ? 0 : since)
    scanTruncated = baseline.truncated || scanned.truncated
    for (const file of scanned.files) candidates.add(file)
  }

  const rootResolved = path.resolve(root)
  const paths = []
  const outputPaths = []
  for (const file of candidates) {
    if (!file) continue
    let rel
    try {
      rel = normalizeRelPath(file)
    } catch {
      continue
    }
    const absolute = path.resolve(rootResolved, rel)
    if (!absolute.startsWith(rootResolved + path.sep) && absolute !== rootResolved) continue
    if (!forced.has(rel) && isExcluded(rel, compiled)) continue
    let stat
    try {
      stat = fs.lstatSync(absolute)
    } catch {
      stat = null
    }
    if (!forced.has(rel) && matchesAny(rel, outputPatterns)) {
      if (stat?.isFile()) outputPaths.push(rel)
      continue
    }
    paths.push(rel)
  }
  return {
    paths: [...new Set(paths)].sort(),
    outputPaths: [...new Set(outputPaths)].sort(),
    forced,
    compiled,
    git,
    baseline: baseline ? { byPath: new Map(baseline.files.map(entry => [entry.path, entry])), files: baseline.files.length } : null,
    coverage: {
      mode: git ? 'git' : 'baseline',
      baseline_files: baseline?.files.length ?? 0,
      scan_limit: SCOPE_SCAN_LIMIT,
      truncated: git ? false : scanTruncated,
    },
  }
}

function stableRecord(record) {
  return JSON.stringify({
    path: record.path,
    state: record.state,
    baseline_sha: record.baseline_sha ?? null,
    mode: record.mode ?? null,
    sha256: record.sha256 ?? null,
    size: record.size ?? null,
    error: record.error ?? null,
  })
}

export function collectScope(root, task, config, { strict = false } = {}) {
  const { paths, outputPaths, forced, git, baseline, coverage } = collectScopePaths(root, task, config, { strict })
  const records = []
  const currentFiles = strict && !git ? [] : null
  let bytes = 0
  let missing = 0
  let unreadable = 0
  const rootResolved = path.resolve(root)
  for (const rel of paths) {
    const absolute = path.resolve(rootResolved, rel)
    if (!absolute.startsWith(rootResolved + path.sep) && absolute !== rootResolved) continue
    const tracked = git?.tracked.get(rel)
    const status = git?.changed.get(rel)
    const baselineEntry = baseline?.byPath.get(rel)
    let stat
    try {
      stat = fs.lstatSync(absolute)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (tracked || baselineEntry || forced.has(rel)) {
          records.push({
            path: rel,
            state: 'missing',
            baseline_sha: tracked?.sha ?? baselineEntry?.sha256 ?? null,
            mode: tracked?.mode ?? null,
          })
          missing++
        }
        continue
      }
      records.push({
        path: rel,
        state: 'unreadable',
        baseline_sha: tracked?.sha ?? baselineEntry?.sha256 ?? null,
        mode: tracked?.mode ?? null,
        error: error?.code ?? 'LSTAT_FAILED',
      })
      unreadable++
      continue
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      if (forced.has(rel)) {
        records.push({
          path: rel,
          state: 'unreadable',
          baseline_sha: tracked?.sha ?? baselineEntry?.sha256 ?? null,
          mode: tracked?.mode ?? null,
          error: 'NOT_A_FILE',
        })
        unreadable++
      }
      continue
    }
    if (tracked && status === undefined) {
      records.push({
        path: rel,
        state: 'tracked',
        baseline_sha: tracked.sha,
        mode: tracked.mode,
      })
      continue
    }
    if (!strict && baselineEntry && !forced.has(rel) && baselineEntry.sha256
      && baselineEntry.size === stat.size && baselineEntry.mtime_ms === Math.round(stat.mtimeMs)
      && (baselineEntry.ctime_ms == null || baselineEntry.ctime_ms === Math.round(stat.ctimeMs))) {
      records.push({
        path: rel,
        state: 'tracked',
        baseline_sha: baselineEntry.sha256,
      })
      continue
    }
    let digest
    try {
      digest = hashFile(absolute, stat.size)
    } catch (error) {
      records.push({
        path: rel,
        state: 'unreadable',
        baseline_sha: tracked?.sha ?? baselineEntry?.sha256 ?? null,
        mode: tracked?.mode ?? null,
        error: error?.code ?? 'READ_FAILED',
      })
      unreadable++
      continue
    }
    if (strict && !git) {
      if (forced.has(rel)) {
        records.push({
          path: rel,
          state: 'modified',
          baseline_sha: digest,
          mode: null,
          sha256: digest,
          size: stat.size,
          mtime_ms: Math.round(stat.mtimeMs),
        })
        bytes += stat.size
      } else {
        records.push({ path: rel, state: 'tracked', baseline_sha: digest })
      }
      currentFiles.push({
        path: rel,
        size: stat.size,
        mtime_ms: Math.round(stat.mtimeMs),
        ctime_ms: Math.round(stat.ctimeMs),
        sha256: digest,
      })
      continue
    }
    records.push({
      path: rel,
      state: tracked || baselineEntry ? 'modified' : 'untracked',
      baseline_sha: tracked?.sha ?? baselineEntry?.sha256 ?? null,
      mode: tracked?.mode ?? null,
      sha256: digest,
      size: stat.size,
      mtime_ms: Math.round(stat.mtimeMs),
    })
    bytes += stat.size
  }

  const taskDocPath = path.join(root, '.dsh', 'tasks', task.id, 'TASK.md')
  let taskDoc = ''
  try { taskDoc = fs.readFileSync(taskDocPath, 'utf8') } catch {}
  const acceptancePayload = JSON.stringify({
    goal: task.goal,
    constraints: task.constraints,
    acceptance: task.acceptance,
    checks: gateFingerprint(task.checks),
    checklist: task.checklist.map((item) => ({ id: item.id, text: item.text, required: item.required !== false })),
    task_doc: taskDoc,
  })
  const acceptanceDigest = sha256(acceptancePayload)
  const filesDigest = sha256(records.map(stableRecord).sort().join('\n'))
  const hash = sha256(`${filesDigest}\n${acceptanceDigest}`)
  return {
    hash,
    files: records,
    files_digest: filesDigest,
    acceptance_digest: acceptanceDigest,
    total_files: records.length,
    total_bytes: bytes,
    missing_files: missing,
    unreadable_files: unreadable,
    output_paths: outputPaths,
    coverage,
    current_files: currentFiles,
  }
}

export function diffScopes(before, after) {
  const beforeMap = new Map((before.files ?? []).map((record) => [record.path, record]))
  const afterMap = new Map((after.files ?? []).map((record) => [record.path, record]))
  const added = []
  const removed = []
  const changed = []
  for (const [file, record] of afterMap) {
    const prior = beforeMap.get(file)
    if (!prior) added.push(record)
    else if (stableRecord(prior) !== stableRecord(record) || (prior.mtime_ms ?? null) !== (record.mtime_ms ?? null)) {
      changed.push({ path: file, before: prior, after: record })
    }
  }
  for (const [file, record] of beforeMap) if (!afterMap.has(file)) removed.push(record)
  return {
    added,
    removed,
    changed,
    acceptance_changed: before.acceptance_digest !== after.acceptance_digest,
  }
}

export function isOutputPath(rel, config, checks = []) {
  const patterns = [
    ...(config.output_patterns ?? []),
    ...checks.flatMap((check) => Array.isArray(check.output_globs) ? check.output_globs : []),
  ]
  return matchesAny(rel, compileOutputPatterns(patterns))
}

export function acceptanceScopeSummary(scope) {
  return {
    files: scope.total_files,
    bytes: scope.total_bytes,
    missing: scope.missing_files ?? 0,
    unreadable: scope.unreadable_files ?? 0,
    hash: scope.hash,
    files_digest: scope.files_digest,
    acceptance_digest: scope.acceptance_digest,
    coverage: scope.coverage ?? null,
  }
}

export function scopeCoverageWarning(coverage) {
  if (!coverage?.truncated) return null
  const mode = coverage.mode === 'baseline' ? 'non-Git baseline' : 'scope'
  return `Scope coverage limited: ${mode} scan stopped at ${coverage.scan_limit} files. List key files in plan steps so they are always tracked.`
}

export function scopeChangedReason(beforeHash, afterHash) {
  return beforeHash === afterHash ? null : `scope changed: ${beforeHash.slice(0, 12)} -> ${afterHash.slice(0, 12)}`
}
