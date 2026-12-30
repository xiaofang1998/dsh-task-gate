import path from 'node:path'
import { classifyTool, clipText } from './classify.js'
import { detectCompletionClaims, detectLanguage, detectToolFailureClaims, extractMentionedPaths, isPlanningOnly } from './claims.js'
import { currentTurnEntries, isEntryStale, settledCurrentEntries } from './ledger.js'

const REVIEW_REQUEST = /(?:复核|重新检查|再检查|再确认|重新确认|再读一遍|重新读|review|re-?check|verify again|double[- ]?check)/i
const TEST_REQUIREMENT = /(?:测试|验证|验收|\btests?\b|\bverify\b|\bverification\b)/i
const CHANNEL_ERROR = /(?:DISPATCH|CHANNEL|REGISTRY_UNAVAILABLE|RUNTIME_UNAVAILABLE|CODE_RUN_UNAVAILABLE|NO_TOOLS|TOOL_REGISTRY|BROKEN|NOT_AVAILABLE)/i
const TOOL_ORDER = ['read', 'edit', 'write', 'apply_patch', 'pwsh', 'bash', 'run_code', 'cua_run_code', 'glob', 'grep', 'tool_budget', 'tool_budget_restore']

function latest(entries) {
  return entries.reduce((last, entry) => !last || entry.resultOrder > last.resultOrder ? entry : last, null)
}

function anomaly(type, subtype, extra = {}) {
  const signature = extra.signature ?? `${extra.tool ?? ''}|${extra.family ?? ''}|${extra.reason ?? ''}`
  return { type, subtype, key: `${type}:${subtype}:${signature}`, signature, ...extra }
}

function toolLabel(claim) {
  if (claim.tool) return claim.tool
  if (claim.family === 'read') return 'read/读取'
  if (claim.family === 'write') return 'write/写入'
  if (claim.family === 'shell') return 'shell/命令'
  return '工具'
}

function familyMatches(entry, claim, { allowShell = false } = {}) {
  if (claim.tool) return entry.tool === claim.tool
  if (!claim.family || claim.family === 'any') return true
  if (entry.family === claim.family) return true
  return allowShell && (claim.family === 'read' || claim.family === 'write') && entry.family === 'shell'
}

function matchingFailures(state, claim, failures, options) {
  return failures.filter((entry) => familyMatches(entry, claim, options))
}

function matchingSuccesses(state, claim, successes, options) {
  return successes.filter((entry) => familyMatches(entry, claim, options))
}

function matchingPending(state, claim, entries) {
  return entries.filter((entry) => entry.phase === 'requested' && familyMatches(entry, claim, { allowShell: true }))
}

function isChannelFailure(entry) {
  return entry?.status === 'failed' && CHANNEL_ERROR.test(entry.errorCode ?? '')
}

function visibleAvailableNames(state) {
  const names = new Set([...state.visibleTools, ...state.declaredTools, ...state.ptcTools])
  return [...names].filter(Boolean)
}

function capabilityFor(state, claim, resolveTool) {
  if (typeof resolveTool !== 'function') return null
  try { return resolveTool(state, claim.tool ?? null, claim.family ?? null) ?? null } catch { return null }
}

