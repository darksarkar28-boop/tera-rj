import assert from 'node:assert/strict'
import { test } from 'node:test'
import worker from '../cloudflare-worker/terabox-worker.js'
import { TERABOX_SESSION_ORIGIN } from '../server/lib/teraboxSession.ts'

const env = { TERABOX_WORKER_TOKEN: 'test-only-token', TERABOX_COOKIE: 'expired,ndus=fixture; BDCLND=old' }
const share = { url: 'https://www.1024terabox.com/s/1Example', password: '1234' }

function call(body, token = env.TERABOX_WORKER_TOKEN) {
  const request = new Request('https://example.workers.dev/', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  })
  return worker.fetch(request, env)
}

test('private Worker authenticates before contacting TeraBox and validates share identifiers', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected provider call') })
  assert.equal((await call(share, 'invalid')).status, 401)
  assert.equal((await call({ ...share, surl: 'another' })).status, 400)
  assert.equal((await call({ url: 'https://example.org/s/1Example' })).status, 400)
  assert.equal(fetch.mock.callCount(), 0)
})

test('Worker handles cookie rotation, verification, nested folders, and server-only media tickets', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const cookie = request.headers.get('cookie')
    calls.push([url.pathname, cookie, init.redirect])
    if (cookie === 'ndus=expired') return new Response('', { status: 403 })
    if (url.pathname === '/sharing/link') return new Response('jsToken="AAA222"')
    if (url.pathname === '/share/verify') {
      if (await request.text() !== 'pwd=1234') return Response.json({ errno: -9 })
      return Response.json({ errno: 0 }, { headers: { 'set-cookie': 'BDCLND=verified; Path=/' } })
    }
    if (cookie !== 'ndus=fixture; BDCLND=verified') return Response.json({ errno: -9 })
    if (url.pathname === '/share/list') {
      const folder = { isdir: 1, path: '/season' }
      if (url.searchParams.get('dir') === '/season') {
        return Response.json({ errno: 0, list: [folder, { server_filename: 'clip.mp4', fs_id: 50 }] })
      }
      return Response.json({ errno: 0, share_id: '10', uk: '20', list: [folder] })
    }
    return new Response('#EXTM3U', { headers: { 'set-cookie': 'private=value' } })
  })

  assert.deepEqual(await (await call({ ...share, password: 'wrong' })).json(), { needsPassword: true })
  const response = await call(share)
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.doesNotMatch(JSON.stringify(body), /ndus|BDCLND|verified|fixture/)
  assert.equal(body.files.length, 1)
  assert.ok(calls.every(([, cookie, redirect]) => !cookie.includes('BDCLND=old') && redirect === 'manual'))
  assert.deepEqual(body.files[0].qualities.map(q => q.label), ['1080p', '720p', '480p', '360p'])
  const { mediaTicket } = body
  const mediaUrl = body.files[0].stream_url
  assert.equal(new URL(mediaUrl).origin, TERABOX_SESSION_ORIGIN)
  assert.match(mediaUrl, /type=M3U8_AUTO_720/)
  const playlist = await call({ mediaUrl, mediaTicket })
  assert.equal(await playlist.text(), '#EXTM3U')
  assert.equal(playlist.headers.has('set-cookie'), false)
  assert.deepEqual(calls.at(-1), ['/share/streaming', 'ndus=fixture; BDCLND=verified', 'manual'])
  const count = calls.length
  assert.equal((await call({ mediaTicket, mediaUrl: 'https://teraboxcdn.com/file' })).status, 400)
  assert.equal((await call({ mediaTicket: 'invalid', mediaUrl })).status, 502)
  assert.equal(calls.length, count)
})
