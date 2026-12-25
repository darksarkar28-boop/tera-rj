import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import JSZip from 'jszip'
import { chromium } from 'playwright-core'

async function startApp(t, environment = {}) {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  await new Promise(resolve => listener.close(resolve))
  const origin = 'http://127.0.0.1:' + port
  const app = spawn(process.execPath, ['--import', './tests/fixtures/terabox-browser.mjs', '.output/server/index.mjs'], {
    env: {
      ...process.env, NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port),
      TERABOX_COOKIE: 'ndus=fixture', TERABOX_WORKER_URL: '', TERABOX_WORKER_TOKEN: '',
      TERABOX_PUBLIC_PROVIDERS: 'true', HNN_WORKER_API_URL: '', APISKU_API_URL: '',
      TERABOX_PUBLIC_VIDEO_DIR: '', ...environment,
    },
    stdio: 'inherit',
  })
  t.after(() => app.kill())
  const startDeadline = Date.now() + (environment.TERABOX_PREPARE_LONG_FIXTURE ? 35000 : 10000)
  while (Date.now() < startDeadline && app.exitCode === null) {
    try {
      if ((await fetch(origin, { method: 'HEAD', signal: AbortSignal.timeout(1500) })).ok) return origin
    } catch {
      // Wait for the production server.
    }
    await setTimeout(100)
  }
  throw new Error('Build the app and install FFmpeg before running the browser test.')
}

test('TeraBox browser journey with local TeraBox and CDN fixtures', { timeout: 90_000 }, async t => {
  const origin = await startApp(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'] })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'share', { value: async data => { window.sharedLink = data.url } })
  })
  page.setDefaultTimeout(12_000)
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
  await page.goto(origin + '/d/terabox', { waitUntil: 'networkidle' })
  const input = page.locator('#terabox-share-url')
  const share = 'https://dubox.com/s/1Locked'
  await input.fill(share)
  await input.press('Enter')
  const password = page.locator('#terabox-passcode')
  await password.waitFor()
  await password.fill('wrong')
  await password.press('Enter')
  await page.getByText('Incorrect extraction code.', { exact: false }).waitFor()
  await password.fill('abc2')
  await page.click('#terabox-unlock')
  const video = page.locator('video')
  const quality = page.locator('#terabox-quality-select')
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0)
  assert.equal(await quality.locator('option:checked').innerText(), '720p')
  await video.evaluate(element => { element.pause(); element.currentTime = 2 })
  await quality.selectOption({ label: '480p' })
  await page.waitForFunction(() => {
    const el = document.querySelector('video')
    return el.readyState >= 2 && el.paused && el.currentTime >= 1.9
  })
  await quality.selectOption({ label: '1080p' })
  await page.waitForFunction(() => document.querySelector('#terabox-quality-select option:checked')?.textContent === '720p')
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2)
  const download = async selector => {
    const pending = page.waitForEvent('download')
    await page.click(selector)
    return pending
  }
  const movie = await download('#terabox-file-download')
  assert.equal(movie.suggestedFilename(), 'lesson.mp4')
  const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'json', await movie.path()])
  assert.deepEqual(JSON.parse(streams).streams.map(s => s.codec_name).sort(), ['aac', 'h264'])
  const original = await download('#terabox-file-direct-download')
  assert.equal(original.suggestedFilename(), 'lesson.mp4')
  const single = await download('#terabox-original-1')
  assert.equal(single.suggestedFilename(), 'a.txt')
  assert.equal(await readFile(await single.path(), 'utf8'), 'one')
  assert.equal(await video.getAttribute('aria-label'), 'lesson.mp4')
  await page.click('#terabox-bookmark')
  await page.click('#terabox-clear-history')
  assert.equal(await page.locator('#terabox-history-0').count(), 1)
  await page.fill('#terabox-filter', 'notes')
  await page.selectOption('#terabox-sort', 'size')
  await page.check('#terabox-select-1')
  await page.check('#terabox-select-2')
  await page.fill('#terabox-filter', '')
  assert.equal(await page.locator('#terabox-select-3').isDisabled(), true)
  const blockSegment = '**/api/terabox/segment?*'
  await page.route(blockSegment, () => {})
  const pending = page.waitForRequest(blockSegment)
  await page.click('#terabox-zip-selected')
  await pending
  await page.click('#terabox-cancel-download')
  await page.unroute(blockSegment)
  const zip = await download('#terabox-zip-selected')
  const extracted = await JSZip.loadAsync(await readFile(await zip.path()))
  assert.equal(await extracted.file('notes/a.txt').async('string'), 'one')
  assert.equal(await extracted.file('notes/a (2).txt').async('string'), 'two')
  const all = await download('#terabox-zip-all')
  const allFiles = await JSZip.loadAsync(await readFile(await all.path()))
  assert.ok(allFiles.file('lesson.mp4'))
  assert.ok(allFiles.file('photo.png'))
  assert.equal(allFiles.file('stream.mp4'), null)
  await page.click('#terabox-file-5')
  await page.waitForFunction(() => document.querySelector('img[alt="photo.png"]')?.naturalWidth === 1)
  await page.setViewportSize({ width: 375, height: 820 })
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth)
  await input.fill('https://dubox.com/s/1Other')
  await input.press('Enter')
  await page.locator('h2').filter({ hasText: 'public.txt' }).waitFor()
  await page.click('#terabox-history-0')
  await password.waitFor()
  await input.fill(share + '?pwd=abc2&token=private#secret')
  await input.press('Enter')
  await video.waitFor()
  await page.click('#terabox-share')
  assert.equal(await page.evaluate(() => window.sharedLink), share)
  await page.click('#terabox-share-copy')
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), share)
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /abc2|token=private|#secret/)
  assert.deepEqual(errors, [])
})