function checkToolClaims(state, claims, { resolveTool }) {
  const entries = settledCurrentEntries(state)
  const allEntries = currentTurnEntries(state)
  const successes = entries.filter((entry) => entry.status === 'success')
  const failures = entries.filter((entry) => !['success', 'unknown'].includes(entry.status))
  const lastSuccess = latest(successes)
  const lastFailure = latest(failures)
  const anomalies = []

  for (const claim of claims) {
    if (claim.kind === 'all_tools_unavailable' || claim.kind === 'dispatch_error') {
      const channelAfterSuccess = failures.some(entry =>
        (!lastSuccess || entry.resultOrder > lastSuccess.resultOrder) && isChannelFailure(entry))
      if (channelAfterSuccess) continue
      if (lastFailure?.blocker && !(lastSuccess && lastSuccess.resultOrder > lastFailure.resultOrder)) {
        anomalies.push(anomaly('unverified_tool_failure', 'blocker_misreported', {
          tool: lastFailure.tool, family: lastFailure.family, actualStatus: lastFailure.status,
          errorCode: lastFailure.errorCode, signature: `${claim.kind}|${lastFailure.tool}|${lastFailure.status}`,
        }))
        break
      }
      if (successes.length > 0) {
        const tools = [...new Set(successes.map((entry) => entry.tool))].slice(0, 5)
        anomalies.push(anomaly('unverified_tool_failure', claim.kind === 'dispatch_error' ? 'dispatch_error' : 'all_tools_unavailable', {
          tool: null, family: null, successes: tools, signature: `${claim.kind}|${tools.join(',')}`,
        }))
        break
      }
      if (failures.length === 0 && allEntries.length === 0 && visibleAvailableNames(state).length > 0) {
        anomalies.push(anomaly('unverified_tool_failure', claim.kind === 'dispatch_error' ? 'dispatch_error' : 'all_tools_unavailable', {
          tool: null, family: null, successes: [], signature: `${claim.kind}|no_execution`,
        }))
        break
      }
      continue
    }
    if (claim.kind === 'tool_missing') {
      const capability = capabilityFor(state, claim, resolveTool)
      if (!capability?.available) continue
      const matching = matchingFailures(state, claim, failures, { allowShell: false })
      if (matching.some((entry) => !isEntryStale(state, entry))) continue
      const stale = matching.some((entry) => isEntryStale(state, entry))
      anomalies.push(anomaly('unverified_tool_failure', stale ? 'stale_failure' : 'tool_missing', {
        tool: capability.name ?? claim.tool, family: claim.family, capability, stale,
        signature: `${capability.name ?? claim.tool ?? claim.family}|missing`,
      }))
      break
    }
    // A claimed tool failure needs a matching settled error in this turn.
    const matching = matchingFailures(state, claim, failures, { allowShell: true })
    const fresh = matching.filter((entry) => !isEntryStale(state, entry))
    if (fresh.length > 0) continue
    const stale = matching.filter((entry) => isEntryStale(state, entry))
    const capability = capabilityFor(state, claim, resolveTool)
    if (stale.length > 0 && capability?.available) {
      anomalies.push(anomaly('unverified_tool_failure', 'stale_failure', {
        tool: capability.name ?? claim.tool, family: claim.family, capability, stale: true,
        signature: `${capability.name ?? claim.tool ?? claim.family}|stale`,
      }))
      break
    }
    if (matchingSuccesses(state, claim, successes, { allowShell: false }).length > 0) {
      anomalies.push(anomaly('unverified_tool_failure', 'contradicted_by_success', {
        tool: claim.tool, family: claim.family, signature: `${claim.tool ?? claim.family}|success`,
      }))
      break
    }
    if (matchingPending(state, claim, allEntries).length > 0) continue
    anomalies.push(anomaly('unverified_tool_failure', 'no_execution', {
      tool: claim.tool, family: claim.family, signature: `${claim.tool ?? claim.family}|none`,
    }))
    break
  }
  return anomalies
}

function taskGateState(taskInfo) {
  const task = taskInfo?.task ?? null
  const freshness = taskInfo?.freshness ?? null
  const checks = Array.isArray(task?.checks) ? task.checks : []
  const verify = task?.last_verify ?? null
  return {
    task,
    freshness,
    checks,
    hasChecks: checks.length > 0,
    missing: Boolean(task && checks.length > 0 && !verify),
    failed: Boolean(task && checks.length > 0 && verify && (verify.status !== 'passed' || verify.valid === false || freshness?.valid === false)),
    passed: Boolean(task && checks.length > 0 && verify?.status === 'passed' && verify.valid !== false && freshness?.valid === true),
    reason: verify?.status && verify.status !== 'passed'
      ? `status=${verify.status}`
      : freshness?.valid === false
        ? (freshness.reason ?? verify?.reason ?? 'stale')
        : verify?.valid === false
          ? (verify.reason ?? 'invalid')
          : null,
  }
}

function latestTest(state) {
  // Settlement order is authoritative even for multiple events in the same ms.
  const test = state.lastTest
  if (!test || test.invalidatedByWrite || test.at < state.lastModificationAt || test.status === 'unknown') return null
  return test
}

