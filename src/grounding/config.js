export const DEFAULT_EXECUTION_GROUNDING = Object.freeze({
  enabled: true,
  detect_unverified_tool_failure: true,
  detect_unverified_completion: true,
  detect_stagnation: true,
  recovery_mode: 'auto',
  max_recoveries_per_turn: 1,
  max_recoveries_per_task: 3,
  repeated_read_threshold: 3,
  repeated_failure_threshold: 3,
  max_feedback_chars: 300,
  max_ledger_entries: 200,
  persist_verified_facts: true,
  diagnostics: true,
  log_stats: false,
})

const BOOLEAN_KEYS = [
  'enabled',
  'detect_unverified_tool_failure',
  'detect_unverified_completion',
  'detect_stagnation',
  'persist_verified_facts',
  'diagnostics',
  'log_stats',
]

const INTEGER_BOUNDS = Object.freeze({
  max_recoveries_per_turn: [0, 10],
  max_recoveries_per_task: [0, 50],
  repeated_read_threshold: [2, 20],
  repeated_failure_threshold: [2, 20],
  max_feedback_chars: [100, 1000],
  max_ledger_entries: [20, 2000],
})

const RECOVERY_MODES = new Set(['off', 'observe', 'auto'])

export function normalizeExecutionGrounding(input) {
  if (input === undefined) return { ...DEFAULT_EXECUTION_GROUNDING }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('execution_grounding must be an object')
  }
  const out = { ...DEFAULT_EXECUTION_GROUNDING }
  for (const key of BOOLEAN_KEYS) {
    if (input[key] === undefined) continue
    if (typeof input[key] !== 'boolean') throw new Error(`execution_grounding.${key} must be a boolean`)
    out[key] = input[key]
  }
  if (input.recovery_mode !== undefined) {
    if (!RECOVERY_MODES.has(input.recovery_mode)) {
      throw new Error("execution_grounding.recovery_mode must be 'off', 'observe', or 'auto'")
    }
    out.recovery_mode = input.recovery_mode
  }
  for (const [key, [min, max]] of Object.entries(INTEGER_BOUNDS)) {
    if (input[key] === undefined) continue
    if (!Number.isInteger(input[key]) || input[key] < min || input[key] > max) {
      throw new Error(`execution_grounding.${key} must be an integer between ${min} and ${max}`)
    }
    out[key] = input[key]
  }
  return out
}
