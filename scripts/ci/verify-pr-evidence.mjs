#!/usr/bin/env node
import fs from 'node:fs'
import process from 'node:process'

export function validatePrBody(content) {
  const errors = []
  const requiredSections = [
    'Acceptance Evidence',
    'Before-Fix',
    'Verification Commands',
    'Checklist',
  ]
  for (const section of requiredSections) {
    if (!content.includes(section)) {
      errors.push(`Missing required PR section: ${section}`)
    }
  }
  if (/(?:Closes|Fixes|Resolves)\s+#(?:6|7)\b/i.test(content)) {
    errors.push('Forbidden auto-close keyword targeting master tracker #6 or #7')
  }
  const unchecked = content.match(/^\s*-\s*\[\s\]/gm)
  if (unchecked && unchecked.length > 0) {
    errors.push(`Found ${unchecked.length} unchecked checklist item(s)`)
  }
  if (!/(negative|401|403|409|429|before-fix|fails closed)/i.test(content)) {
    errors.push('Missing negative-case or before-fix proof')
  }
  return errors
}

export function validateDiff(diffText) {
  const errors = []
  const lines = diffText.split('\n')
  let currentFile = ''
  const forbiddenPatterns = [
    { re: /\b(?:it|test|describe)\.(?:skip|only)\s*\(/, msg: 'Hidden test bypass (.skip/.only)' },
    { re: /continue-on-error:\s*true/, msg: 'Forbidden continue-on-error: true in workflow' },
    { re: /\b(?:TODO|FIXME)\b/, msg: 'Unresolved TODO/FIXME in added source' },
    { re: /\bFNV-?1a\b|2166136261|0x811c9dc5/i, msg: 'Non-cryptographic FNV-1a placeholder hash' },
    { re: /createHash\(['"]md5['"]\)/i, msg: 'Forbidden weak MD5 hash' },
  ]
  const spoofHeaderRe = /['"]x-actor-(?:roles|permissions)['"]|['"]x-user-role['"]/i

  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim()
      continue
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue
    const added = line.slice(1)
    const isTestOrValidator = currentFile.includes('verify-pr-evidence') || currentFile.endsWith('.md')
    if (isTestOrValidator) continue

    for (const rule of forbiddenPatterns) {
      if (rule.re.test(added)) {
        errors.push(`${currentFile}: ${rule.msg}`)
      }
    }
    if (currentFile.startsWith('server/api/') && spoofHeaderRe.test(added)) {
      errors.push(`${currentFile}: Spoofable raw role/permission header read in API route`)
    }
  }
  return errors
}

export function validateTestReport(report) {
  const errors = []
  if (!report || typeof report !== 'object') {
    return ['Test report is missing or invalid JSON']
  }
  if (typeof report.total !== 'number' || report.total <= 0) {
    errors.push('Test report must have total > 0 tests')
  }
  if (typeof report.failed !== 'number' || report.failed > 0) {
    errors.push(`Test report has failing tests: ${report.failed}`)
  }
  if (typeof report.skipped !== 'number' || report.skipped > 0) {
    errors.push(`Test report has skipped tests: ${report.skipped}`)
  }
  if (typeof report.passed !== 'number' || report.passed !== report.total) {
    errors.push(`Passed (${report.passed}) does not equal total (${report.total})`)
  }
  return errors
}

function parseArgs(argv) {
  const args = {}
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--pr-body') args.prBody = argv[++i]
    else if (argv[i] === '--diff') args.diff = argv[++i]
    else if (argv[i] === '--test-report') args.testReport = argv[++i]
  }
  return args
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv)
  const errors = []
  if (!args.prBody && !args.diff && !args.testReport) {
    console.error('Usage: verify-pr-evidence.mjs [--pr-body <file>] [--diff <file>] [--test-report <file>]')
    process.exit(1)
  }
  if (args.prBody) errors.push(...validatePrBody(fs.readFileSync(args.prBody, 'utf8')))
  if (args.diff) errors.push(...validateDiff(fs.readFileSync(args.diff, 'utf8')))
  if (args.testReport) {
    const raw = JSON.parse(fs.readFileSync(args.testReport, 'utf8'))
    errors.push(...validateTestReport(raw))
  }
  if (errors.length > 0) {
    console.error('PR_EVIDENCE_GATE: FAILED')
    for (const e of errors) console.error(` - ${e}`)
    process.exit(1)
  }
  console.log('PR_EVIDENCE_GATE: PASSED')
}
