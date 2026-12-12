import assert from 'node:assert/strict'
import { test } from 'node:test'
import JSZip from 'jszip'
import { parseTeraboxShare } from '../utils/teraboxShare.ts'
import {
  downloadTeraboxHls, downloadTeraboxMp4, readTeraboxDownload, teraboxMediaUrl,
} from '../utils/teraboxHls.ts'
import { packageTeraboxZip, safeZipEntryPath } from '../utils/teraboxZip.ts'

const link = (kind, id) => '/api/terabox/' + kind + '?id=' + id.repeat(32)
const master = link('m3u8', 'A')
const variant = link('m3u8', 'B')
const first = link('segment', 'C')
const second = link('segment', 'D')
const signal = new AbortController().signal
globalThis.window = { location: { origin: 'https://player.example' } }

test('saved links retain only the share identifier', () => {
  for (const key of ['pwd', 'PASSWORD', 'Passcode', 'share_pwd', 'access_code']) {
    const url = 'http://dubox.com/sharing/link?surl=1Example&' + key + '=abc2&token=private#more'
    assert.deepEqual(parseTeraboxShare(url), {
      url: 'https://dubox.com/sharing/link?surl=1Example', password: 'abc2', surl: 'Example',
    })
  }
  for (const url of ['https://terabox.com/s/1a?pwd=abc&pwd=def', 'https://terabox.com/share/init?surl=1x&surl=1y',
    'https://fake-terabox.com/s/1x', 'https://terabox.com/s/1x?pwd=%20', 'https://terabox.com/s/1x?pwd=abcdefghi12345678']) {
    assert.equal(parseTeraboxShare(url), null)
  }
})

test('browser uses only opaque same-origin media handles', () => {
  assert.equal(teraboxMediaUrl(master), master)
  for (const url of ['//example.org' + master, '/api/terabox/m3u8?url=other', '/api/proxy', master + '&url=other']) {
    assert.throws(() => teraboxMediaUrl(url), /invalid media link/)
  }
})

test('parallel HLS segments keep playlist order and fall back to TS when MP4 is unavailable', async t => {
  const progress = []
  const stages = []
  t.mock.method(globalThis, 'fetch', async path => {
    if (path === master) return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n' + variant)
    if (path === variant) return new Response(['#EXTM3U', first, second, '#EXT-X-ENDLIST'].join('\n'))
    if (path === first) await new Promise(resolve => setTimeout(resolve, 20))
    const buffer = new Uint8Array(188)
    buffer[0] = 0x47
    buffer[1] = path === first ? 1 : 2
    return new Response(buffer)
  })
  const result = await downloadTeraboxMp4(master, signal, (n, total) => progress.push([n, total]), stage => stages.push(stage))
  assert.equal(result.extension, '.ts')
  const data = new Uint8Array(await result.blob.arrayBuffer())
  assert.deepEqual([data[1], data[189]], [1, 2])
  assert.deepEqual(progress, [[0, 2], [1, 2], [2, 2]])
  assert.equal(stages[0], 'playlist')
  assert.equal(stages.at(-1), 'packaging')
})

test('encrypted, split-audio, incomplete, external and aborted exports fail safely', async t => {
  let playlist
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response('#EXTM3U\n' + playlist))
  for (playlist of [
    '#EXT-X-KEY:METHOD=AES-128\n' + first + '\n#EXT-X-ENDLIST',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="separate"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\n' + variant,
    first, 'https://untrusted.example/segment.ts\n#EXT-X-ENDLIST',
  ]) {
    await assert.rejects(downloadTeraboxHls(master, signal, () => {}))
  }
  await assert.rejects(downloadTeraboxHls(master, AbortSignal.abort(), () => {}), { name: 'AbortError' })
  assert.equal(mock.mock.callCount(), 4)
})

test('ZIP and HLS stop at the byte budget even when length is unknown', async () => {
  const budget = { remaining: 6 }
  const first = await readTeraboxDownload(new Response('abcd'), budget, signal)
  assert.equal(first.byteLength, 4)
  let canceled = false
  const oversized = new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(3)) },
    cancel() { canceled = true },
  }))
  await assert.rejects(readTeraboxDownload(oversized, budget, signal), /512 MiB/)
  assert.equal(canceled, true)
  await assert.rejects(readTeraboxDownload(new Response('a', { headers: { 'content-length': '99' } }), budget, signal), /512 MiB/)
  await assert.rejects(readTeraboxDownload(new Response('a', { status: 206 }), budget, signal), /unavailable/)
})

test('ZIP paths stay relative, preserve folders and avoid duplicate names', async () => {
  const zip = new JSZip()
  const used = new Set()
  for (const path of ['../folder.v2/a.txt', '\\folder.v2\\A.txt', '/folder.v2/../CON', '..']) {
    zip.file(safeZipEntryPath({ path, filename: path }, used), 'data')
  }
  const blob = await packageTeraboxZip(zip, signal)
  const result = await JSZip.loadAsync(await blob.arrayBuffer())
  assert.deepEqual(Object.keys(result.files).filter(name => !result.files[name].dir),
    ['folder.v2/a.txt', 'folder.v2/A (2).txt', 'folder.v2/_CON', 'terabox-file'])
  const controller = new AbortController()
  const job = packageTeraboxZip(zip, controller.signal)
  controller.abort()
  await assert.rejects(job, { name: 'AbortError' })
})
