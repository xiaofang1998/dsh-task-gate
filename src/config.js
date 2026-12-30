import { DEFAULT_EXECUTION_GROUNDING, normalizeExecutionGrounding } from './grounding/config.js'

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  enforcement: 'soft',
  allow_waiver: false,
  require_gate_confirmation: true,
  command_timeout_ms: 600000,
  max_log_chars: 12000,
  contract_max_chars: 1200,
  extra_exclude: [],
  output_patterns: [],
  execution_grounding: DEFAULT_EXECUTION_GROUNDING,
})

function integerIn(value, fallback, min, max) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`expected an integer between ${min} and ${max}`)
  }
  return value
}

export function normalizeConfig(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('config must be an object')
  }
  const enforcement = input.enforcement ?? DEFAULT_CONFIG.enforcement
  if (enforcement !== 'soft' && enforcement !== 'hard') {
    throw new Error("enforcement must be 'soft' or 'hard'")
  }
  const extra = input.extra_exclude ?? []
  if (!Array.isArray(extra) || extra.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new Error('extra_exclude must be an array of non-empty strings')
  }
  const outputPatterns = input.output_patterns ?? []
  if (!Array.isArray(outputPatterns) || outputPatterns.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new Error('output_patterns must be an array of non-empty strings')
  }
  return {
    enabled: input.enabled !== false,
    enforcement,
    allow_waiver: input.allow_waiver === true,
    require_gate_confirmation: input.require_gate_confirmation !== false,
    command_timeout_ms: integerIn(input.command_timeout_ms, DEFAULT_CONFIG.command_timeout_ms, 1000, 3600000),
    max_log_chars: integerIn(input.max_log_chars, DEFAULT_CONFIG.max_log_chars, 500, 100000),
    contract_max_chars: Math.min(1200, integerIn(input.contract_max_chars, DEFAULT_CONFIG.contract_max_chars, 400, 1200)),
    extra_exclude: [...new Set(extra.map((item) => item.trim().replace(/\\/g, '/')))],
    output_patterns: [...new Set(outputPatterns.map((item) => item.trim().replace(/\\/g, '/')))],
    execution_grounding: normalizeExecutionGrounding(input.execution_grounding),
  }
}
