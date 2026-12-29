# @local/dsh-task-gate

当前版本：`0.1.2`。本版保留原有工具名和架构，并增加面向其他 DSH 插件的可选只读 `taskGate` 服务。

DSH Cordis 插件，用来把长任务的目标、计划、进度、阻塞和验证结果保存到磁盘。换一个会话后可以用 `task_open` 接着做；只有当前验收范围仍然有效且检查全部通过，`task_complete` 才会写入 `done`。

## 特性

- 任务状态按项目保存在 `<项目根>/.dsh/tasks/<task_id>/`，同一项目的多个任务互不覆盖。
- 项目根取会话工作目录向上最近的 Git 根目录；找不到 Git 根时使用会话工作目录。
- `TASK.md` 保存目标、约束和验收标准，`PLAN.md` 保存阶段、步骤、涉及文件和完成条件，`STATUS.json` 保存阶段、清单、验证命令、最近验证、阻塞和 revision。
- `STATUS.json` 使用临时文件加原子重命名写入；所有更新都可带 `expected_revision`，冲突返回 `revision_conflict`。
- 阶段为 `triage`、`explore`、`plan`、`implement`、`verify`、`blocked`、`done`。支持回退；`blocked` 由 `task_block` 管理；`done` 只能由 `task_complete` 写入。完成后如果项目又发生变化，可用 `task_set_phase({"phase":"verify"})` 重新打开验证，旧完成记录保留在 `completion_history`。
- 验证通过当前 Agent 的 DSH `pwsh`/`bash` 工具执行，沿用会话工作目录、审批和沙箱。
- 验证结果绑定到 Git 索引基准或非 Git 基准清单、工作区文件内容、缺失/不可读状态、`TASK.md` 验收内容、验收清单文本和检查命令配置的哈希。验证过程中或通过后修改相关文件、删除文件或切换提交，旧结果都会失效。
- 未提交修改、相关新增文件和已跟踪文件的删除记录会进入验收范围；非 Git 项目使用持久化基准清单跟踪旧文件删除。`.dsh/tasks/**`、声明的测试输出和输出配置更新后会重新判定的旧输出不会。
- 非 Git 工作区在 `task_verify`、`task_status` 主动查询和最终验收节点对实际文件集合做完整内容哈希；验证通过时把当前文件集合、大小、时间戳和内容摘要封存回基准清单。保留历史时间戳复制进来的新增文件会进入范围，同大小同时间戳的内容替换会被拦截。
- 仅对已绑定任务的会话注入 `task:contract`，上限 1200 字符。
- `enforcement=soft` 默认只约束插件自己的完成操作；`enforcement=hard` 额外拦截与当前任务明确绑定的 `update_goal(action=complete)`，共用同一套完成条件。
- 移除或放宽用户指定的验收项会请求 DSH 用户批准；拒绝后不改状态。
- 可用 `allow_waiver` 开启显式跳过验证的例外。只有 DSH 用户审批通过后才会记录 `waived` 和原因，完成记录中的 `waiver_confirmed` 与验证通过分开保存。

## 桌面版安装

在目标 DSH profile（`$DSH_HOME/profiles/<name>`）中安装本插件。以 `desktop` profile 为例：

1. 打开 DSH Desktop，进入 **Plugins**（插件）页面。
2. 选择 **Add plugin**（添加插件），选中本插件目录；或由 Agent 使用 `plugin_manager` 的 `install_bundle`，把本插件目录的绝对路径作为 `target`。
3. 安装后确认插件行 `@local/dsh-task-gate` 已启用。新安装后建议新建一个会话，让工具、system prompt 和 `tools/pre-execute` 监听器完整加载。
4. 安装动作由 DSH 写入目标 profile，不需要手工改 profile 的 `package.json` 或 `cordis.patch.yml`。

插件清单声明 `engines.dsh: "^0.4.0-rc.1"`，已在 DSH `0.4.0-rc.1` 验证。

