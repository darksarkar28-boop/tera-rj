import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout } from 'node:timers/promises'

const cdn = 'https://teraboxcdn.com/examples/'
const hnnShare = 'https://www.1024terabox.com/s/1fixtureHnn'
const apiskuShare = 'https://dubox.com/s/1fixtureApisku'
const lockedShare = 'https://www.1024terabox.com/s/1fixtureLocked'
const workerShare = 'https://www.1024terabox.com/s/1fixtureWorker'
const calls = []

const mock = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost')
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const rawBody = Buffer.concat(chunks).toString()
  calls.push({ method: request.method, path: url.pathname, query: url.searchParams })
  response.setHeader('Content-Type', 'application/json')

  if (url.pathname === '/cf-worker') {
    const body = rawBody ? JSON.parse(rawBody) : {}
    if (request.headers.authorization !== 'Bearer local-fixture') return response.writeHead(403).end('{}')
    if (body.surl === 'workerMedia') {
      response.end(JSON.stringify({
        mediaTicket: 'opaque-ticket',
        files: [{
          filename: 'session.mp4',
          stream_url: 'https://www.1024terabox.com/share/streaming',
          dlink: cdn + 'clip.mp4',
          thumbnail: cdn + 'poster.png',
          qualities: [
            { label: '720p', url: 'https://www.1024terabox.com/share/streaming' },
            { label: '360p', url: cdn + 'master.m3u8' },
            { label: 'unsafe', url: 'https://example.org/master.m3u8' },
          ],
        }],
      }))
    } else if (body.mediaTicket === 'opaque-ticket' && body.mediaUrl === 'https://www.1024terabox.com/share/streaming') {
      response.end('#EXTM3U\n#EXTINF:2,\n/share/part.ts\n#EXT-X-ENDLIST')
    } else if (body.mediaTicket === 'opaque-ticket' && body.mediaUrl === 'https://www.1024terabox.com/share/part.ts') {
      response.writeHead(302, { Location: cdn + 'part.ts' }).end()
    } else if (body.surl === 'fixtureWorker') {
      response.end(JSON.stringify({
        files: [
          { filename: 'poster.png', size: 12, download_link: cdn + 'poster.png' },
          { filename: 'manual.pdf', size: 20, download_link: cdn + 'manual.pdf' },
          { filename: 'vector.svg', size: 10, download_link: cdn + 'vector.svg' },
        ],
      }))
    } else {
      response.end(JSON.stringify({ files: [] }))
    }
  } else if (url.pathname === '/hnn/api/get-info') {
    const shorturl = url.searchParams.get('shorturl')
    const pwd = url.searchParams.get('pwd') || ''
    if (shorturl === '1fixtureBoth') {
      return response.end(JSON.stringify({ ok: true, list: [
        { filename: 'both.mp4', fs_id: 890, size: 8, stream_url: cdn + 'master.m3u8', duration: '01:00:00' },
        { filename: 'preview.mp4', duration_ms: 120000, is_preview: 1, dlink: cdn + 'clip.mp4' },
      ] }))
    }
    if (shorturl === '1fixtureLocked') {
      if (pwd !== 'a1b2') {
        response.end(JSON.stringify({ ok: false, errno: -9, need_pwd: true }))
      } else {
        response.end(JSON.stringify({
          ok: true,
          list: [
            {
              is_dir: 1,
              filename: 'folder',
              children: [{ fs_id: 789, filename: 'secret.mp4', path: '/folder/secret.mp4', size: 8 }],
            },
          ],
          shareid: 1,
          uk: 2,
          sign: 'fixture',
          timestamp: 3,
        }))
      }
    } else {
      const files = shorturl === '1fixtureHnn' ? [
        { fs_id: 123, filename: 'stream.mp4', size: 4 },
        { fs_id: 456, filename: 'clip.mp4', size: 8 },
      ] : []
      response.end(JSON.stringify({ ok: true, list: files, shareid: 1, uk: 2, sign: 'fixture', timestamp: 3 }))
    }
  } else if (url.pathname === '/hnn/api/get-download') {
    const { fs_id } = JSON.parse(rawBody)
    const target = Number(fs_id) === 123 ? 'master.m3u8' : 'clip.mp4'
    response.end(JSON.stringify({ downloadLink: cdn + target }))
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
    if (url.origin === 'https://www.1024tera.com') {
      if (new Headers(options.headers).has('cookie') || options.credentials !== 'omit') {
        return new Response('', { status: 403 })
      }
      const share = {
        shareInfo: { surl: 'publicOnly', errno: 0 },
        initialFiles: [{ server_filename: 'preview.mkv', size: 1234, dlink: '' }],
      }
      return new Response('<script>window.__INITIAL_STATE__ = ' + JSON.stringify({ pinia: { share } }) + ';</script>')
    }
    if (url.origin === 'https://www.1024terabox.com') {
      const headers = new Headers(options.headers)
      const cookie = headers.get('cookie')
      if (url.pathname === '/sharing/link') {
        if (url.searchParams.get('surl') === 'publicOnly') return new Response('jsToken="PUBLIC"')
        if (url.searchParams.get('surl') !== 'session') return new Response('')
        return new Response('fn%28%22abc123%22%29')
      }
      if (url.pathname === '/share/verify') {
        if (String(options.body) !== 'pwd=a1b2') return Response.json({ errno: -9 })
        return Response.json({ errno: 0, randsk: 'approved' })
      }
      if (url.searchParams.get('shorturl') === '1publicOnly') return Response.json({ errno: 105 })
      if (cookie !== 'ndus=fake; BDCLND=approved') return Response.json({ errno: -9 })
      if (url.pathname === '/share/list') {
        if (url.searchParams.get('dir') === '/nested') {
          return Response.json({ errno: 0, list: [{
            fs_id: '42', server_filename: 'protected.mp4', path: '/nested/protected.mp4',
            dlink: 'https://teraboxcdn.com/examples/clip.mp4',
          }] })
        }
        return Response.json({ errno: 0, share_id: 2, uk: 3, list: [{ is_dir: true, path: '/nested' }] })
      }
      if (url.pathname === '/share/streaming' && url.searchParams.get('type') === 'M3U8_AUTO_720') {
        return new Response('#EXTM3U\n#EXTINF:2,\nhttps://teraboxcdn.com/examples/part.ts\n#EXT-X-ENDLIST')
      }
      return new Response('', { status: 403 })
    }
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
    } else if (file === 'poster.png') {
      response = new Response('pngbytes', { headers: { 'Content-Type': 'image/png' } })
    } else if (file === 'manual.pdf') {
      response = new Response('%PDF-1.7', { headers: { 'Content-Type': 'application/pdf' } })
    } else if (file === 'vector.svg') {
      response = new Response('<svg></svg>', { headers: { 'Content-Type': 'image/svg+xml' } })
    } else {
      response = new Response('notes', { headers: { 'Content-Type': 'text/plain' } })
    }
    Object.defineProperty(response, 'url', { value: url.href })
    return response
  }
}

