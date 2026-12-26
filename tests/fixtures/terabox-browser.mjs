import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const video = execFileSync('ffmpeg', [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=15',
  '-f', 'lavfi', '-i', 'sine=frequency=400', '-t', '5', '-c:v', 'libx264',
  '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '15', '-c:a', 'aac', '-f', 'mpegts', 'pipe:1',
])
const mp4 = execFileSync('ffmpeg', [
  '-loglevel', 'error', '-i', 'pipe:0', '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', 'empty_moov+frag_keyframe', '-f', 'mp4', 'pipe:1',
], { input: video })
const host = 'https://www.1024terabox.com'
const cdn = 'https://teraboxcdn.com'
const originalFetch = globalThis.fetch

function makeVideo() {
  const dir = mkdtempSync(join(tmpdir(), 'terabox-vod-'))
  try {
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:size=96x64:rate=2',
      '-t', '7200', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '20', '-pix_fmt', 'yuv420p',
      '-f', 'hls', '-hls_time', '10', '-hls_list_size', '0', '-hls_segment_filename', 'clip%d.ts', 'index.m3u8',
    ], { cwd: dir })
    const segments = Array.from({ length: 720 }, (_, i) => readFileSync(join(dir, 'clip' + i + '.ts')))
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-i', 'pipe:0', '-c', 'copy', '-movflags', '+faststart', 'direct.mp4',
    ], { cwd: dir, input: Buffer.concat(segments.slice(0, 6)) })
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=2',
      '-f', 'lavfi', '-i', 'sine=frequency=400:sample_rate=16000', '-t', '224',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '2', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0', '-hls_segment_filename', 'av%d.ts', 'av.m3u8',
    ], { cwd: dir })
    const av = Array.from({ length: 224 }, (_, i) => readFileSync(join(dir, 'av' + i + '.ts')))
    return { segments, av, direct: readFileSync(join(dir, 'direct.mp4')) }
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}

function makeRenditions() {
  const dir = mkdtempSync(join(tmpdir(), 'terabox-tracks-'))
  try {
    const args = ['-f', 'hls', '-hls_time', '2', '-hls_list_size', '0']
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=15',
      '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '12', '-c:v', 'libx264', '-g', '30',
      '-preset', 'ultrafast', '-c:a', 'aac', ...args, 'combined.m3u8',
    ], { cwd: dir })
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-i', 'combined.m3u8',
      '-map', '0:v', '-c', 'copy', ...args, 'picture.m3u8',
      '-map', '0:a', '-c', 'copy', ...args, 'sound.m3u8',
      '-map', '0', '-c', 'copy', '-bsf:a', 'aac_adtstoasc', ...args, '-hls_segment_type', 'fmp4', 'fragmented.m3u8',
    ], { cwd: dir })
    const files = new Map(readdirSync(dir).map(name => [name, readFileSync(join(dir, name))]))
    files.set('split.m3u8', [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="sound.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=400000,AUDIO="a",CODECS="avc1.42c00a,mp4a.40.2"',
      'picture.m3u8',
    ].join('\n'))
    return files
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}

let renditions
// Do not generate 720 media segments synchronously while the player waits for its first frame.
let clips = process.env.TERABOX_PREPARE_LONG_FIXTURE === '1' ? makeVideo() : undefined
function playlist(length, name = 'clip', seconds = 10) {
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:' + seconds]
  for (let i = 0; i < length; i++) lines.push('#EXTINF:' + seconds + ',', cdn + '/' + name + i + '.ts')
  return new Response([...lines, '#EXT-X-ENDLIST'].join('\n'))
}