> 配置说明：本插件用 Standard Schema 在加载时校验配置。当前 DSH `0.4.0-rc.1` 的 `Config.listConfigs` 会把该配置投影显示为 `status: "unsupported"`；这不影响插件加载、启用和配置读取，本机安装后插件行为 `active`，全部任务工具正常注册。

## 示例配置

包内的默认 bundle patch 已可直接使用。完整示例见 `example/cordis.patch.yml`：

```yaml
- insert:
    - id: task-gate
      name: '@local/dsh-task-gate'
      config:
        enabled: true
        enforcement: soft
        allow_waiver: false
        require_gate_confirmation: true
        command_timeout_ms: 600000
        max_log_chars: 12000
        contract_max_chars: 1200
        extra_exclude: []
        output_patterns: []
```

### 配置项

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。关闭后不注册工具、不注入合同、不监听 `tools/pre-execute`。 |
| `enforcement` | `soft` | `soft` 只约束插件的完成操作；`hard` 额外检查已绑定的 `update_goal(action=complete)`。 |
| `allow_waiver` | `false` | 允许 `task_complete({waive:true, waiver_reason})`，但必须再经过 DSH 用户审批；仍要求必做清单完成、无阻塞、处于 `verify`。 |
| `require_gate_confirmation` | `true` | 移除或放宽用户锁定的验收项时请求 DSH 用户批准；设为 `false` 时跳过该审批，但不改变验收项的 `user_locked` 记录。 |
| `command_timeout_ms` | `600000` | 每条验证命令的超时时间，1000 到 3600000。 |
| `max_log_chars` | `12000` | 每项检查保留的日志字符上限，超出时保留头尾并标记截断。 |
| `contract_max_chars` | `1200` | 合同注入上限，代码硬上限 1200。 |
| `extra_exclude` | `[]` | 追加的验收范围排除 glob，相对于项目根。 |
| `output_patterns` | `[]` | 追加的测试输出 glob。默认已排除 `*.log`、`*.tmp`、`coverage/**`、`test-results/**`、`playwright-report/**`、`.pytest_cache/**`、`__pycache__/**`、`.nyc_output/**`、`.cache/**`、`*.tsbuildinfo`、`junit*.xml`。 |

## 存储结构

```
<项目根>/.dsh/tasks/
  .bindings/
    <session-id-sha256>.json      # 会话只绑定一个当前任务
  <task_id>/
    TASK.md                       # 目标、约束、验收标准
    PLAN.md                       # 阶段、步骤、涉及文件、完成条件
    STATUS.json                   # 权威状态，原子写入，带 revision
    SCOPE_BASELINE.json           # 非 Git 工作区的非排除文件基准清单
    COMPLETED.md                  # task_complete 通过后写入的验证依据
```

会话绑定文件按 session id 的 SHA-256 命名，避免不同会话互相覆盖。非 Git 任务在创建时捕获一次基准清单，后续范围计算复用清单中的旧文件签名，只扫描任务创建后变化或新增的文件。任务状态、绑定和基准清单都在 `.dsh/tasks/**` 下，不会进入验收范围。

## 工具