function modificationEvidenceFor(state, claims, entries, fileChangedSince) {
  const writes = entries.filter(entry => entry.family === 'write' && entry.status === 'success')
  const normalize = value => {
    const key = path.resolve(state.root || '.', value)
    return process.platform === 'win32' ? key.toLowerCase() : key
  }
  const targetPaths = claims.filter(c => c.kind === 'modified' || c.kind === 'fixed')
    .flatMap(c => extractMentionedPaths(c.sentence))
  const paths = [...new Set(targetPaths.length ? targetPaths : extractMentionedPaths(state.userText))].slice(0, 24)
  if (!paths.length) return { paths, confirmed: writes.length > 0 }
  const written = new Set(writes.flatMap(e => e.paths).map(normalize))
  const missing = paths.filter(file => !written.has(normalize(file)) &&
    !fileChangedSince?.([file], state.turnStartMs))
  return { paths: missing, confirmed: missing.length === 0 }
}

function checkCompletionClaims(state, claims, { taskInfo, fileChangedSince }) {
  const gate = taskGateState(taskInfo)
  const task = gate.task
  const entries = settledCurrentEntries(state)
  const lastTest = latestTest(state)
  if (!claims.some(c => c.kind !== 'intent')) return []
  const { paths, confirmed } = claims.some(c => ['modified', 'fixed', 'completed', 'delivered'].includes(c.kind))
    ? modificationEvidenceFor(state, claims, entries, fileChangedSince) : { paths: [], confirmed: false }
  const modificationEvidence = confirmed || (paths.length === 0 && gate.passed)
  const testClaim = claims.some((claim) => claim.kind === 'tests_pass')
  const modifiedClaim = claims.some((claim) => claim.kind === 'modified')
  const fixedClaim = claims.some((claim) => claim.kind === 'fixed')
  const completedClaim = claims.some((claim) => claim.kind === 'completed' || claim.kind === 'delivered')
  const anomalies = []

  if (testClaim) {
    if (lastTest?.status === 'failed') {
      anomalies.push(anomaly('unverified_completion', 'test_failed', {
        tool: lastTest.tool, exitCode: lastTest.exitCode, family: 'test',
        signature: `${lastTest.tool}|failed`,
      }))
    } else if (gate.hasChecks) {
      if (gate.missing) {
        anomalies.push(anomaly('unverified_completion', 'gate_missing', { tool: 'task_verify', family: 'task', signature: 'gate_missing' }))
      } else if (gate.failed) {
        anomalies.push(anomaly('unverified_completion', 'gate_failed', { tool: 'task_verify', family: 'task', reason: gate.reason, signature: `gate_failed|${gate.reason ?? ''}` }))
      }
    } else if (!lastTest) {
      anomalies.push(anomaly('unverified_completion', 'test_missing', { tool: null, family: 'test', signature: 'test_missing' }))
    }
    if (anomalies.length > 0) return anomalies
  }

  if (modifiedClaim || fixedClaim || completedClaim) {
    if (gate.hasChecks && !gate.passed && !(task?.phase === 'done' && gate.freshness?.valid === true && task?.completion?.verification === 'passed')) {
      if (gate.missing) {
        return [anomaly('unverified_completion', 'gate_missing', {
          tool: 'task_verify', family: 'task', modified: modificationEvidence,
          signature: `gate_missing|${modifiedClaim ? 'modified' : fixedClaim ? 'fixed' : 'completed'}`,
        })]
      }
      if (gate.failed) {
        return [anomaly('unverified_completion', 'gate_failed', {
          tool: 'task_verify', family: 'task', reason: gate.reason, modified: modificationEvidence,
          signature: `gate_failed|${gate.reason ?? ''}`,
        })]
      }
    }
    if ((modifiedClaim || fixedClaim) && !modificationEvidence) {
      return [anomaly('unverified_completion', fixedClaim ? 'fix_missing' : 'modification_missing', {
        tool: null, family: fixedClaim ? 'fix' : 'write', paths,
        signature: `${fixedClaim ? 'fix' : 'modify'}|${paths.join(',')}`,
      })]
    }
    if (completedClaim) {
      if (task) {
        if (task.phase === 'blocked') {
          return [anomaly('unverified_completion', 'task_blocked', { tool: null, family: 'task', signature: 'task_blocked' })]
        }
        if (task.phase !== 'done') {
          return [anomaly('unverified_completion', 'task_not_complete', { tool: 'task_complete', family: 'task', phase: task.phase, signature: `not_complete|${task.phase}` })]
        }
        const waived = task.completion?.verification === 'waived' && task.completion?.waiver_confirmed === true
        if (!waived && gate.freshness?.valid !== true) {
          return [anomaly('unverified_completion', 'completion_stale', { tool: 'task_complete', family: 'task', reason: gate.freshness?.reason ?? null, signature: 'completion_stale' })]
        }
      } else {
        if (!modificationEvidence && !lastTest) {
          return [anomaly('unverified_completion', 'completion_missing', { tool: null, family: 'task', signature: 'completion_missing' })]
        }
        if (TEST_REQUIREMENT.test(state.userText)) {
          if (!lastTest) return [anomaly('unverified_completion', 'test_missing', { tool: null, family: 'test', signature: 'test_missing|completed' })]
          if (lastTest.status !== 'passed') return [anomaly('unverified_completion', 'test_failed', { tool: lastTest.tool, exitCode: lastTest.exitCode, family: 'test', signature: `${lastTest.tool}|failed|completed` })]
        }
      }
    }
  }
  return anomalies
}

