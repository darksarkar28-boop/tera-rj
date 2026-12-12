import {
  cookiePool, PasswordRequired, readProviderBody, resolveSession, TERABOX_SESSION_ORIGIN,
} from '../server/lib/teraboxSession.ts'
import { parseTeraboxShare, TERABOX_CODE } from '../utils/teraboxShare.ts'

function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
}

// Keep session credentials inside the Worker.
async function ticketKey(secret) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

async function sealSession(cookie, secret) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = JSON.stringify({ cookie, expires: Date.now() + 35 * 60_000 })
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await ticketKey(secret), new TextEncoder().encode(data))
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(cipher)))
}

async function serveMedia({ mediaUrl, mediaTicket, range }, secret) {
  const url = new URL(mediaUrl)
  if (url.origin !== TERABOX_SESSION_ORIGIN || url.username || url.password || url.protocol !== 'https:') {
    return json({ error: 'Unsupported media target' }, 400)
  }
  const bytes = Uint8Array.from(atob(mediaTicket), c => c.charCodeAt(0))
  const data = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.slice(0, 12) }, await ticketKey(secret), bytes.slice(12),
  )
  const { cookie, expires } = JSON.parse(new TextDecoder().decode(data))
  if (Date.now() >= expires) return json({ error: 'Expired session' }, 410)
  const headers = { Cookie: cookie, Referer: TERABOX_SESSION_ORIGIN + '/', 'User-Agent': 'Mozilla/5.0', 'Accept-Encoding': 'identity' }
  if (range) headers.Range = range
  const upstream = await fetch(url, { headers, redirect: 'manual' })
  const out = new Headers({ 'Cache-Control': 'no-store' })
  for (const name of ['location', 'content-type', 'content-range', 'accept-ranges', 'content-length', 'content-encoding']) {
    const value = upstream.headers.get(name)
    if (value) out.set(name, value)
  }
  return new Response(upstream.body, { status: upstream.status, headers: out })
}

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
    if (!env.TERABOX_WORKER_TOKEN || request.headers.get('authorization') !== 'Bearer ' + env.TERABOX_WORKER_TOKEN) {
      return json({ error: 'Unauthorized' }, 401)
    }
    const pool = cookiePool(env.TERABOX_COOKIE)
    if (!pool.length) return json({ error: 'No sessions configured' }, 503)
    let body
    try {
      body = JSON.parse(await readProviderBody(request, 32 * 1024))
      if (!body || typeof body !== 'object') throw new Error()
    } catch {
      return json({ error: 'Invalid request' }, 400)
    }
    if (body.mediaTicket) {
      try {
        return await serveMedia(body, env.TERABOX_COOKIE)
      } catch {
        return json({ error: 'Media unavailable' }, 502)
      }
    }

    const share = parseTeraboxShare(body.url)
    const password = body.password || share?.password || ''
    if (!share || (body.surl && body.surl !== share.surl)
      || typeof password !== 'string' || (password && !TERABOX_CODE.test(password))) {
      return json({ error: 'Invalid share' }, 400)
    }
    const deadline = AbortSignal.timeout(30_000)
    for (const cookie of pool) {
      if (deadline.aborted) break
      try {
        const session = await resolveSession(share.surl, password, cookie, deadline)
        if (session.files.length) {
          const mediaTicket = await sealSession(session.cookie, env.TERABOX_COOKIE)
          return json({ files: session.files, mediaTicket })
        }
      } catch (error) {
        if (error instanceof PasswordRequired) return json({ needsPassword: true })
      }
    }
    return json({ files: [] })
  },
}