| 工具 | 作用 |
| --- | --- |
| `task_init` | 创建任务并绑定当前会话。可传目标、约束、验收标准、检查、计划、清单；`use_suggested=true` 接受从 `package.json` 脚本推断的 test/build/lint/typecheck 检查；`goal_id` 可同时绑定当前 DSH goal。 |
| `task_open` | 绑定已有任务，恢复目标、计划、清单和验证状态。省略 `id` 时列出本项目任务。 |
| `task_status` | 查看当前任务或指定 `task_id`。返回阶段、revision、清单、阻塞、最近验证、下一步，以及验证是否仍然新鲜。 |
| `task_plan_update` | 用阶段和步骤替换计划。每个步骤可带 `files` 与 `completion`。 |
| `task_checklist_set` | 替换待办清单。`required` 默认为 `true`；勾选完成不会让有效验证失效。同 id 事项文本实质变化且未显式传入 `done` 时会恢复未完成，文本未变时保留原进度。 |
| `task_set_phase` | 在 `triage`、`explore`、`plan`、`implement`、`verify` 之间切换，支持回退。`done` 和 `blocked` 不能用它写入；已完成任务只能通过它重新进入 `verify` 以重新验证。 |
| `task_block` | 传 `reason` 添加阻塞并进入 `blocked`；传 `blocker_id` 或 `resolved:true` 解除。解除最后一个阻塞后恢复进入阻塞前的阶段。 |
| `task_gate_set` | 用 `checks` 整体替换，或用 `add`、`remove`、`update` 增删改验收项。每项包含 `command`、`expected_exit_code`（默认 0）和可选 `output_match` 正则。 |
| `task_verify` | 仅在 `verify` 阶段运行。逐项调用当前 Agent 的 `pwsh`/`bash`，记录退出码、耗时、失败摘要和限长日志，并写入范围哈希。 |
| `task_complete` | 统一检查必做项、阻塞、至少一项有效检查、全部检查通过且绑定仍有效。通过后写入 `done` 和 `COMPLETED.md`。开启例外时仍必须通过用户审批。 |
| `task_bind_goal` | 把当前 DSH goal id 绑定到当前任务和当前会话，供 `hard` 模式拦截使用；`unset:true` 解除。 |

### 验收项字段

```json
{
  "id": "unit-tests",
  "label": "Unit tests",
  "command": "npm test",
  "shell": "auto",
  "expected_exit_code": 0,
  "output_match": "tests? passed",
  "output_globs": ["reports/**"],
  "timeout_ms": 600000,
  "source": "user"
}
```

- `shell: "auto"` 在 Windows 选 `pwsh`，其他平台选 `bash`。
- `source: "user"` 的验收项默认 `user_locked: true`。`task_init` 传入的检查按用户指定处理；`task_gate_set` 新增项默认 `source: "agent"`，需要锁定时显式传 `source: "user"`。
- `output_globs` 声明该检查会写出的测试输出。规则从验证开始前就生效，已有和新增的输出路径都会记入 `last_verify.output_files` 并从验收范围排除；显式计划文件优先按源文件处理。输出配置变化后会按当前规则重新判定旧 `output_files`。
- 每项配置的验收检查都必须通过；可选性只用于 checklist 的 `required: false` 待办项。

## 完整使用示例

下面是一个最小但完整的长任务流程。假设项目中有 `src/app.js` 和 `scripts/ready-check.js`。

```json
// 1. 创建任务，带上用户验收项、清单和计划
task_init({
  "goal": "让 src/app.js 输出 READY",
  "constraints": ["不新增依赖"],
  "acceptance": ["src/app.js 输出 READY", "ready 检查通过"],
  "checks": [{
    "id": "ready",
    "label": "Ready check",
    "command": "node scripts/ready-check.js",
    "expected_exit_code": 0,
    "output_match": "all good"
  }],
  "checklist": [{ "id": "impl", "text": "实现 READY 输出", "done": false }],
  "plan": [{
    "id": "build",
    "title": "实现并验证",
    "steps": [{
      "id": "s1",
      "title": "实现 READY",
      "files": ["src/app.js"],
      "completion": "输出 READY 且检查通过"
    }]
  }]
})
```

```json
// 2. 更新计划（可带 expected_revision）
task_plan_update({
  "expected_revision": 1,
  "phases": [{
    "id": "build",
    "title": "实现并验证",
    "steps": [{ "id": "s1", "title": "实现 READY", "files": ["src/app.js"], "status": "in_progress" }]
  }]
})

// 3. 进入 verify 并第一次运行检查
task_set_phase({ "phase": "verify" })
task_verify({})
```

第一次 `task_verify` 返回 `status: "failed"`，失败项包含 `exit_code: 1` 和日志 `not ready`。