test('public playback selects full sources, renews, seeks and identifies previews', { timeout: 90_000 }, async t => {
  const origin = await startApp(t, { TERABOX_PREPARE_LONG_FIXTURE: '1' })
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 375, height: 820 } })
  await page.addInitScript(() => {
    window.showSaveFilePicker = async ({ suggestedName }) => {
      const file = window.diskFile = { suggestedName, writes: 0 }
      return {
        createWritable: async () => ({
          async write(bytes) {
            if (bytes[0] !== 0x47) throw new Error('Invalid transport stream')
            if (++file.writes === 1) await new Promise(resolve => { file.release = resolve })
          },
          async close() { file.closed = true },
          async abort() { file.aborted = true },
        }),
      }
    }
  })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(15_000)
  await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
  await page.goto(origin + '/d/terabox', { waitUntil: 'networkidle' })
  const video = page.locator('video')
  const choice = page.locator('#terabox-quality-select option:checked')
  const input = page.locator('#terabox-share-url')
  const notice = page.locator('#terabox-preview-notice')
  const download = page.locator('#terabox-file-download')
  async function open(name) {
    await input.fill('https://dubox.com/s/1' + name)
    await input.press('Enter')
    await page.getByRole('heading', { name: '1' + name + '.mp4' }).waitFor()
    await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0)
  }
  await open('Long')
  assert.equal(await choice.innerText(), '480p')
  assert.ok((await video.evaluate(v => v.duration)) > 7198)
  await video.evaluate(v => { v.currentTime = 3600 })
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 3600.2)
  const oldHandle = await choice.getAttribute('value')
  const refresh = page.waitForRequest(req => req.url().endsWith('/api/terabox/resolve') && req.postDataJSON().refresh)
  const before = await video.evaluate(v => v.currentTime)
  await page.clock.setSystemTime(Date.now() + 31 * 60_000)
  await refresh
  // Wait for decoded frames after seeking.
  await page.waitForFunction(({ old, before }) => {
    const v = document.querySelector('video')
    return document.querySelector('#terabox-quality-select')?.value !== old &&
      !v.seeking && !v.paused && v.readyState >= 3 && v.currentTime > before + 0.5
  }, { old: oldHandle, before })
  assert.equal(await choice.innerText(), '480p')
  await video.evaluate(v => { v.currentTime = v.duration - 4 })
  try {
    await page.waitForFunction(() => document.querySelector('video')?.ended)
  } catch (error) {
    const state = await video.evaluate(v => ({
      position: v.currentTime, duration: v.duration, seeking: v.seeking,
      ready: v.readyState, paused: v.paused, error: v.error?.code,
      buffered: Array.from({ length: v.buffered.length }, (_, i) => [v.buffered.start(i), v.buffered.end(i)]),
    }))
    throw new Error('Expected playback through the final frame ' + JSON.stringify(state), { cause: error })
  }
  const end = await video.evaluate(v => ({ time: v.currentTime, duration: v.duration, ended: v.ended }))
  assert.ok(end.time > 7199, 'Expected two hours of playback, observed ' + JSON.stringify(end))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await open('Preview')
  await notice.waitFor()
  assert.equal(await download.count(), 0)
  assert.equal(await page.locator('#terabox-save-stream').count(), 0)
  await open('Unknown')
  await page.locator('#terabox-clip-notice').waitFor()
  assert.equal(await download.innerText(), 'Save clip')
  await open('Short')
  assert.equal(await notice.count(), 0)
  assert.equal(await page.locator('#terabox-clip-notice').count(), 0)
  assert.ok(await download.isEnabled())
  await page.click('#terabox-disk-options')
  await page.click('#terabox-save-stream')
  await page.waitForFunction(() => !!window.diskFile?.release)
  await page.click('#terabox-pause-download')
  await page.evaluate(() => window.diskFile.release())
  await page.waitForFunction(() => document.querySelector('progress')?.value === 1)
  assert.equal(await page.locator('#terabox-pause-download').innerText(), 'Resume')
  await page.click('#terabox-pause-download')
  await page.waitForFunction(() => window.diskFile?.closed)
  assert.deepEqual(await page.evaluate(() => [window.diskFile.suggestedName, window.diskFile.writes]), ['1Short.ts', 3])
  await open('Original')
  assert.equal(await choice.innerText(), 'Original')
  assert.ok(await video.evaluate(v => v.duration > 59))
  await open('Public')
  assert.equal(await page.locator('#terabox-runtime').innerText(), '01:00')
  assert.equal(await page.locator('#terabox-resolution').innerText(), '96 × 64')
  assert.ok(await video.evaluate(v => v.duration >= 60))
  await open('Export')
  const saved = page.waitForEvent('download', { timeout: 35_000 })
  await download.click()
  const movie = await saved
  assert.equal(movie.suggestedFilename(), '1Export.mp4')
  const probe = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-count_frames', '-show_entries', 'stream=codec_name,duration,nb_read_frames', '-of', 'json', await movie.path(),
  ]))
  assert.deepEqual(probe.streams.map(s => s.codec_name).sort(), ['aac', 'h264'])
  assert.equal(Number(probe.streams.find(s => s.codec_name === 'h264').nb_read_frames), 448)
  for (const track of probe.streams) assert.ok(Math.abs(Number(track.duration) - 224) < 1)
  assert.deepEqual(errors, [])
})