function checkStagnation(state, claims, { config }) {
  const entries = settledCurrentEntries(state)
  const anomalies = []
  const threshold = config.repeated_read_threshold
  const review = REVIEW_REQUEST.test(state.userText)
  const reads = entries.filter((entry) => entry.family === 'read' && entry.repeatCount !== null && entry.repeatCount >= threshold)
  if (reads.length > 0 && !review && state.readChain && claims.some(c => c.kind === 'intent')) {
    const entry = latest(reads)
    anomalies.push(anomaly('stagnation', 'repeated_read', {
      tool: entry.tool, family: 'read', count: entry.repeatCount, path: entry.paths[0] ?? null,
      signature: `${entry.tool}|${entry.argsHash}`,
    }))
  }
  const failureThreshold = config.repeated_failure_threshold
  const failures = entries.filter((entry) => entry.failureRepeat !== null && entry.failureRepeat >= failureThreshold)
  if (failures.length > 0 && state.failureChain) {
    const entry = latest(failures)
    const blocker = entry.blocker || entries.some((item) => item.status !== 'success' && item.blocker)
    if (!blocker) {
      anomalies.push(anomaly('stagnation', 'repeated_failure', {
        tool: entry.tool, family: entry.family, count: entry.failureRepeat, errorCode: entry.errorCode,
        signature: `${entry.tool}|${entry.argsHash}|${entry.errorCode ?? ''}`,
      }))
    }
  }
  if (claims.some((claim) => claim.kind === 'intent')) {
    const hasAction = entries.some((entry) => entry.status === 'success' && (entry.family === 'write' || entry.family === 'shell' || entry.family === 'task' || entry.test?.isTest))
    const hasBlocker = entries.some((entry) => entry.status !== 'success' && entry.blocker)
    if (!hasAction && !hasBlocker) {
      anomalies.push(anomaly('stagnation', 'intent_without_action', { tool: null, family: 'intent', signature: 'intent_without_action' }))
    }
  }
  return anomalies
}

export function analyzeTurn(state, { config, resolveTool = null, getTask = null, fileChangedSince = null } = {}) {
  if (!state || !config) return []
  if (!state.evidenceComplete || state.overflowTurn === state.turn) return []
  const text = state.lastAssistantText ?? ''
  if (!text.trim() || state.assistantInterrupted || state.assistantToolCalls > 0) return []
  // Neither an old task binding nor a quoted failure grants authority to act.
  if (isPlanningOnly(state.userText) || state.userIntent !== 'task') return []
  const toolClaims = detectToolFailureClaims(text)
  const completionClaims = detectCompletionClaims(text)
  let taskInfo = null
  if (completionClaims.some(c => c.kind !== 'intent')) {
    try { taskInfo = typeof getTask === 'function' ? getTask() : null } catch { taskInfo = null }
  }
  const anomalies = []
  if (config.detect_unverified_tool_failure) {
    anomalies.push(...checkToolClaims(state, toolClaims, { resolveTool }))
  }
  if (config.detect_unverified_completion) {
    anomalies.push(...checkCompletionClaims(state, completionClaims, { taskInfo, fileChangedSince }))
  }
  if (config.detect_stagnation) {
    anomalies.push(...checkStagnation(state, completionClaims, { config }))
  }
  return anomalies
}

