import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { workspace } from './fixtures/workspace.mjs'

test('workspace console switches credentials, persists preferences and recovers after a stale save', { timeout: 90000 }, async t => {
  const { admin, serve } = workspace(t)
  const writer = admin('issue-key', 'local', 'writer-one', 'writer')
  const reader = admin('issue-key', 'local', 'reader-two', 'reader')
  const { base } = await serve()
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort())
  await page.goto(base + '/unified/batch-8')
  const key = page.locator('input[type=password]').first()
  const load = page.getByRole('button', { name: 'Load workspace' })
  const save = page.getByRole('button', { name: 'Save preferences' })
  await key.fill(writer.credential)
  await load.click()
  await page.getByText('local / writer-one').waitFor()
  await page.getByRole('combobox').selectOption('/tools/pdf-tools')
  await page.getByRole('checkbox').check()
  await save.click()
  await page.getByText('Preferences saved.').waitFor()
  assert.equal(await page.getByRole('link', { name: 'Open saved home page' }).getAttribute('href'), '/tools/pdf-tools')
  const concurrent = await fetch(base + '/api/v2/session/preferences', {
    method: 'PATCH', headers: { 'content-type': 'application/json', 'x-api-key': writer.credential },
    body: JSON.stringify({ expected_version: 1, high_contrast: false, home_route: '/d/terabox' }),
  })
  assert.equal(concurrent.status, 200)
  await save.click()
  await page.getByText(/Settings changed/).waitFor()
  assert.equal(await save.count(), 0)
  await load.click()
  await save.waitFor()
  assert.equal(await page.getByRole('combobox').inputValue(), '/d/terabox')
  await key.fill(reader.credential)
  assert.equal(await page.getByText('local / writer-one').count(), 0)
  await load.click()
  await page.getByText('Read-only access').waitFor()
  assert.equal(await save.count(), 0)
  assert.equal(await page.getByRole('combobox').inputValue(), '/')
  admin('revoke', 'local', reader.id)
  await load.click()
  await page.getByText(/Invalid, expired, or revoked/).waitFor()
  assert.equal(await page.getByText('local / reader-two').count(), 0)
  assert.equal(await page.evaluate(() => [localStorage, sessionStorage].some(s => JSON.stringify(s).includes('r31k_'))), false)
  assert.deepEqual(errors, [])
})