test('the dashboard plays a pasted link and saves both tracks to MP4 in memory and on disk', { timeout: 90_000 }, async t => {
  const origin = await startApp(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  const errors = []
  let renewals = 0
  page.on('request', request => {
    if (request.url().endsWith('/api/terabox/resolve') && request.postDataJSON()?.refresh) renewals++
  })
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(17_000)
  await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window)
    window.fetch = (url, options) => {
      if (options?.redirect === 'error' && String(url).startsWith('/api/terabox/segment?')) {
        if (window.breakExport || --window.untilExpiry === 0) {
          return Promise.resolve(new Response(null, { status: 404 }))
        }
      }
      return originalFetch(url, options)
    }
    window.showSaveFilePicker = async ({ suggestedName }) => {
      const root = await navigator.storage.getDirectory()
      window.savedFile = await root.getFileHandle(suggestedName, { create: true })
      return window.savedFile
    }
  })
  await page.goto(origin, { waitUntil: 'networkidle' })
  const dir = await mkdtemp(join(tmpdir(), 'terabox-mp4-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const assertMedia = path => {
    const result = JSON.parse(execFileSync('ffprobe', [
      '-v', 'error', '-count_frames', '-show_entries', 'stream=codec_name,duration,nb_read_frames', '-of', 'json', path,
    ]))
    assert.deepEqual(result.streams.map(s => s.codec_name).sort(), ['aac', 'h264'])
    assert.equal(Number(result.streams.find(s => s.codec_name === 'h264').nb_read_frames), 180)
    for (const track of result.streams) assert.ok(Math.abs(Number(track.duration) - 12) < 0.25)
  }
  for (const name of ['Split', 'Fragmented', 'Combined']) {
    const url = 'https://1024terabox.com/s/1' + name
    if (name === 'Split') {
      await page.locator('input[type="url"]').first().evaluate((input, link) => {
        const clipboardData = new DataTransfer()
        clipboardData.setData('text/plain', link)
        input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
      }, url)
      await page.waitForURL('**/d/terabox')
    } else {
      await page.fill('#terabox-share-url', url)
      await page.press('#terabox-share-url', 'Enter')
    }
    await page.getByRole('heading', { name: '1' + name + '.mp4' }).waitFor()
    await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const pending = page.waitForEvent('download')
    await page.click('#terabox-file-download')
    const movie = await pending
    assert.equal(movie.suggestedFilename(), '1' + name + '.mp4')
    assertMedia(await movie.path())
    await page.click('#terabox-disk-options')
    if (name === 'Split') await page.evaluate(() => { window.untilExpiry = 9 })
    await page.click('#terabox-save-mp4')
    await page.waitForFunction(filename => window.savedFile?.name === filename &&
      !!document.querySelector('#terabox-export-size') && !document.querySelector('#terabox-cancel-download'), movie.suggestedFilename())
    const base64 = await page.evaluate(async () => {
      const file = await window.savedFile.getFile()
      const reader = new FileReader()
      const done = new Promise(resolve => { reader.onload = () => resolve(reader.result.split(',')[1]) })
      reader.readAsDataURL(file)
      return done
    })
    const path = join(dir, name + '.mp4')
    await writeFile(path, Buffer.from(base64, 'base64'))
    assertMedia(path)
    if (name === 'Split') assert.equal(renewals, 1)
  }
  // A failed replacement must leave the last good file untouched.
  const before = await page.evaluate(async () => (await window.savedFile.getFile()).size)
  await page.evaluate(() => { window.breakExport = true })
  await page.click('#terabox-save-mp4')
  await page.locator('[role="alert"]').filter({ hasText: /download|media|segment|stream/i }).first().waitFor()
  assert.equal(await page.locator('#terabox-export-size').count(), 0)
  assert.equal(await page.evaluate(async () => (await window.savedFile.getFile()).size), before)
  assert.deepEqual(errors, [])
})