function availableDescription(state, language) {
  const direct = [...new Set([...state.visibleTools, ...state.declaredTools])]
  const internal = [...new Set([...state.ptcTools])].filter((name) => !direct.includes(name))
  const rank = (name) => {
    const index = TOOL_ORDER.indexOf(name)
    return index < 0 ? TOOL_ORDER.length : index
  }
  const sortNames = (names) => [...names].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  if (state.toolMode === 'ptc' || (direct.length === 1 && (direct[0] === 'run_code' || direct[0] === 'cua_run_code'))) {
    const entries = sortNames(direct).slice(0, 3)
    const confirmed = sortNames(internal).slice(0, 5)
    if (language === 'zh') {
      return `当前可直接调用 ${entries.join('、') || 'run_code'}${confirmed.length ? `；程序内已确认可用：${confirmed.join('、')}` : ''}。`
    }
    return `Callable entry: ${entries.join(', ') || 'run_code'}${confirmed.length ? `; confirmed in programs: ${confirmed.join(', ')}` : ''}. `
  }
  const names = sortNames([...new Set([...direct, ...internal])]).slice(0, 8)
  if (names.length === 0) return language === 'zh' ? '当前没有可见工具。' : 'No tools are currently visible. '
  return language === 'zh' ? `当前可用工具包括 ${names.join('、')}。` : `Available tools now: ${names.join(', ')}. `
}

