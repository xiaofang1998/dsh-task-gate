import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const files = fs.readdirSync(path.join(root, 'test'))
  .filter((name) => name.endsWith('.test.js'))
  .sort()
  .map((name) => path.join('test', name))

const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...files], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    output += chunk
    process.stdout.write(chunk)
  })
}
child.on('error', (error) => {
  process.stderr.write(`${error.stack ?? error}\n`)
  process.exitCode = 1
})
child.on('close', (code) => {
  const report = `${output.trimEnd()}\n`
  fs.writeFileSync(path.join(root, 'test-results.txt'), report, 'utf8')
  process.exitCode = code ?? 1
})