const children = []
let appUrl

before(async () => {
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  appUrl = await startServer()
}, { timeout: 20000 })

async function startServer(overrides = {}) {
  const mockUrl = `http://127.0.0.1:${mock.address().port}`
  const portProbe = createServer().listen(0, '127.0.0.1')
  await once(portProbe, 'listening')
  const { port } = portProbe.address()
  await new Promise((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()))
  const url = `http://127.0.0.1:${port}`

  const preload = Buffer.from(`(${installMediaFixture.toString()})();`).toString('base64')
  const child = spawn(process.execPath, ['--import', `data:text/javascript;base64,${preload}`, '.output/server/index.mjs'], {
    env: {
      ...process.env,
      NITRO_HOST: '127.0.0.1',
      NITRO_PORT: String(port),
      TERABOX_WORKER_URL: `${mockUrl}/cf-worker`,
      HNN_WORKER_API_URL: `${mockUrl}/hnn`,
      APISKU_API_URL: `${mockUrl}/apisku`,
      TERABOX_COOKIE: 'ndus=fake',
      TERABOX_WORKER_TOKEN: 'local-fixture',
      TERABOX_PUBLIC_VIDEO_DIR: '', TERABOX_PUBLIC_PROVIDERS: 'true',
      TERABOX_ALLOW_HNN_PASSWORD: 'true',
      COOKIE_JSON: '',
      NDUS_COOKIE: '',
      ...overrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  let log = ''
  child.stdout.on('data', data => { log += data })
  child.stderr.on('data', data => { log += data })
  for (let attempt = 0; attempt < 60 && child.exitCode === null; attempt++) {
    try {
      const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(1000) })
      if (response.ok) return url
    } catch {
      // Wait for Nitro to listen.
    }
    await setTimeout(100)
  }
  throw new Error(`Production server failed to start:\n${log}`)
}

after(async () => {
  for (const child of children) {
    if (child.exitCode !== null || !child.pid) continue
    const stopped = once(child, 'exit')
    child.kill()
    await stopped
  }
  await new Promise(resolve => mock.close(resolve))
})

function resolveShare(url, password, origin = appUrl) {
  return fetch(`${origin}/api/terabox/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(password ? { url, password } : { url }),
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

test('public streams keep complementary original links and refresh skips stale entries', async () => {
  const url = 'https://dubox.com/s/1fixtureBoth'
  const count = () => calls.filter(call => call.query.get('shorturl') === '1fixtureBoth').length
  const { files: [video, preview] } = await (await resolveShare(url)).json()
  assert.equal(video.duration, 3600)
  assert.ok(video.streamUrl && video.playbackUrl && video.downloadUrl)
  assert.match(video.fileKey, /^[a-f0-9]{64}$/)
  assert.equal(preview.duration, 120)
  assert.equal(preview.preview, true)
  assert.ok(preview.playbackUrl)
  assert.equal(preview.downloadUrl, undefined)
  await (await resolveShare(url)).json()
  assert.equal(count(), 1)
  const fresh = await fetch(appUrl + '/api/terabox/resolve', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, refresh: true }),
  })
  const { files: [renewed] } = await fresh.json()
  assert.equal(count(), 2)
  assert.equal(renewed.fileKey, video.fileKey)
  assert.notEqual(renewed.streamUrl, video.streamUrl)
})

test('password-protected share returns 401 and unlocks nested folder files with password', async () => {
  const locked = await resolveShare(lockedShare)
  assert.equal(locked.status, 401)
  const errBody = await locked.json()
  assert.equal(errBody.data?.needsPassword, true)

  const unlocked = await resolveShare(lockedShare, 'a1b2')
  assert.equal(unlocked.status, 200)
  const { files } = await unlocked.json()
  assert.equal(files.length, 1)
  assert.equal(files[0].filename, 'secret.mp4')
  assert.equal(files[0].path, '/folder/secret.mp4')
})

test('custom Cloudflare worker resolves previews safely while blocking inline SVG', async () => {
  const result = await resolveShare(workerShare)
  assert.equal(result.status, 200)
  const { files } = await result.json()
  assert.deepEqual(files.map(f => ({ filename: f.filename, category: f.category, source: f.source })), [
    { filename: 'poster.png', category: 'image', source: 'cf-worker' },
    { filename: 'manual.pdf', category: 'pdf', source: 'cf-worker' },
    { filename: 'vector.svg', category: 'image', source: 'cf-worker' },
  ])

  const [png, pdf, svg] = files
  assert.ok(png.previewUrl)
  assert.ok(pdf.previewUrl)
  assert.equal(svg.previewUrl, undefined)

  const pngPreview = await fetch(mediaLink(png.previewUrl, 'segment'))
  assert.equal(pngPreview.status, 200)
  assert.equal(pngPreview.headers.get('content-type'), 'image/png')

  const pdfPreview = await fetch(mediaLink(pdf.previewUrl, 'segment'))
  assert.equal(pdfPreview.status, 200)
  assert.equal(pdfPreview.headers.get('content-type'), 'application/pdf')
  assert.equal(pdfPreview.headers.get('content-disposition'), 'inline')
  assert.match(pdfPreview.headers.get('content-security-policy'), /frame-ancestors 'self'/)

  const svgDownload = await fetch(mediaLink(svg.downloadUrl, 'segment'))
  assert.equal(svgDownload.status, 200)
  assert.equal(svgDownload.headers.get('content-type'), 'application/octet-stream')
  assert.match(svgDownload.headers.get('content-disposition'), /^attachment;.*vector\.svg/)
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

test('direct sessions unlock nested videos without caching the code or sharing cookies with the CDN', async () => {
  const url = 'https://dubox.com/s/1session'
  const previous = calls.length
  assert.equal((await resolveShare(url)).status, 401)
  assert.equal((await resolveShare(url, 'wrong')).status, 401)
  const response = await resolveShare(url + '?pwd=a1b2')
  assert.equal(response.status, 200)
  const { files: [video] } = await response.json()
  assert.equal(video.source, 'direct-cookie')
  assert.equal(video.path, '/nested/protected.mp4')
  assert.deepEqual(video.qualities.map(q => q.label), ['1080p', '720p', '480p', '360p'])
  assert.equal(video.streamUrl, video.qualities[1].streamUrl)
  assert.doesNotMatch(JSON.stringify(video), /ndus|abc123|approved|a1b2|teraboxcdn/)
  const playlist = await fetch(mediaLink(video.streamUrl, 'm3u8'))
  const part = (await playlist.text()).split('\n').find(line => line.startsWith('/api/'))
  assert.equal(await (await fetch(mediaLink(part, 'segment'))).text(), 'part')
  assert.equal((await resolveShare(url)).status, 401)
  assert.equal(calls.length, previous)
})

test('Worker media stays authenticated across playlist children and drops credentials at CDN redirects', async () => {
  const response = await resolveShare('https://dubox.com/s/1workerMedia')
  const { files: [video] } = await response.json()
  assert.doesNotMatch(JSON.stringify(video), /opaque-ticket|teraboxcdn|1024terabox|local-fixture/)
  assert.equal(video.qualities.length, 2)
  assert.notEqual(video.playbackUrl, video.downloadUrl)
  const playlist = await fetch(mediaLink(video.streamUrl, 'm3u8'))
  assert.equal(playlist.status, 200)
  const part = (await playlist.text()).split('\n').find(line => line.startsWith('/api/'))
  assert.equal(await (await fetch(mediaLink(part, 'segment'))).text(), 'part')
  const thumbnail = await fetch(mediaLink(video.thumbnail, 'segment'))
  assert.equal(thumbnail.headers.get('content-type'), 'image/png')
  const direct = mediaLink(video.playbackUrl, 'segment')
  const bytes = await fetch(direct, { headers: { Range: 'bytes=0-3' } })
  assert.equal(bytes.status, 206)
  assert.equal(bytes.headers.has('content-disposition'), false)
  assert.equal((await fetch(direct, { headers: { Range: 'bytes=0-5,6-7' } })).status, 416)
})

test('malformed codes and batch submissions are rejected before contacting providers', async () => {
  const previous = calls.length
  for (const code of ['invalid!', 1234, '01234567890123456']) {
    assert.equal((await resolveShare(lockedShare, code)).status, 400)
  }
  const result = await fetch(appUrl + '/api/download/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: lockedShare + '?pwd=a1b2' }),
  })
  assert.equal(result.status, 400)
  assert.equal(calls.length, previous)
})

test('default provider settings never forward submitted codes to public fallbacks', async () => {
  const origin = await startServer({
    TERABOX_WORKER_URL: '', TERABOX_COOKIE: '', TERABOX_ALLOW_HNN_PASSWORD: 'false',
  })
  const previous = calls.length
  const response = await resolveShare(lockedShare + '?pwd=a1b2', undefined, origin)
  assert.equal(response.status, 503)
  assert.doesNotMatch(await response.text(), /a1b2/)
  assert.equal(calls.length, previous)
})

test('105 alone falls through to official metadata without cookies, invented streams or a code prompt', async () => {
  const origin = await startServer({ TERABOX_WORKER_URL: '', TERABOX_PUBLIC_PROVIDERS: 'false' })
  const previous = calls.length
  for (const url of ['https://1024terabox.com/s/1publicOnly', 'https://www.1024tera.com/sharing/link?surl=publicOnly']) {
    const response = await resolveShare(url, undefined, origin)
    assert.equal(response.status, 200)
    const { files } = await response.json()
    assert.deepEqual(files, [{
      filename: 'preview.mkv', size: 1234, source: 'public-page', category: 'video', isVideo: true,
    }])
  }
  const wrongPage = await resolveShare('https://dubox.com/s/1different', undefined, origin)
  assert.equal(wrongPage.status, 502)
  assert.equal(calls.length, previous)
})

test('the public recovery lookup excludes passcodes, configured sessions and other providers', async () => {
  const origin = await startServer({ TERABOX_COOKIE: 'ndus=fixture' })
  const previous = calls.length
  const url = 'https://1024terabox.com/s/1publicOnly'
  const resolve = overrides => fetch(origin + '/api/terabox/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, officialOnly: true, ...overrides }),
  })
  for (const invalid of [{ password: 'abc2' }, { url: url + '?pwd=abc2' }, { officialOnly: 'true' }]) {
    assert.equal((await resolve(invalid)).status, 400)
  }
  const response = await resolve({})
  const { files } = await response.json()
  assert.equal(response.status, 200)
  assert.equal(files[0].source, 'public-page')
  assert.equal(files[0].streamUrl, undefined)
  assert.equal(calls.length, previous)
})

test('published MP4 copies support seeking and never use a provider or expose a local path', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'terabox-public-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const origin = await startServer({
    TERABOX_PUBLIC_VIDEO_DIR: dir, TERABOX_COOKIE: '', TERABOX_WORKER_URL: '', TERABOX_PUBLIC_PROVIDERS: 'false',
  })
  const path = join(dir, '1Local.mp4')
  const url = 'https://1024terabox.com/s/1Local'
  await writeFile(path, '0123456789')
  const before = calls.length
  const { files: [file] } = await (await resolveShare(url, undefined, origin)).json()
  assert.equal(file.source, 'public-copy')
  assert.equal(file.size, 10)
  assert.ok(!JSON.stringify(file).includes(dir))
  const raw = await fetch(origin + file.downloadUrl)
  assert.match(raw.headers.get('content-disposition'), /attachment/)
  assert.equal(await raw.text(), '0123456789')
  for (const [range, expected] of [['bytes=2-5', '2345'], ['bytes=8-', '89'], ['bytes=-3', '789'], ['bytes=8-33', '89']]) {
    const part = await fetch(origin + file.playbackUrl, { headers: { range } })
    assert.equal(part.status, 206)
    assert.equal(part.headers.get('content-type'), 'video/mp4')
    assert.equal(await part.text(), expected)
  }
  const past = await fetch(origin + file.playbackUrl, { headers: { range: 'bytes=10-' } })
  assert.equal(past.status, 416)
  assert.equal(past.headers.get('content-range'), 'bytes */10')
  assert.equal((await resolveShare(url, 'test', origin)).status, 503)
  assert.equal(calls.length, before)
  await writeFile(path, 'changed')
  assert.equal((await fetch(origin + file.playbackUrl)).status, 404)
  await symlink(path, join(dir, '1Alias.mp4'))
  assert.equal((await resolveShare('https://terabox.com/s/1Alias', undefined, origin)).status, 502)
})
