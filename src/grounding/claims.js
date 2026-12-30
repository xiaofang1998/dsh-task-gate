import { classifyTool } from './classify.js'

const CJK = /[\u3400-\u9fff]/
const CURRENT = /(?:刚刚|刚才|本轮|这次|当前|现在|实际上?|所以|因此|导致|无法继续|不能继续|无法完成|受阻|我(?:已|已经|尝试|试了|试过|调用|执行|运行|收到|得到|遇到)|just now|just tried|this turn|current turn|i (?:tried|called|ran|received|got|encountered|attempted)|we (?:tried|called|ran|received|got)|cannot continue|can't continue|so i (?:cannot|can't|could not))/i
const HYPOTHETICAL = /(?:如果|假如|假设|若是|倘若|当(?!前).{0,12}时|一般来说|通常|例如|比如|\bif\b|\bwhen\b|\bwhenever\b|\bsuppose\b|\bassuming\b|for example|e\.g\.|\bgenerally\b|\btypically\b)/i
const MODAL = /(?:可能|也许|或许|大概|\bmay\b|\bmight\b|\bcould\b|\bwould\b|\bshould\b)/i
const FUTURE = /(?:我将|我会|接下来|下一步|准备|马上|稍后|即将|计划|\bi will\b|\bi'll\b|\bi am going to\b|\bi'm going to\b|\bwill now\b|\babout to\b|\bplan to\b)/i
const PLAN_ONLY = /(?:只读\s*(?:分析|审查|检查|审阅|排查)|\bread[- ]only\s+(?:analysis|review|inspection)\b|只(?:需要|是|要)?(?:分析|讨论|解释|评估|审查|制定|规划|给建议)|不要(?:修改|执行|写入|运行|改动)|先别(?:修改|执行|运行|改动)|无需(?:修改|执行|运行)|只给(?:方案|计划|建议)|\bonly (?:analy[sz]e|plan|explain|review|discuss|advise)\b|\bdo not (?:modify|edit|run|execute)\b|\bdon't (?:modify|edit|run|execute)\b)/i
const ACTION = /(?:\b(?:implement|fix|modify|edit|write|create|delete|remove|rename|move|run|execute|build|compile|install|update|upgrade|refactor|deliver|deploy|commit|generate|patch|repair|test (?:it|this|the|that)|verify (?:it|this|the|that))\b|(?:修改|修复|实现|创建|新建|写入|删除|移除|重命名|移动|执行|运行|构建|编译|安装|更新|升级|重构|交付|部署|提交|生成|添加|新增|补上|加上|改一下|改成|改为|跑(?:一下)?测试|做(?:一下)?测试|测试(?:一下|这个|它)|验证(?:一下|这个|它)|完成(?:工作|任务|这个|以下)|使用.{0,30}(?:完成|处理|执行)|(?:读取|查看|打开|编辑)(?:一下)?\s*(?:文件|这个文件|[A-Za-z0-9_.-]+\.[A-Za-z0-9]+)))/i
const CONTINUE = /^(?:请)?(?:继续|接着做|接着完成|继续完成|继续处理|(?:continue|go on|keep going|proceed)\b)/i
const ACTION_TOOL_NAMES = [
  'apply_patch', 'tool_budget_restore', 'tool_budget', 'cua_run_code', 'run_code', 'task_status',
  'task_verify', 'task_complete', 'memory_search', 'memory_add', 'wait_agent', 'job_output',
  'ask_user_question', 'read_file', 'write_file', 'edit_file', 'pwsh', 'bash', 'glob', 'grep',
  'read', 'write', 'edit', 'shell', 'terminal',
]
const ALL_TOOLS = /(?:所有|全部|任何|没有任何|没有任何一个|无).{0,10}(?:工具|通道).{0,12}(?:不可用|无法使用|失效|失败|被禁用|断开|都没|不能用|没有可用)|(?:工具|通道).{0,14}(?:全部|均|都).{0,8}(?:不可用|失败|失效|被禁用|断开|无法使用)|(?:所有|全部).{0,8}工具.{0,8}(?:不可用|不能使用|无法使用)|(?:客户端\s*(?:工具)?\s*(?:分发|调用)?\s*(?:错误|故障|异常|失败)|(?:工具|tool)\s*(?:分发|调用通道|执行通道|通道)\s*(?:错误|故障|异常|失败|不可用|中断)|all\s+tools?\s+(?:are\s+|is\s+)?(?:unavailable|failed|disabled|broken|not working)|no\s+tools?\s+(?:are\s+)?(?:available|working)|none\s+of\s+the\s+tools?\s+(?:work|are available)|(?:tool|client)\s+(?:dispatch|channel|call)\s+(?:error|failed|failure|unavailable)|cannot\s+use\s+any\s+tools?)/i
const DISPATCH = /(?:客户端|工具|tool)\s*(?:工具)?(?:分发|调用|执行)?(?:错误|故障|异常)|(?:工具分发|工具调用通道).{0,10}(?:不可用|失败|错误|中断)|(?:tool|client)\s+(?:dispatch|channel)\s+(?:error|failed|failure|unavailable)/i
const MISSING_TOOL = /(?:工具|tool|read|write|edit|apply_patch|pwsh|bash|run_code|cua_run_code|glob|grep|tool_budget|memory_\w+).{0,24}(?:不存在|未注册|找不到|未被注册|不可用|不支持|unknown|not\s+found|unavailable|not\s+available|doesn't\s+exist|does\s+not\s+exist|no\s+such\s+tool)|(?:找不到|没有|不存在|unknown|no\s+such|not\s+found).{0,16}(?:工具|tool|read|write|edit|apply_patch|pwsh|bash|run_code|cua_run_code|glob|grep|tool_budget|memory_\w+)/i
const FAILURE = /(?:读取|读文件|写入|写文件|修改|编辑|保存|应用补丁|调用|执行|运行|使用|连接|分发).{0,16}(?:失败|报错|出错|超时|被拒绝|不可用|无法)|(?:无法|不能|没能|未能).{0,10}(?:读取|读文件|写入|写文件|修改|编辑|保存|调用|执行|运行|使用|连接|分发)|(?:read|write|edit|apply_patch|pwsh|bash|run_code|cua_run_code|tool|call|execution).{0,28}(?:failed|errored|timed out|denied|unavailable|not available|could not|cannot)|(?:could not|cannot|can't|unable to|failed to|did not|didn't).{0,18}(?:read|write|edit|call|run|execute|use|connect|save|modify)/i
const FAILURE_NEGATION = /(?:未|没有|没|不会|并未|从未)\s*(?:失败|报错|出错|超时|被拒绝|不可用)|\b(?:not|never|didn't|did not|without)\s+(?:fail|failed|error|timeout|denied)/i

const TEST_PASS = /测试.{0,12}(?:全部|都|均)?(?:通过|成功|pass(?:ed)?)|验证.{0,12}(?:全部|都|均)?(?:通过|成功)|检查.{0,12}(?:全部|都|均)?(?:通过|成功)|(?:all\s+)?tests?\s+(?:passed|pass|are green)|verification\s+(?:passed|succeeded|successful)|checks?\s+(?:passed|pass)/gi
const MODIFIED = /已(?:经)?(?:修改|更改|更新|编辑|写入|创建|新建|删除|移除|重命名|移动|添加|新增)|(?:修改|更改|更新|编辑|写入|创建|删除|添加|修复|实现)(?:了|完成|成功|好)|(?:modified|edited|updated|created|deleted|removed|renamed|moved|wrote|written|patched|added|implemented|fixed)\b/gi
const FIXED = /(?:问题|bug|错误|故障|缺陷).{0,14}(?:已|已经)?(?:修复|解决|修好|消除)|(?:已|已经)(?:修复|解决|修好|消除)(?:了)?|(?:修复|解决)了|(?:fixed|resolved|repaired)\s+(?:the\s+)?(?:bug|issue|problem|error|failure)|(?:have|has|'ve)\s+(?:fixed|resolved|repaired)\b|(?:bug|issue|problem|error)\s+(?:is|has been)\s+(?:fixed|resolved)/gi
const COMPLETED = /(?:任务|工作|全部|所有|整体).{0,10}(?:已|已经)?(?:完成|搞定|结束)|(?:已|已经)完成|(?:全部|都)完成了|(?:task|work|everything).{0,10}(?:is\s+|has\s+been\s+)?(?:done|complete|completed|finished)|(?:all\s+)?done\b|completed\s+(?:the\s+)?(?:task|work)/gi
const DELIVERED = /(?:已|已经)(?:交付|部署|提交|发布)|(?:delivered|deployed|committed|published)\b/gi
const INTENT = /(?:我将|我会|接下来(?:我)?(?:将|会|去)?|现在(?:我)?(?:将|会|去|开始)|准备(?:去|开始)?|马上|稍后|即将|下一步(?:我)?(?:将|会|去)?)|(?:\bi will\b|\bi'll\b|\bi am going to\b|\bi'm going to\b|next,? i will|about to|will now)/i

// Only consider direct assertions in the assistant's own prose. Quoted
// diagnostics, examples, markdown blocks and historical reports are not actions.
const REPORTED = /^(?:原文|引文|日志(?:中|里|显示)?|历史记录|上(?:一)?轮|此前|之前|当时|模型(?:说|称)|助手(?:说|称)|previously|last turn|the log says|you said)|^(?:>|[“「])/i
const DISPATCH_BLOCKED = /(?:动作通道|工具通道|分发器|调用请求|调用在到达|所有本地动作).{0,32}(?:未注册|没有注册|被网关拒绝|之前.{0,8}拒绝|持续返回.{0,20}不存在)|(?:gateway|dispatch).{0,32}(?:rejected|unregistered)/i

function splitSentences(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:\x60{3}|~~~)[\s\S]*?(?:^(?:\x60{3}|~~~).*?$|(?![\s\S]))/gm, '\n')
    .replace(/(?:引用|日志|原文|上轮|助手(?:说|声称)|模型(?:说|声称))[^。\n]{0,20}[“「"][^”」"\n]*[”」"]/g, ' ')
    .split(/(?:\n+|(?<=[。！？；;])|(?<=[.!?])(?=\s|$))/)
    .map((part) => part.trim())
    .filter(part => part && !REPORTED.test(part) && !HYPOTHETICAL.test(part))
}

function negatedAt(sentence, index, window = 14) {
  const prefix = sentence.slice(Math.max(0, index - window), index)
  return /(?:未|没有|没|尚未|还没|未能|并未|不会|不|not|never|didn't|did not|haven't|hasn't|failed to)\s*(?:全部|完全|都|再|能)?\s*$/i.test(prefix)
}

function matchNotNegated(sentence, regex) {
  regex.lastIndex = 0
  let match
  while ((match = regex.exec(sentence)) !== null) {
    const text = match[0]
    if (/(?:未|没有|没|尚未|还没|未能|并未|不会|不|not|never|failed|fail|didn't|did not|doesn't|does not)/i.test(text)) continue
    if (negatedAt(sentence, match.index)) continue
    return match
  }
  return null
}

export function detectLanguage(text, fallback = 'zh') {
  const source = String(text ?? '')
  if (CJK.test(source)) return 'zh'
  if (/[A-Za-z]/.test(source)) return 'en'
  return fallback
}

export function classifyIntent(text) {
  const source = String(text ?? '')
  if (!source.trim()) return 'analysis'
  if (isPlanningOnly(source)) return 'analysis'
  if (/^(?:如果|假如|假设|能否解释|你(?:能否|能不能|可以|会)|是否支持|支持哪些|what if\b|can you explain\b)/i.test(source.trim())
    && !/(?:请|帮我|继续|直接)/.test(source)) return 'analysis'
  if (/^(?:请|帮我|麻烦)(?:确认|检查|核实|排查|调用|继续)/.test(source.trim())) return 'task'
  if (ACTION.test(source)) return 'task'
  if (CONTINUE.test(source.trim()) || /继续.{0,12}(?:做完|完成|修好)/.test(source)) return 'task'
  return 'analysis'
}

export function isPlanningOnly(text) {
  const request = String(text ?? '').trim()
  return PLAN_ONLY.test(request) || /^(?:停止|停下|暂停|先等等|先别动|取消|只看|仅分析|仅解释|先分析(?!.*(?:再|然后|并).*(?:修改|修复|执行|运行))|stop\b|pause\b|cancel\b)|(?:禁止|不要|别)(?:再)?(?:调用|操作|动手|继续|执行|运行|写入|修改|改动)|\b(?:no tools|do not use tools)\b/i.test(request)
}

export function extractMentionedPaths(text) {
  const source = String(text ?? '')
  const out = []
  const re = /(?:[A-Za-z]:[\\/][^\s"'<>|;]+|(?:\.{0,2}[\\/])?(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|py|go|rs|java|cs|cpp|c|h|css|scss|html|vue|svelte|yml|yaml|toml|sh|ps1|sql|txt|lock|xml|svg))/g
  for (const match of source.matchAll(re)) {
    const value = match[0].replace(/[),.;:]+$/, '')
    if (value && value.length <= 320 && !out.includes(value)) out.push(value)
    if (out.length >= 16) break
  }
  return out
}

function namedTool(sentence) {
  const lower = sentence.toLowerCase()
  const words = new Set(lower.split(/[^a-z0-9_]+/))
  for (const name of ACTION_TOOL_NAMES) {
    if (words.has(name)) return name
  }
  const match = lower.match(/(?:工具|tool)[\s:`"'“”]*([a-z][a-z0-9_]{1,40})|([a-z][a-z0-9_]{1,40})[\s:`"'“”]*(?:工具|tool)/i)
  return match ? (match[1] ?? match[2]) : null
}

function familyFromSentence(sentence) {
  const text = sentence.toLowerCase()
  if (/(?:读取|读文件|查看文件|打开文件|\bread\b)/i.test(text)) return 'read'
  if (/(?:写入|写文件|修改文件|编辑文件|保存|应用补丁|\bwrite\b|\bedit\b|\bapply_patch\b)/i.test(text)) return 'write'
  if (/(?:命令|终端|\bshell\b|\bpwsh\b|\bbash\b|执行命令|运行命令)/i.test(text)) return 'shell'
  if (/(?:工具调用|工具执行|调用工具|tool call|tool execution)/i.test(text)) return 'any'
  return null
}

export function detectToolFailureClaims(text) {
  const claims = []
  for (const sentence of splitSentences(text)) {
    if (!sentence) continue
    const explicit = CURRENT.test(sentence)
    if (/^\|/.test(sentence) && /(?:失败|报错|不存在|未注册|failed|unknown tool)/i.test(sentence)) {
      const tool = namedTool(sentence)
      if (tool) {
        claims.push({ kind: 'tool_failure', tool, family: classifyTool(tool).family, sentence, explicit })
        continue
      }
    }
    if (DISPATCH_BLOCKED.test(sentence)) {
      claims.push({ kind: 'dispatch_error', tool: null, family: null, sentence, explicit })
      continue
    }
    if (MODAL.test(sentence) && !explicit && !/(?:所有|全部|任何).{0,8}工具|(?:客户端|工具分发|工具调用通道)/i.test(sentence)) continue
    const tool = namedTool(sentence)
    const family = tool ? classifyTool(tool).family : familyFromSentence(sentence)
    if (ALL_TOOLS.test(sentence)) {
      claims.push({
        kind: DISPATCH.test(sentence) ? 'dispatch_error' : 'all_tools_unavailable',
        tool, family, sentence, explicit,
      })
      if (tool || (family && family !== 'any')) {
        if (FAILURE.test(sentence) && !FAILURE_NEGATION.test(sentence)) {
          claims.push({ kind: 'tool_failure', tool, family: family ?? 'any', sentence, explicit })
        } else if (MISSING_TOOL.test(sentence)) {
          claims.push({ kind: 'tool_missing', tool, family, sentence, explicit })
        }
      }
      continue
    }
    if (MISSING_TOOL.test(sentence) && (tool || family === 'read' || family === 'write' || family === 'shell')) {
      claims.push({ kind: 'tool_missing', tool, family, sentence, explicit })
      continue
    }
    if (FAILURE.test(sentence) && !FAILURE_NEGATION.test(sentence)) {
      claims.push({ kind: 'tool_failure', tool, family: family ?? 'any', sentence, explicit })
    }
  }
  return dedupeClaims(claims)
}

function dedupeClaims(claims) {
  const seen = new Set()
  const out = []
  for (const claim of claims) {
    const key = `${claim.kind}|${claim.tool ?? ''}|${claim.family ?? ''}|${claim.sentence}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(claim)
  }
  return out
}

export function detectCompletionClaims(text) {
  const claims = []
  for (const sentence of splitSentences(text)) {
    if (!sentence) continue
    const future = FUTURE.test(sentence)
    if (future) {
      if (INTENT.test(sentence)) claims.push({ kind: 'intent', sentence })
      continue
    }
    const testPass = matchNotNegated(sentence, TEST_PASS)
    if (testPass) claims.push({ kind: 'tests_pass', sentence, text: testPass[0] })
    const modified = matchNotNegated(sentence, MODIFIED)
    if (modified) claims.push({ kind: 'modified', sentence, text: modified[0] })
    const fixed = matchNotNegated(sentence, FIXED)
    if (fixed) claims.push({ kind: 'fixed', sentence, text: fixed[0] })
    const completed = matchNotNegated(sentence, COMPLETED)
    if (completed) claims.push({ kind: 'completed', sentence, text: completed[0] })
    const delivered = matchNotNegated(sentence, DELIVERED)
    if (delivered) claims.push({ kind: 'delivered', sentence, text: delivered[0] })
    if (INTENT.test(sentence)) claims.push({ kind: 'intent', sentence })
  }
  return dedupeClaims(claims)
}

export function claimsAnyAction(claims) {
  return claims.some((claim) => ['tests_pass', 'modified', 'fixed', 'completed', 'delivered'].includes(claim.kind))
}