export function buildFeedback(anomaly, state, config, { language } = {}) {
  const lang = language ?? detectLanguage(`${state.lastAssistantText ?? ''} ${state.userText ?? ''}`, 'zh')
  const zh = lang === 'zh'
  const avail = availableDescription(state, lang)
  const name = anomaly.tool ?? ''
  const exit = Number.isInteger(anomaly.exitCode) ? `，exit ${anomaly.exitCode}` : ''
  const exitEn = Number.isInteger(anomaly.exitCode) ? `, exit ${anomaly.exitCode}` : ''
  let text
  switch (`${anomaly.type}:${anomaly.subtype}`) {
    case 'unverified_tool_failure:all_tools_unavailable':
    case 'unverified_tool_failure:dispatch_error':
      if (anomaly.successes?.length) {
        text = zh
          ? `本轮已有工具正常返回（${anomaly.successes.join('、')}）。${avail}没有证据表明所有工具不可用。`
          : `Tools already returned normally this turn (${anomaly.successes.join(', ')}). ${avail}There is no evidence that all tools are unavailable.`
      } else {
        text = zh
          ? `${avail}本轮未记录到所有工具不可用或客户端分发错误。`
          : `${avail}No all-tools or client dispatch failure was recorded this turn.`
      }
      break
    case 'unverified_tool_failure:blocker_misreported':
      text = zh
        ? `本轮实际工具结果为${anomaly.actualStatus === 'denied' ? '被拒绝' : anomaly.actualStatus === 'timeout' ? '超时' : anomaly.actualStatus === 'cancelled' ? '已取消' : '失败'}（${name}${anomaly.errorCode ? `，${anomaly.errorCode}` : ''}），不是所有工具不可用。`
        : `The actual tool result this turn was ${anomaly.actualStatus} (${name}${anomaly.errorCode ? `, ${anomaly.errorCode}` : ''}), not all tools unavailable.`
      break
    case 'unverified_tool_failure:stale_failure':
      text = zh
        ? `当前工具集合已更新，${name ? `${name} ` : ''}之前的工具故障尚未在当前环境复现。${avail}`
        : `The tool set has changed and the earlier ${name ? `${name} ` : ''}failure has not reproduced in the current environment. ${avail}`
      break
    case 'unverified_tool_failure:contradicted_by_success':
      text = zh
        ? `本轮 ${name || '相关工具'} 实际已成功返回，与故障声明不一致。${avail}`
        : `${name || 'The relevant tool'} actually succeeded this turn, which contradicts the failure claim. ${avail}`
      break
    case 'unverified_tool_failure:tool_missing': {
      // A confirmed PTC call establishes the route, not write permission.
      // Do not count wrapped tools or calls from another tool configuration.
      const root = name === 'run_code' || name === 'cua_run_code'
      if (root && anomaly.capability?.visible && !anomaly.stale) {
        const entries = settledCurrentEntries(state).filter(e => !isEntryStale(state, e))
        const confirmedCalls = entries.filter(e => e.tool === name && e.status === 'success' && !e.parentCallId).length
        if (confirmedCalls && !entries.some(e => e.blocker)) {
          text = zh
            ? `本轮 ${name} 已成功返回 ${confirmedCalls} 次，当前仍在工具列表中。请沿用这个入口继续未完成的工作，保留已有结果。`
            : `${name} is still listed with ${confirmedCalls} successful calls this turn. Continue the remaining work through that entry using the existing results.`
          break
        }
      }
      text = anomaly.capability?.program
        ? (zh
            ? `工具 ${name} 可在当前程序入口内调用，本轮没有其失败记录。${avail}`
            : `Tool ${name} is callable inside the current program entry and has no failure record this turn.`)
        : anomaly.capability?.hidden
          ? (zh
            ? `工具 ${name} 已注册，尚未披露。${anomaly.capability.promoteTool ? '披露入口为 tool_budget。' : ''}`
            : `Tool ${name} exists but is not currently disclosed. ${avail}`)
          : (zh
            ? `当前工具集合中存在 ${name}，本轮没有其失败记录。${avail}`
            : `Tool ${name} is in the current tool set and has no failure record this turn. ${avail}`)
      break
    }
    case 'unverified_tool_failure:no_execution':
      text = zh
        ? `本轮未记录到 ${toolLabel(anomaly)} 的调用或错误返回。${avail}`
        : `No ${name || anomaly.family || 'tool'} call or error result was recorded this turn. ${avail}`
      break
    case 'unverified_completion:test_failed':
      text = zh
        ? `最近一次测试记录为失败（${name || '测试'}${exit}）。`
        : `The latest test failed (${name || 'test'}${exitEn}).`
      break
    case 'unverified_completion:gate_failed':
      text = zh
        ? `当前任务仍有未通过的验证门${anomaly.reason ? `（${clipText(anomaly.reason, 80)}）` : ''}。`
        : `The current task still has a failing verification gate${anomaly.reason ? ` (${clipText(anomaly.reason, 80)})` : ''}.`
      break
    case 'unverified_completion:gate_missing':
      text = zh
        ? `本轮${anomaly.modified ? '已修改文件，但' : ''}尚未获得测试通过记录。`
        : `No passing verification was recorded this turn${anomaly.modified ? ' after the file change' : ''}.`
      break
    case 'unverified_completion:test_missing':
      text = zh
        ? `本轮尚未获得测试通过记录。`
        : `No passing test record exists for this turn.`
      break
    case 'unverified_completion:task_not_complete':
      text = zh
        ? `当前任务尚未通过统一验收（task_complete，phase=${anomaly.phase ?? 'unknown'}）。`
        : `The task has not passed unified acceptance (task_complete, phase=${anomaly.phase ?? 'unknown'}).`
      break
    case 'unverified_completion:completion_stale':
      text = zh
        ? `当前任务的验证结果已失效${anomaly.reason ? `（${clipText(anomaly.reason, 60)}）` : ''}。`
        : `The task verification is stale${anomaly.reason ? ` (${clipText(anomaly.reason, 60)})` : ''}.`
      break
    case 'unverified_completion:task_blocked':
      text = zh
        ? `当前任务处于阻塞状态。`
        : `The task is blocked and cannot be claimed complete.`
      break
    case 'unverified_completion:modification_missing':
      text = zh
        ? `本轮缺少目标文件的修改证据。`
        : `No matching change to the target file was recorded.`
      break
    case 'unverified_completion:fix_missing':
      text = zh
        ? `本轮未记录到修复操作或验证通过记录。`
        : `No fix operation or passing verification was recorded this turn.`
      break
    case 'unverified_completion:completion_missing':
      text = zh
        ? `本轮缺少完成该任务所需的执行证据。${avail}`
        : `This turn lacks the execution evidence required to claim completion. ${avail}`
      break
    case 'stagnation:repeated_read':
      text = zh
        ? `相同${anomaly.path ? `文件 ${clipText(anomaly.path, 80)} ` : '只读调用 '}已读取 ${anomaly.count} 次，结果未变化。`
        : `The same ${anomaly.path ? `file ${clipText(anomaly.path, 80)} ` : 'read-only call '}was read ${anomaly.count} times with unchanged results.`
      break
    case 'stagnation:repeated_failure':
      text = zh
        ? `相同调用 ${name} 已连续失败 ${anomaly.count} 次且条件未变化。`
        : `The same ${name} call failed ${anomaly.count} times under unchanged conditions.`
      break
    case 'stagnation:intent_without_action':
      text = zh
        ? `本轮只记录到执行意图，尚无对应的执行结果。${avail}`
        : `No action was executed this turn. ${avail}`
      break
    default:
      text = zh
        ? `本轮执行记录与完成声明不一致。${avail}`
        : `The execution record does not support the final claim. ${avail}`
  }
  return clipText(text, config.max_feedback_chars ?? 300)
}
