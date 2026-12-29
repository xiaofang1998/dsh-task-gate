export class TaskGateError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'TaskGateError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

export function assert(condition, code, message, details) {
  if (!condition) throw new TaskGateError(code, message, details)
}
