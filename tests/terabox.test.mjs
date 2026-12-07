import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { setTimeout } from 'node:timers/promises'

const cdn = 'https://teraboxcdn.com/examples/'
const hnnShare = 'https://www.1024terabox.com/s/1fixtureHnn'
const apiskuShare = 'https://dubox.com/s/1fixtureApisku'
const calls = []

const mock = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost')
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  calls.push({ method: request.method, path: url.pathname, query: url.searchParams })
  response.setHeader('Content-Type', 'application/json')

  if (url.pathname === '/hnn/api/get-info') {
    const files = url.searchParams.get('shorturl') === '1fixtureHnn' ? [
      { fs_id: 123, filename: 'stream.mp4', size: 4 },
      { fs_id: 456, filename: 'clip.mp4', size: 8 },
    ] : []
    response.end(JSON.stringify({ ok: true, list: files, shareid: 1, uk: 2, sign: 'fixture', timestamp: 3 }))
  } else if (url.pathname === '/hnn/api/get-download') {
    const { fs_id } = JSON.parse(Buffer.concat(chunks).toString())
    response.end(JSON.stringify({ downloadLink: cdn + (Number(fs_id) === 123 ? 'master.m3u8' : 'clip.mp4') }))
  } else if (url.pathname === '/apisku/api/d/terabox') {
    response.end(JSON.stringify({ data: [{ file_name: 'notes.txt', size_bytes: 5, download_link: cdn + 'notes.txt' }] }))
  } else {
    response.writeHead(404).end('{}')
  }
})

function installMediaFixture() {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== 'https://teraboxcdn.com' || !url.pathname.startsWith('/examples/')) {
      return originalFetch(input, options)
    }
    const request = new Request(input, options)
    if (request.headers.has('cookie') || request.headers.has('authorization')) {
      return new Response('Unexpected credentials', { status: 403 })
    }

    const file = url.pathname.split('/').at(-1)
    let response
    if (file === 'master.m3u8') {
      response = new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nvariant.m3u8\n', {
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
      })
    } else if (file === 'variant.m3u8') {
      response = new Response('#EXTM3U\n#EXTINF:2,\npart.ts\n#EXT-X-ENDLIST\n', {
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
      })
    } else if (file === 'part.ts') {
      response = new Response('part', { headers: { 'Content-Type': 'video/mp2t' } })
    } else if (file === 'clip.mp4' && request.headers.get('range') === 'bytes=0-3') {
      response = new Response('clip', {
        status: 206,
        headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-3/8', 'Accept-Ranges': 'bytes' },
      })
    } else {
      response = new Response('notes', { headers: { 'Content-Type': 'text/plain' } })
    }
    Object.defineProperty(response, 'url', { value: url.href })
    return response
  }
}

let child
let appUrl

