import { execFileSync } from 'node:child_process'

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

globalThis.fetch = async (input, options) => {
  const request = new Request(input, options)
  const url = new URL(request.url)
  if (url.hostname === '127.0.0.1') return originalFetch(request)
  if (url.origin === host) {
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
