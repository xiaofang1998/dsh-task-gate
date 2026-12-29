import fs from 'node:fs'
import path from 'node:path'

function packageManager(root) {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm'
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn'
  if (fs.existsSync(path.join(root, 'bun.lockb')) || fs.existsSync(path.join(root, 'bun.lock'))) return 'bun'
  return 'npm'
}

function commandFor(manager, script) {
  if (manager === 'bun') return `bun run ${script}`
  if (script === 'test' && manager !== 'npm') return `${manager} test`
  if (script === 'test') return 'npm test'
  return `${manager === 'npm' ? 'npm' : manager} run ${script}`
}

export function suggestChecks(root) {
  const suggestions = []
  const manifestFile = path.join(root, 'package.json')
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    const scripts = manifest?.scripts && typeof manifest.scripts === 'object' ? manifest.scripts : {}
    const manager = packageManager(root)
    for (const script of ['test', 'build', 'lint', 'typecheck']) {
      if (typeof scripts[script] !== 'string' || !scripts[script].trim()) continue
      suggestions.push({
        id: `check-${script}`,
        label: script === 'typecheck' ? 'Typecheck' : script[0].toUpperCase() + script.slice(1),
        command: commandFor(manager, script),
        shell: 'auto',
        expected_exit_code: 0,
        output_match: null,
        output_globs: ['coverage/**', 'test-results/**', 'playwright-report/**', '*.log'],
        source: 'suggested',
        user_locked: false,
        required: true,
      })
    }
  } catch {
    // Not a Node project, or package.json is unreadable.
  }
  if (suggestions.length === 0) {
    const hasPytest = fs.existsSync(path.join(root, 'pytest.ini')) || fs.existsSync(path.join(root, 'tox.ini'))
    if (hasPytest || fs.existsSync(path.join(root, 'conftest.py'))) {
      suggestions.push({
        id: 'check-pytest',
        label: 'Pytest',
        command: 'pytest -q',
        shell: 'auto',
        expected_exit_code: 0,
        output_match: null,
        output_globs: ['coverage/**', '.pytest_cache/**', '*.log'],
        source: 'suggested',
        user_locked: false,
        required: true,
      })
    }
  }
  return suggestions
}