before(async () => {
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  const mockUrl = `http://127.0.0.1:${mock.address().port}`
  const portProbe = createServer().listen(0, '127.0.0.1')
  await once(portProbe, 'listening')
  const { port } = portProbe.address()
  await new Promise((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()))
  appUrl = `http://127.0.0.1:${port}`

  const preload = Buffer.from(`(${installMediaFixture.toString()})();`).toString('base64')
  child = spawn(process.execPath, ['--import', `data:text/javascript;base64,${preload}`, '.output/server/index.mjs'], {
    env: {
      ...process.env,
      NITRO_HOST: '127.0.0.1',
      NITRO_PORT: String(port),
      HNN_WORKER_API_URL: `${mockUrl}/hnn`,
      APISKU_API_URL: `${mockUrl}/apisku`,
      TERABOX_COOKIE: '',
      COOKIE_JSON: '',
      NDUS_COOKIE: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout.on('data', data => { log += data })
  child.stderr.on('data', data => { log += data })
  for (let attempt = 0; attempt < 60 && child.exitCode === null; attempt++) {
    try {
      const response = await fetch(appUrl, { method: 'HEAD', signal: AbortSignal.timeout(1000) })
      if (response.ok) return
    } catch {
      // Wait for Nitro to listen.
    }
    await setTimeout(100)
  }
  throw new Error(`Production server failed to start:\n${log}`)
}, { timeout: 20000 })

after(async () => {
  if (child?.exitCode === null && child.pid) {
    const stopped = once(child, 'exit')
    child.kill()
    await stopped
  }
  await new Promise(resolve => mock.close(resolve))
})

function resolveShare(url) {
  return fetch(`${appUrl}/api/terabox/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  })
}

function mediaLink(link, endpoint) {
  assert.equal(typeof link, 'string')
  assert.ok(link.startsWith(`/api/terabox/${endpoint}?`))
  const query = new URL(link, appUrl).searchParams
  assert.ok(query.get('id'))
  assert.equal(query.has('url'), false)
  return appUrl + link
}

test('HNN resolves a share into opaque HLS and range-capable file links', async () => {
  const result = await resolveShare(hnnShare)
  assert.equal(result.status, 200)
  const { files } = await result.json()
  assert.deepEqual(files.map(({ filename, source }) => ({ filename, source })), [
    { filename: 'stream.mp4', source: 'hnn-worker' },
    { filename: 'clip.mp4', source: 'hnn-worker' },
  ])
  const [stream, clip] = files
  assert.equal(JSON.stringify(files).includes(cdn), false)

  const master = await fetch(mediaLink(stream.streamUrl, 'm3u8'))
  assert.equal(master.status, 200)
  assert.match(master.headers.get('content-type'), /mpegurl/i)
  const variantLink = (await master.text()).split('\n').find(line => line.startsWith('/api/'))
  const variant = await fetch(mediaLink(variantLink, 'm3u8'))
  assert.equal(variant.status, 200)
  const segmentLink = (await variant.text()).split('\n').find(line => line.startsWith('/api/'))
  const segment = await fetch(mediaLink(segmentLink, 'segment'))
  assert.equal(segment.status, 200)
  assert.equal(await segment.text(), 'part')

  const headers = { Range: 'bytes=0-3', Cookie: 'browser-session=fixture' }
  const playback = await fetch(mediaLink(clip.playbackUrl, 'segment'), { headers })
  assert.equal(playback.status, 206)
  assert.equal(playback.headers.get('content-range'), 'bytes 0-3/8')
  assert.equal(playback.headers.get('content-disposition'), null)
  assert.equal(await playback.text(), 'clip')

  const download = await fetch(mediaLink(clip.downloadUrl, 'segment'), { headers })
  assert.equal(download.status, 206)
  assert.match(download.headers.get('content-disposition'), /^attachment;.*clip\.mp4/)
  assert.equal(await download.text(), 'clip')
})

test('apisku is tried after an empty HNN result for a public mirror', async () => {
  const result = await resolveShare(apiskuShare)
  assert.equal(result.status, 200)
  const { files } = await result.json()
  assert.equal(files.length, 1)
  const [file] = files
  assert.equal(file.source, 'apisku')
  assert.equal(file.filename, 'notes.txt')
  assert.equal(file.isVideo, false)
  const hnn = calls.findIndex(call => call.path === '/hnn/api/get-info' && call.query.get('shorturl') === '1fixtureApisku')
  const apisku = calls.findIndex(call => call.path === '/apisku/api/d/terabox')
  assert.ok(hnn >= 0 && apisku > hnn)
  const response = await fetch(mediaLink(file.downloadUrl, 'segment'))
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'notes')
})

test('external input and unissued media URLs are rejected by the public routes', async () => {
  const previous = calls.length
  const result = await resolveShare('https://example.org/s/1fixture')
  assert.equal(result.status, 400)
  assert.equal(calls.length, previous)
  for (const endpoint of ['m3u8', 'segment']) {
    const response = await fetch(`${appUrl}/api/terabox/${endpoint}?url=${encodeURIComponent(cdn + 'clip.mp4')}`)
    assert.ok(response.status >= 400 && response.status < 500)
  }
})
