#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const args = process.argv.slice(2)
let outFile = ''
const testFiles = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') outFile = args[++i]
  else testFiles.push(args[i])
}

if (testFiles.length === 0) {
  console.error('Usage: run-tests-json.mjs --out <report.json> <test1.mjs> [test2.mjs ...]')
  process.exit(1)
}

const started = Date.now()
const res = spawnSync(
  process.execPath,
  ['--experimental-strip-types', '--experimental-sqlite', '--test', '--test-reporter=tap', ...testFiles],
  { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
)

const stdout = res.stdout || ''
const stderr = res.stderr || ''
const extract = (label) => {
  const m = stdout.match(new RegExp(`^# ${label} (\\d+)$`, 'm'))
  return m ? Number(m[1]) : 0
}

const total = extract('tests')
const passed = extract('pass')
const failed = extract('fail')
const skipped = extract('skipped') + extract('todo') + extract('cancelled')

const report = {
  total,
  passed,
  failed,
  skipped,
  exitCode: res.status ?? 1,
  durationMs: Date.now() - started,
  files: testFiles,
  timestamp: new Date().toISOString(),
}

if (outFile) {
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true })
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8')
}

process.stdout.write(JSON.stringify(report) + '\n')
if (res.status !== 0 || failed > 0 || skipped > 0 || total === 0) {
  process.stderr.write(stdout + '\n' + stderr)
  process.exit(1)
}
