function bullets(values, empty = 'None.') {
  if (!values || values.length === 0) return `- ${empty}`
  return values.map((value) => `- ${value}`).join('\n')
}

export function renderTaskMarkdown(task) {
  return [
    `# Task ${task.id}`,
    '',
    '## Goal',
    '',
    task.goal,
    '',
    '## Constraints',
    '',
    bullets(task.constraints),
    '',
    '## Acceptance criteria',
    '',
    bullets(task.acceptance),
    '',
    '## Verification gates',
    '',
    bullets(
      task.checks.map((check) => `${check.id}: \`${check.command}\` (exit ${check.expected_exit_code}${check.output_match ? `; output matches /${check.output_match}/` : ''})${check.user_locked ? ' [user-locked]' : ''}`),
      'No verification gates yet.',
    ),
    '',
  ].join('\n')
}

export function renderPlanMarkdown(task) {
  const lines = [`# Plan ${task.id}`, '', `Updated: ${task.updated_at}`, '']
  if (task.plan.length === 0) {
    lines.push('_No plan recorded yet. Use task_plan_update._', '')
    return lines.join('\n')
  }
  for (const phase of task.plan) {
    lines.push(`## ${phase.title} (\`${phase.id}\`)`, '')
    if (phase.steps.length === 0) lines.push('_No steps in this phase._', '')
    for (const step of phase.steps) {
      const marker = step.status === 'done' ? 'x' : step.status === 'in_progress' ? '~' : ' '
      lines.push(`- [${marker}] ${step.title} (\`${step.id}\`, ${step.status})`)
      if (step.completion) lines.push(`  - Completion: ${step.completion}`)
      if (step.files.length > 0) lines.push(`  - Files: ${step.files.map((file) => `\`${file}\``).join(', ')}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

export function renderCompletedMarkdown(task) {
  const lines = [
    `# Completed ${task.id}`,
    '',
    `Completed at: ${task.completion?.completed_at ?? task.updated_at}`,
    `Task revision: ${task.revision}`,
    '',
    '## Goal',
    '',
    task.goal,
    '',
    '## Checklist',
    '',
    bullets(task.checklist.map((item) => `${item.done ? '[x]' : '[ ]'} ${item.text}${item.required === false ? ' (optional)' : ''}`)),
    '',
    '## Verification evidence',
    '',
  ]
  if (task.completion?.verification === 'waived') {
    lines.push('**Verification was explicitly waived; this is not a passed verification.**', '', `Waiver reason: ${task.completion.waiver_reason}`, '')
    if (task.last_verify) {
      lines.push(`Previous verification state: ${task.last_verify.status} (${task.last_verify.id ?? 'unknown'}).`, '')
    }
  } else {
    const verify = task.last_verify
    lines.push(`- Verification id: \`${verify.id}\``)
    lines.push(`- Status: ${verify.status}`)
    lines.push(`- Scope hash: \`${verify.scope_hash}\``)
    lines.push(`- Verified files: ${verify.scope_summary?.files ?? 0}`)
    lines.push(`- Finished at: ${verify.finished_at}`)
    lines.push('')
    for (const check of verify.checks ?? []) {
      lines.push(`### ${check.label} (\`${check.id}\`)`)
      lines.push('')
      lines.push(`- Command: \`${check.command}\``)
      lines.push(`- Shell: ${check.shell}`)
      lines.push(`- Exit code: ${check.exit_code} (expected ${check.expected_exit_code})`)
      lines.push(`- Duration: ${check.duration_ms} ms`)
      lines.push(`- Result: ${check.passed ? 'PASS' : 'FAIL'}`)
      if (check.output_match) lines.push(`- Output match: /${check.output_match}/`)
      if (!check.passed && check.failure) lines.push(`- Failure: ${check.failure}`)
      lines.push('')
      lines.push('```text')
      lines.push(check.log ?? '')
      lines.push('```')
      lines.push('')
    }
  }
  lines.push('## Boundaries', '', '- `.dsh/tasks/**` and verification output files are excluded from the acceptance scope.', '')
  return lines.join('\n')
}