```json
// 4. 修复文件，完成清单，再验证
task_checklist_set({ "items": [{ "id": "impl", "text": "实现 READY", "done": true }] })
task_verify({})
```

第二次验证返回 `status: "passed"`。随后修改 `src/app.js`，再查状态：

```json
task_status({})
```

返回中的 `verification_freshness` 变为 `{ "valid": false, "reason": "scope_changed" }`。此时 `task_complete` 会失败并列出 `verification_stale`，不会写入 `done`。重新运行：

```json
task_verify({})
task_complete({})
```

`task_complete` 通过后：

- `STATUS.json.phase` 为 `done`；
- `COMPLETED.md` 写入检查命令、退出码、耗时、范围哈希和日志摘要；
- `task_status` 的 `completion.verification` 为 `passed`。

换一个会话继续：

```json
task_open({ "id": "20261229-...-ship-ready" })
task_status({})
```

### 阻塞与回退

```json
task_block({ "reason": "等待测试环境凭证" })
task_block({ "resolved": true })
task_set_phase({ "phase": "implement" })
```

`task_block` 添加阻塞后阶段变为 `blocked`；存在未解决阻塞时不能切回其他阶段。解除最后一个阻塞后恢复原阶段。`task_set_phase` 允许从 `verify` 回退到 `implement`、`plan` 等，修改后重新验证即可。

### hard 模式绑定 goal

```json
task_init({ "goal": "完成发布", "goal_id": "goal-..." })
// 或创建任务后绑定：
task_bind_goal({ "goal_id": "goal-..." })
```

`enforcement: "hard"` 时，`update_goal({ action: "complete", goal_id: "goal-..." })` 会在执行前检查同一套完成条件：必做项完成、无阻塞、至少一项有效检查、全部检查通过且范围未变化。未通过会返回 deny 原因和下一步。`pause`、`edit`、`resume`、`blocked` 等其他 goal 操作不受影响；未绑定当前任务或当前会话的 goal 也不受影响。

### 跳过验证

仅在用户明确要求跳过验证时启用 `allow_waiver: true`，然后调用：

```json
task_complete({
  "waive": true,
  "waiver_reason": "用户明确要求只交付文档，跳过自动测试"
})
```

调用会触发 DSH 用户审批。只有审批返回允许时才写入完成；拒绝或取消会保留原状态。完成记录为 `completion.verification: "waived"`，并记录 `waiver_confirmed: true` 和原因；`COMPLETED.md` 明确写明“not a passed verification”，不会伪装成验证通过。

## 验证边界与行为

- 验收范围由以下内容组成：
  - 计划步骤 `files` 中的文件；
  - Git 索引中的已跟踪文件基准、未提交修改、已暂存修改、相关未跟踪新增文件，以及受跟踪文件的删除记录；缺失和不可读状态分开记录。没有 Git 时使用计划文件、任务创建时保存的非排除文件基准清单，以及验证时重新发现的非排除文件；缺失和不可读状态分开记录；
  - `TASK.md` 内容、目标、约束、验收标准、验收清单文本和验收项配置（命令、shell、预期退出码、输出匹配、output globs）。