globalThis.fetch = async (input, options) => {
  const request = new Request(input, options)
  const url = new URL(request.url)
  if (url.hostname === '127.0.0.1') return originalFetch(request)
  if (process.env.TERABOX_PUBLIC_VIDEO_DIR) throw new Error('Hosted copy must work offline')
  if (url.hostname === 'www.1024tera.com' && url.pathname === '/sharing/link') {
    if (request.headers.has('cookie') || options?.credentials !== 'omit') throw new Error('Unexpected session')
    const surl = url.searchParams.get('surl')
    const item = { server_filename: '1' + surl + '.mp4', fs_id: '33', size: 900_000_000 }
    const fileInfo = { ...item, fs_id: surl === 'Public' ? '33' : '44', dlink: cdn + '/direct.mp4' }
    const share = { shareInfo: { surl, errno: 0, fileInfo }, initialFiles: [item] }
    return new Response('<script>window.__INITIAL_STATE__ = ' + JSON.stringify({ pinia: { share } }) + ';</script>')
  }
  if (url.hostname === 'terabox.hnn.workers.dev' && url.pathname === '/api/get-info') {
    const key = url.searchParams.get('shorturl')
    const file = { filename: key + '.mp4', duration: 7200, size: 900_000_000, stream_url: cdn + '/preview.m3u8' }
    if (key === '1Long') file.qualities = [
      { label: '720p', url: file.stream_url },
      { label: '480p', url: cdn + '/long.m3u8' },
    ]
    if (key === '1Public') file.duration = 60
    if (['1Split', '1Fragmented', '1Combined'].includes(key)) {
      file.stream_url = cdn + '/tracks/' + key.slice(1).toLowerCase() + '.m3u8'
      file.duration = 12
    }
    if (key === '1Short') file.duration = 30
    if (key === '1Unknown') delete file.duration
    if (key === '1Export') {
      file.duration = 224
      file.stream_url = cdn + '/av.m3u8'
    }
    if (key === '1Original') {
      delete file.duration
      file.download_link = cdn + '/direct.mp4'
    }
    return Response.json({ ok: true, list: [file] })
  }
  if (url.origin === host) {
    if (url.pathname === '/sharing/link' && ['Long', 'Preview', 'Short', 'Original', 'Export', 'Unknown', 'Public', 'Split', 'Fragmented', 'Combined'].includes(url.searchParams.get('surl'))) {
      return new Response('')
    }
    if (url.pathname === '/sharing/link') return new Response('jsToken="AC12"')
    if (url.pathname === '/share/verify') {
      return Response.json(await request.text() === 'pwd=abc2' ? { errno: 0, randsk: 'test' } : { errno: -9 })
    }
    const verified = request.headers.get('cookie')?.includes('BDCLND=test')
    if (url.pathname === '/share/list') {
      if (url.searchParams.get('shorturl') === '1Other') {
        if (verified) return Response.json({ errno: -9 })
        return Response.json({ errno: 0, list: [{ server_filename: 'public.txt', dlink: cdn + '/one' }] })
      }
      if (!verified) return Response.json({ errno: -9 })
      return Response.json({ errno: 0, share_id: 1, uk: 2, list: [
        { server_filename: 'lesson.mp4', fs_id: 1, size: mp4.length, dlink: cdn + '/lesson.mp4' },
        { server_filename: 'a.txt', path: '/notes/a.txt', size: 3, dlink: cdn + '/one' },
        { server_filename: 'a.txt', path: '../notes/a.txt', size: 3, dlink: cdn + '/two' },
        { server_filename: 'stream.mp4', fs_id: 2 },
        { server_filename: 'photo.png', dlink: cdn + '/photo.png' },
      ] })
    }
    if (verified && url.pathname === '/share/streaming') {
      if (url.searchParams.get('type') === 'M3U8_AUTO_1080') return new Response('unavailable')
      return new Response(['#EXTM3U', '#EXT-X-TARGETDURATION:5', '#EXTINF:5,', cdn + '/part.ts', '#EXT-X-ENDLIST'].join('\n'))
    }
  }
  if (url.origin === cdn && !request.headers.has('cookie')) {
    if (url.pathname.startsWith('/tracks/')) {
      renditions ??= makeRenditions()
      const part = renditions.get(url.pathname.split('/').at(-1))
      if (!part) return new Response(null, { status: 404 })
      return new Response(part)
    }
    if (url.pathname === '/preview.m3u8') return playlist(3)
    if (url.pathname === '/long.m3u8') return playlist(720)
    if (url.pathname === '/av.m3u8') return playlist(224, 'av', 1)
    if (/^\/av\d+\.ts$/.test(url.pathname)) {
      clips ??= makeVideo()
      return new Response(clips.av[Number(url.pathname.slice(3, -3))], { headers: { 'Content-Type': 'video/mp2t' } })
    }
    if (/^\/clip\d+\.ts$/.test(url.pathname)) {
      clips ??= makeVideo()
      return new Response(clips.segments[Number(url.pathname.slice(5, -3))], { headers: { 'Content-Type': 'video/mp2t' } })
    }
    if (url.pathname === '/direct.mp4') {
      clips ??= makeVideo()
      return new Response(clips.direct, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(clips.direct.length) } })
    }
    if (url.pathname === '/part.ts') return new Response(video, { headers: { 'Content-Type': 'video/mp2t' } })
    if (url.pathname === '/lesson.mp4') return new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } })
    if (url.pathname === '/photo.png') {
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
      return new Response(png, { headers: { 'Content-Type': 'image/png' } })
    }
    return new Response(url.pathname.slice(1))
  }
  throw new Error('Unexpected fixture request')
}
