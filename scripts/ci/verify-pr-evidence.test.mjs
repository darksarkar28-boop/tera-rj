import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { validateDiff, validatePrBody, validateTestReport } from './verify-pr-evidence.mjs'

describe('PR Evidence Validator', () => {
  it('accepts a complete valid PR body with Part of #6 and negative-case proof', () => {
    const body = [
      '## Summary',
      'Part of #6 (R31-F01..R31-F05)',
      '## Acceptance Evidence',
      '| Feature | Status |',
      '## Before-Fix / Negative-Case Proof',
      'Verified 401 UNAUTHENTICATED and 403 TENANT_MISMATCH fail closed.',
      '## Verification Commands',
      '`pnpm lint && node scripts/ci/run-tests-json.mjs`',
      '## Checklist',
      '- [x] All tests pass',
      '- [x] Zero lint warnings',
    ].join('\n')
    assert.deepEqual(validatePrBody(body), [])
  })

  it('rejects Closes #6, unchecked checklist items, and missing negative proof', () => {
    const badBody = [
      'Closes #6',
      '## Acceptance Evidence',
      '## Checklist',
      '- [ ] Incomplete item',
    ].join('\n')
    const errs = validatePrBody(badBody)
    assert.ok(errs.some((e) => e.includes('auto-close')))
    assert.ok(errs.some((e) => e.includes('unchecked')))
    assert.ok(errs.some((e) => e.includes('negative-case')))
  })

  it('rejects hidden test skips, continue-on-error, FNV-1a, and spoofed role headers in diffs', () => {
    const badDiff = [
      '+++ b/server/api/v2/sample.post.ts',
      '+const role = getHeader(event, "x-actor-roles")',
      '+const h = 0x811c9dc5',
      '+++ b/tests/sample.test.mjs',
      '+it.skip("bypassed", () => {})',
      '+++ b/.github/workflows/ci.yml',
      '+continue-on-error: true',
    ].join('\n')
    const errs = validateDiff(badDiff)
    assert.ok(errs.some((e) => e.includes('Spoofable')))
    assert.ok(errs.some((e) => e.includes('FNV-1a')))
    assert.ok(errs.some((e) => e.includes('.skip')))
    assert.ok(errs.some((e) => e.includes('continue-on-error')))
  })

  it('accepts valid JSON test report and rejects empty/failing/skipped reports', () => {
    assert.deepEqual(validateTestReport({ total: 12, passed: 12, failed: 0, skipped: 0 }), [])
    assert.ok(validateTestReport({ total: 0, passed: 0, failed: 0, skipped: 0 }).length > 0)
    assert.ok(validateTestReport({ total: 5, passed: 4, failed: 1, skipped: 0 }).length > 0)
    assert.ok(validateTestReport({ total: 5, passed: 4, failed: 0, skipped: 1 }).length > 0)
  })
})