- 排除项包括 `.git/**`、`.dsh/tasks/**`、`node_modules/**`、常见缓存和测试输出目录，以及 `extra_exclude`、`output_patterns`、`check.output_globs`。
- 验证开始时记录文件和验收摘要，验证结束后重新计算并比较。非 Git 验证使用完整内容哈希，包含基线外新增且时间戳较早的文件；已有源文件内容或 mtime 改变、源文件被删除、出现未声明为输出的新源文件、`TASK.md` 验收标准变化，本次验证都标记为 `invalid`，不会绑定未比较过的第三个快照。
- 验证通过后，任何上述范围变化都会使旧结果失效；删除后又恢复同一内容时会按当前内容重新判定，提交切换会因索引基准变化而失效。`task_complete` 和 `hard` 模式的 `update_goal` 会重新计算范围哈希。
- 非 Git 扫描有文件数量上限，默认 20000。达到上限时 `task_verify`、`task_status` 和 `task_init` 会显示覆盖限制，并提示把关键文件列入计划步骤；显式计划文件始终纳入范围。基准清单只保存路径、大小、mtime、ctime 和内容摘要，不保存文件正文。
- 每项命令日志默认限制 12000 字符，保留头尾并标记截断。日志只保存摘要，完整日志请查看 DSH 工具记录或测试输出。
- `task_verify` 依赖当前 Agent 根工具集提供 `pwsh` 或 `bash`。命令通过 `ctx.tools.execute` 派发，因此会走 DSH 的 `tools/pre-execute`、审批和沙箱策略，而不是插件自己起进程。
- 计划文件只用于确定验收范围；修改计划中的文件列表会改变范围，修改计划标题不会影响已有验证哈希。
- `task_status` 主动查询使用与最终验收一致的内容检查（非 Git 工作区核对完整文件集合与内容哈希），时间戳变化本身不会让验证失效。system prompt 合同为避免每一步扫描文件，仍只依据 `last_verify.valid` 和阶段状态给出下一步。`task_verify`、`task_complete` 和 hard 模式的 `update_goal` 同样核对完整内容哈希，门禁变更导致的失效会立即提示重新验证。

## 可选只读服务

当宿主提供 `ctx.provide` 时，本插件注册 `taskGate` 服务（`version: 1`）。其他插件可通过 `ctx.get('taskGate', false)` 读取，并调用 `current(session)` 获取当前绑定任务的只读状态；没有绑定任务、会话无效或读取失败时返回 `null`。该服务不新增或修改工具，不改变任务门禁、审批和工具披露语义。

## 开发与测试

```powershell
Set-Location <插件目录>
node --test test/*.test.js
```

测试使用临时 Git 项目、真实的本地命令执行，以及模拟 DSH 工具服务的测试上下文。覆盖：

- 创建任务 → 更新计划 → 检查失败 → 修复并通过 → 修改文件后旧结果失效 → 重新验证 → 完成；
- 新会话 `task_open` 恢复；
- 同项目并行任务隔离、单会话单任务绑定；
- 空检查、直接切 `done`、错误阶段验证；
- 关联 goal 的 hard 拦截（未验证、验证通过、结果过期）以及 soft 模式放行；
- 阻塞/解除、阶段回退；
- 用户锁定验收项的移除/放宽审批；
- 测试输出排除、已有输出重写、验证过程中源文件变化和新增源文件；
- Git 索引基准、删除未列入计划的源文件、提交切换、删除后恢复；
- 非 Git 基准清单、旧文件删除检测、显式计划文件删除、复制旧时间戳文件、同大小同时间戳替换、完成后再修改和扫描覆盖限制提示；
- 验证期间 `TASK.md` 验收标准变化；
- 同 id 清单内容变化重置完成状态、未变化保留进度和显式 done 确认；
- 两会话并发新增门禁的合并与 revision 冲突；
- 中文/重复计划标题的稳定 id；
- 门禁变更后合同提示重新验证；
- `revision_conflict`、`allow_waiver` 用户审批、`task_init` 脚本建议、合同 1200 字符上限；
- `enabled: false` 停用插件。

当前项目内 `36` 项测试全部通过，`0` 失败。测试输出文件 `test-results.txt` 属于本地生成物，不纳入版本控制。

### v0.1.1 隔离宿主验证

2026-12-29 使用 DSH `0.4.0-rc.1` 的 headless CLI，在临时 `DSH_HOME`（临时 profile `task-gate-v011`）和临时 Git 工作区 `task-gate-v011-isolation` 中做了隔离验证。真实模型走本机 workbuddy 代理的免费模型；验证不读取或修改桌面主会话的任务数据。真实 desktop profile 中的插件此前已安装为 `enabled: true, fiberPhase: active`。

真实宿主结果：