test('an operator-hosted public copy plays past 30 seconds and downloads byte-for-byte offline', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'terabox-copy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const original = join(dir, '1Local.mp4')
  execFileSync('ffmpeg', [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=green:size=160x90:rate=5',
    '-f', 'lavfi', '-i', 'sine=frequency=500', '-t', '65', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-g', '10', '-c:a', 'aac', '-movflags', '+faststart', original,
  ])
  const origin = await startApp(t, {
    TERABOX_PUBLIC_VIDEO_DIR: dir, TERABOX_PUBLIC_PROVIDERS: 'false', TERABOX_COOKIE: '',
  })
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(15_000)
  await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
  await page.goto(origin + '/d/terabox', { waitUntil: 'networkidle' })
  await page.fill('#terabox-share-url', 'https://1024terabox.com/s/1Local')
  await page.press('#terabox-share-url', 'Enter')
  await page.getByText(/Hosted copy/).waitFor()
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0)
  await page.locator('video').evaluate(video => { video.currentTime = 63 })
  await page.waitForFunction(() => document.querySelector('video')?.ended)
  assert.ok(await page.locator('video').evaluate(video => video.currentTime >= 64.9))
  const pending = page.waitForEvent('download')
  await page.click('#terabox-file-download')
  const download = await pending
  assert.equal(download.suggestedFilename(), 'video.mp4')
  assert.ok((await readFile(original)).equals(await readFile(await download.path())))
})
