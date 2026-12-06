import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { setTimeout } from 'node:timers/promises'

const video = 'https://example.org/media.mp4'
const image = 'https://example.org/media.jpg'
const lyrics = { id: 1, trackName: 'Sample', artistName: 'Example', instrumental: false }
const routes = new Map([
  ['POST /cobalt/', { status: 'tunnel', url: video }],
  ['GET /invidious/api/v1/videos/abc12345678', {
    title: 'Invidious result',
    formatStreams: [{ url: video, qualityLabel: '720p' }],
  }],
  ['GET /fx/api/i/status/101', {
    code: 200,
    tweet: { text: 'FxEmbed result', media: { all: [{ type: 'photo', url: image }] } },
  }],
  ['GET /fx/api/i/status/102', { code: 404 }],
  ['GET /vx/Twitter/status/102', { text: 'BetterTwitFix result', mediaURLs: [video] }],
  ['POST /apisku/api/d/facebook', { status: true, data: { title: 'apisku result', hd: video } }],
  ['GET /apisku/api/d/igdl', { status: true, data: [{ url: video, thumbnail: image }] }],
  ['GET /trace/me', { quota: 1000, quotaUsed: 1 }],
  ['GET /trace/search', { frameCount: 3, error: '', result: [] }],
  ['POST /trace/search', { frameCount: 3, error: '', result: [] }],
  ['GET /lrclib/api/search', [lyrics]],
])
const requests = new Map()
const mock = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost')
  const key = `${request.method} ${path.pathname}`
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  requests.set(key, { query: path.searchParams, body: Buffer.concat(chunks) })
  if (path.pathname.startsWith('/reader/')) {
    response.setHeader('Content-Type', 'text/html')
    response.end('<title>Local Reader response</title><main><p>Sample page</p></main>')
    return
  }

  if (path.pathname === '/trace/search') response.setHeader('x-ratelimit-remaining', '7')
  response.setHeader('Content-Type', 'application/json')
  response.statusCode = routes.has(key) ? 200 : 404
  response.end(JSON.stringify(routes.get(key) ?? { error: 'Unknown test route' }))
})

let child
let appUrl

async function freePort() {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  return port
}

before(async () => {
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  const mockUrl = `http://127.0.0.1:${mock.address().port}`
  const port = await freePort()
  appUrl = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, ['.output/server/index.mjs'], {
    env: {
      ...process.env,
      NITRO_HOST: '127.0.0.1',
      NITRO_PORT: String(port),
      NUXT_PUBLIC_SITE_URL: 'https://rj-terabox.example',
      COBALT_API_URL: `${mockUrl}/cobalt/`,
      INVIDIOUS_API_URL: `${mockUrl}/invidious`,
      FXTWITTER_API_URL: `${mockUrl}/fx/api`,
      VXTWITTER_API_URL: `${mockUrl}/vx`,
      APISKU_API_URL: `${mockUrl}/apisku`,
      TRACE_MOE_API_URL: `${mockUrl}/trace`,
      LRCLIB_API_URL: `${mockUrl}/lrclib`,
      JINA_READER_API_URL: `${mockUrl}/reader`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let log = ''
  child.stdout.on('data', chunk => { log += chunk })
  child.stderr.on('data', chunk => { log += chunk })
  for (let attempt = 0; attempt < 60 && child.exitCode === null; attempt++) {
    try {
      const response = await fetch(appUrl, { signal: AbortSignal.timeout(1000) })
      const html = await response.text()
      if (response.ok && html.includes('rj-terabox')) return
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

async function api(path, body) {
  const response = await fetch(appUrl + path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal(response.status, 200)
  return response.json()
}

test('production serves the rj-terabox homepage and social card', async () => {
  const page = await fetch(appUrl)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /<title>rj-terabox/)
  assert.match(html, /https:\/\/rj-terabox\.example\/og-image\.jpg/)
  assert.match(html, /https:\/\/github\.com\/pujahalder34675-creator\/rj-terabox/)
  const asset = await fetch(appUrl + '/og-image.jpg')
  assert.equal(asset.headers.get('content-type'), 'image/jpeg')
  await asset.arrayBuffer()
})

test('local media service endpoints preserve formats and fallback order', async () => {
  const resolve = url => api('/api/download/resolve', { url })
  const cobalt = await resolve('https://example.org/clip')
  assert.equal(cobalt.medias[0].url, video)
  assert.equal(JSON.parse(requests.get('POST /cobalt/').body).url, 'https://example.org/clip')

  const invidious = await resolve('https://www.youtube.com/watch?v=abc12345678')
  assert.equal(invidious.title, 'Invidious result')

  const fx = await resolve('https://x.com/sample/status/101')
  assert.equal(fx.title, 'FxEmbed result')
  const vx = await resolve('https://x.com/sample/status/102')
  assert.equal(vx.title, 'BetterTwitFix result')

  const apisku = await resolve('https://www.facebook.com/sample/videos/100')
  assert.equal(apisku.title, 'apisku result')
  const instagram = await resolve('https://www.instagram.com/p/abc123/')
  assert.equal(instagram.medias[0].url, video)
  assert.equal(requests.get('GET /apisku/api/d/igdl').query.get('url'), 'https://www.instagram.com/p/abc123/')
})

test('anime trace proxies quota, image URLs, uploads, and rate limits', async () => {
  assert.equal((await api('/api/tools/anime-trace')).quota, 1000)
  const url = 'https://example.org/frame.jpg'
  await api('/api/tools/anime-trace', { url, cutBorders: false })
  const query = requests.get('GET /trace/search').query
  assert.equal(query.get('url'), url)
  assert.equal(query.has('anilistInfo'), true)
  assert.equal(query.has('cutBorders'), false)

  const bytes = Buffer.from('ffd8ffd9', 'hex')
  const upload = await fetch(appUrl + '/api/tools/anime-trace', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageBase64: `data:image/jpeg;base64,${bytes.toString('base64')}` }),
  })
  assert.equal(upload.status, 200)
  assert.equal(upload.headers.get('x-ratelimit-remaining'), '7')
  assert.equal((await upload.json()).frameCount, 3)
  assert.deepEqual(requests.get('POST /trace/search').body, bytes)
})

test('lyrics search and Reader fallback use the configured service roots', async () => {
  assert.deepEqual((await api('/api/tools/lrc-search?q=Sample')).data, [lyrics])
  assert.equal(requests.get('GET /lrclib/api/search').query.get('q'), 'Sample')

  const result = await api('/api/tools/slop-spector/inspect', { url: 'https://rj-terabox.invalid' })
  assert.equal(result.source, 'jina-reader')
  assert.ok(requests.has('GET /reader/https://rj-terabox.invalid'))
})