- **跨会话恢复与实际验证**：新会话创建 `v011-live`，进入 `verify` 时 revision 为 3，首次 `task_verify` 使用实际 `pwsh` 执行 `node check.js`，`STATUS.json` 记录 `failed`、退出码 1（`target.txt` 为 `PENDING`）。另一个全新的 headless 会话用 `task_open({"id":"v011-live"})` 恢复了 `verify`、revision 3 的同一任务；写入 `DONE`、完成清单后再次验证，`node check.js` 成功，exit 0，`task_verify` 返回 `passed`，最终 scope hash 为 `826345a785a00ea59aea0ee2c1ccb9162bcbd15d338f59cae906b490198f8497`。`task_complete` 成功写入 `done`、revision 6，并生成 `COMPLETED.md`，其中记录 Shell `pwsh`、退出码 0、耗时和 scope hash。
- **Hard 模式关联 Goal 门禁**：隔离 profile 配置 `enforcement: hard`。创建 goal `goal-ed6a3313-c32e-43b3-bbab-561fec7e85aa` 后通过 `task_init.goal_id` 绑定到 `v011-goal`。验证前调用 `update_goal(action=complete)` 被真实 `tools/pre-execute` 拒绝，原因是 `wrong_phase` 和 `no_verification`；完成 `task_verify`（`passed`, exit 0）后同一 goal 的 `update_goal(action=complete)` 被允许，goal phase 变为 `complete`。该任务的 `goal_bindings` 记录了 session_id 和 goal_id。
- **审批流程**：`--approval-policy ask` 且没有回答者时，`task_complete(waive=true)` 返回 `user did not confirm the verification waiver (unavailable)`，任务保持 `verify`，没有写入 `done`。在隔离 profile 中临时安装一个测试回答者插件，仅返回 `allowed-once` 并记录请求，之后 `task_complete(waive=true)` 成功，记录 `completion.verification: "waived"`、`waiver_confirmed: true` 和原因，并生成 `COMPLETED.md`。同一测试回答者下，移除用户锁定检查项 `ready` 的 `task_gate_set` 也通过了审批，检查数变为 0。审批日志分别记录了 `task_complete` 和 `task_gate_set` 请求。

验证边界：

- 上述“批准”路径使用的是隔离测试回答者，不是人工点击 Desktop 的审批卡片。当前 DSH headless 没有实时人工审批通道；自动化没有代替用户回答 DSH 审批卡片。人工 Desktop UI 审批流程未作为本报告的通过依据。
- `v011-goal` 只验证了 Goal 结项门禁，未调用 `task_complete`，因此任务仍为 `verify`、`last_verify` 为 `passed`；Goal 本身已是 `complete`。
- 真实 desktop profile 的插件行仍为 active；`plugin_manager set_plugin` 对该 profile 内的 `include:task-gate` 返回 `unaddressable`，提示需由 profile patch 管理。该项是安装/UI 管理限制，不影响插件运行和工具注册。

## 目录

```
dsh-task-gate/
  index.js              # Cordis apply、工具注册、合同注入、hard pre-execute
  src/
    config.js           # 配置归一化
    model.js            # 任务/计划/检查/清单模型与归一化
    pathing.js          # 项目根、绑定、排除 glob
    task-store.js       # 原子写入、revision 锁、TASK/PLAN/STATUS/COMPLETED
    scope.js            # 验收范围、文件哈希、输出排除
    verify.js           # 通过 DSH pwsh/bash 运行检查并解析结果
    gate.js             # 完成条件与 waiver 条件
    contract.js         # 1200 字符合同
    suggestions.js      # 从 package.json 推断检查
    render.js           # Markdown 渲染
  locale/               # en / zh 插件元数据
  icon.svg
  cordis.patch.yml
  example/cordis.patch.yml
  test/                 # node:test 测试
  tools/run-tests.mjs   # 运行测试并生成 UTF-8 test-results.txt
  test-results.txt      # 最近一次测试输出
```
