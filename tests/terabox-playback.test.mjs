import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { downloadTeraboxHls, MAX_DOWNLOAD_BYTES, readTeraboxDownload, saveTeraboxStream } from '../utils/teraboxHls.ts'
import {
  isShorterThanSource, matchingVideo, renewedStream, streamOptions,
} from '../utils/teraboxPlayback.ts'

globalThis.window = { location: { origin: 'https://player.example' } }
const signal = new AbortController().signal
const link = (kind, id) => '/api/terabox/' + kind + '?id=' + id.padEnd(32, '_')
const playlist = link('m3u8', 'old')
const renewed = link('m3u8', 'new')
const segment = (n, version = 'a') => link('segment', version + String(n).padStart(3, '0'))

function vod(count, version = 'a', duration = 1) {
  const lines = ['#EXTM3U']
  for (let i = 0; i < count; i++) lines.push('#EXTINF:' + duration + ',', segment(i, version))
  return new Response([...lines, '#EXT-X-ENDLIST'].join('\n'))
}

function packet(n) {
  const bytes = new Uint8Array(188)
  bytes.set([0x47, n])
  return new Response(bytes)
}

test('renewal matches a single video, retains quality and rejects ambiguous replacements', () => {
  const file = { filename: 'clip.mp4', path: '/a', size: 42, fileKey: 'stable', isVideo: true,
    streamUrl: playlist, playbackUrl: 'direct', qualities: [{ label: '720p', streamUrl: playlist }] }
  const fresh = { ...file, streamUrl: renewed, qualities: [{ label: '720p', streamUrl: renewed }] }
  const moved = { ...file, path: '/b' }
  assert.equal(matchingVideo(file, [moved, fresh]), fresh)
  assert.equal(matchingVideo(file, [file, fresh]), undefined)
  for (const changed of [moved, { ...fresh, fileKey: 'changed' }, { ...fresh, size: 40 }, { ...fresh, isVideo: false }]) {
    assert.equal(matchingVideo(file, [changed]), undefined)
  }
  assert.equal(renewedStream(file, playlist, fresh), renewed)
  assert.equal(renewedStream(file, playlist, { ...fresh, qualities: [] }), undefined)
  assert.equal(renewedStream(file, '', fresh), '')
  assert.deepEqual(streamOptions(file), [playlist, ''])
  assert.equal(isShorterThanSource(30, 7200), true)
  assert.equal(isShorterThanSource(29.8, 30), false)
  assert.equal(isShorterThanSource(30), false)
})

test('a truncated playlist fails before any segment fetch and an incomplete body fails before packaging', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => vod(3, 'a', 10))
  await assert.rejects(downloadTeraboxHls(playlist, signal, () => {}, 7200), /duration/)
  assert.equal(mock.mock.callCount(), 1)
  const body = new Response('abc', { headers: { 'content-length': '9' } })
  await assert.rejects(readTeraboxDownload(body, { remaining: 100 }, signal), /interrupted/)
})

test('all 224 segments arrive in order with at most five simultaneous requests', async t => {
  const urls = Array.from({ length: 224 }, (_, i) => segment(i))
  const updates = []
  let active = 0
  let peak = 0
  t.mock.method(globalThis, 'fetch', async path => {
    if (path === playlist) return vod(urls.length)
    const index = urls.indexOf(path)
    peak = Math.max(peak, ++active)
    await setImmediate()
    if (index % 2 === 0) await setImmediate()
    active--
    return packet(index)
  })
  const data = await downloadTeraboxHls(playlist, signal, (done, total) => updates.push([done, total]), 224)
  assert.equal(peak, 5)
  assert.deepEqual(updates[111], [111, 224])
  assert.deepEqual(updates.at(-1), [224, 224])
  const bytes = new Uint8Array(await data.arrayBuffer())
  assert.equal(bytes.length, 224 * 188)
  for (let i = 0; i < 224; i++) assert.equal(bytes[i * 188 + 1], i)
})

function disk() {
  const state = { writes: [], closed: false, aborted: false }
  const writer = {
    async write(bytes) { state.writes.push(bytes[1]) },
    async close() { state.closed = true },
    async abort() { state.aborted = true },
  }
  const options = {
    writer, source: playlist, signal, duration: 3, progress() {},
    renew: async () => renewed, waitForResume: async () => {},
  }
  return { options, state }
}

test('disk resume verifies the previous segment and skips already written data', async t => {
  const { options, state } = disk()
  const requests = []
  let pauses = 0
  t.mock.method(globalThis, 'fetch', async path => {
    requests.push(path)
    if (path === playlist) return vod(3)
    if (path === renewed) return vod(3, 'b')
    if (path === segment(1)) throw new TypeError('offline')
    return packet([0, 1, 2].find(i => path === segment(i) || path === segment(i, 'b')))
  })
  options.waitForResume = async offline => { if (offline) pauses++ }
  await saveTeraboxStream(options)
  assert.equal(pauses, 1)
  assert.deepEqual(requests, [playlist, segment(0), segment(1), renewed, segment(0, 'b'), segment(1, 'b'), segment(2, 'b')])
  assert.deepEqual(state, { writes: [0, 1, 2], closed: true, aborted: false })
})

test('changed media and cancellation discard partial disk writes', async t => {
  let changedLayout = false
  t.mock.method(globalThis, 'fetch', async path => {
    if (path === playlist) return vod(3)
    if (path === renewed) return vod(3, 'b', changedLayout ? 2 : 1)
    if (path === segment(1)) return new Response('', { status: 404 })
    return packet(path === segment(0) ? 0 : 9)
  })
  for (const mode of ['contents', 'layout', 'cancel']) {
    changedLayout = mode === 'layout'
    const { options, state } = disk()
    const controller = new AbortController()
    options.signal = controller.signal
    options.progress = done => { if (done === 1 && mode === 'cancel') controller.abort() }
    await assert.rejects(saveTeraboxStream(options), mode === 'cancel' ? { name: 'AbortError' } : /changed/)
    assert.deepEqual(state, { writes: [0], closed: false, aborted: true })
  }
})

test('large disk saves write one segment at a time beyond the in-memory budget', async t => {
  const { options, state } = disk()
  const chunk = new Uint8Array(188 * 5578)
  for (let i = 0; i < chunk.length; i += 188) chunk[i] = 0x47
  const count = Math.ceil(MAX_DOWNLOAD_BYTES / chunk.length) + 1
  let written = 0
  let requested = 0
  t.mock.method(globalThis, 'fetch', async path => {
    if (path === playlist) return vod(count)
    assert.equal(written, requested * chunk.length)
    requested++
    return new Response(chunk)
  })
  options.writer.write = async bytes => { written += bytes.byteLength }
  await saveTeraboxStream(options)
  assert.ok(written > MAX_DOWNLOAD_BYTES)
  assert.equal(written, count * chunk.length)
  assert.equal(state.closed, true)
})
