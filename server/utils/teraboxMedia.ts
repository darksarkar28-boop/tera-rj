import { randomBytes } from 'node:crypto'
import { TERABOX_MEDIA_LIFETIME } from '~/utils/teraboxPlayback'
import { isTrustedTeraboxUrl } from './teraboxHosts'
import { TERABOX_SESSION_ORIGIN } from '../lib/teraboxSession'
import { workerRequest } from '../lib/teraboxWorker'
import type { PublicVideoCopy } from './teraboxPublicCopy'

type MediaKind = 'playlist' | 'segment'

interface MediaTarget {
  publicCopy?: PublicVideoCopy
  url: string
  kind: MediaKind
  cookie?: string
  mediaTicket?: string
  preview?: 'pdf' | 'image' | 'audio'
  filename?: string
  expiresAt: number
}

const mediaTargets = new Map<string, MediaTarget>()
const maxTargets = 32_000
const maxPlaylistBytes = 1024 * 1024

export function teraboxMediaUrl(
  url: string,
  kind: MediaKind,
  options: Partial<Omit<MediaTarget, 'url' | 'kind' | 'publicCopy'>> = {},
): string | undefined {
  if (!isTrustedTeraboxUrl(url)) return undefined
  return registerMedia({ ...options, url, kind, expiresAt: options.expiresAt ?? Date.now() + TERABOX_MEDIA_LIFETIME })
}

export function teraboxCopyUrl(publicCopy: PublicVideoCopy, filename?: string) {
  return registerMedia({ url: '', kind: 'segment', publicCopy, filename, expiresAt: Date.now() + TERABOX_MEDIA_LIFETIME })
}

function registerMedia(media: MediaTarget) {
  if (mediaTargets.size >= maxTargets) {
    const oldest = mediaTargets.keys().next().value
    if (oldest) mediaTargets.delete(oldest)
  }

  const id = randomBytes(24).toString('base64url')
  mediaTargets.set(id, media)
  return '/api/terabox/' + (media.kind === 'playlist' ? 'm3u8' : 'segment') + '?id=' + id
}

export function getTeraboxMedia(id: unknown, kind: MediaKind): MediaTarget {
  const media = typeof id === 'string' ? mediaTargets.get(id) : undefined
  if (!media || media.expiresAt <= Date.now() || media.kind !== kind) {
    if (media && typeof id === 'string' && media.expiresAt <= Date.now()) mediaTargets.delete(id)
    throw createError({ statusCode: 404, statusMessage: 'Media link is invalid or expired. Resolve the share again.' })
  }
  return media
}

export async function fetchTeraboxMedia(media: MediaTarget, range?: string) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  let url = media.url
  try {
    for (let redirects = 0; redirects <= 4; redirects++) {
      if (!isTrustedTeraboxUrl(url)) break

      const headers = new Headers({
        'Accept-Encoding': 'identity',
        Referer: TERABOX_SESSION_ORIGIN + '/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36',
      })
      if (range) headers.set('Range', range)
      if (media.cookie && new URL(url).origin === TERABOX_SESSION_ORIGIN) {
        headers.set('Cookie', media.cookie)
      }
      const worker = media.mediaTicket && new URL(url).origin === TERABOX_SESSION_ORIGIN
        ? workerRequest({ mediaUrl: url, mediaTicket: media.mediaTicket, range })
        : undefined
      const response = await fetch(worker?.url ?? url, {
        ...(worker?.options ?? { headers }), redirect: 'manual', signal: controller.signal,
      })
      if (response.status < 300 || response.status >= 400) return { response, url }

      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location) break
      url = new URL(location, url).href
    }
  } catch {
    // Report failures without upstream URLs.
  } finally {
    clearTimeout(timer)
  }
  throw createError({ statusCode: 502, statusMessage: 'TeraBox media is unavailable' })
}

export async function readTeraboxPlaylist(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) throw createError({ statusCode: 502, statusMessage: 'TeraBox returned an empty playlist' })

  const decoder = new TextDecoder()
  let total = 0
  let playlist = ''
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    void reader.cancel().catch(() => {})
  }, 15_000)
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxPlaylistBytes) {
        await reader.cancel()
        throw createError({ statusCode: 502, statusMessage: 'TeraBox playlist is too large' })
      }
      playlist += decoder.decode(value, { stream: true })
    }
  } finally {
    clearTimeout(timer)
    reader.releaseLock()
  }
  if (timedOut) throw createError({ statusCode: 504, statusMessage: 'TeraBox playlist timed out' })
  return playlist + decoder.decode()
}

export function rewriteTeraboxPlaylist(playlist: string, base: string, media: MediaTarget): string {
  const lines = playlist.trim().split(/\r?\n/)
  if (lines[0] !== '#EXTM3U') {
    throw createError({ statusCode: 502, statusMessage: 'TeraBox did not return an HLS playlist' })
  }

  const localUrls = new Map<string, string>()
  function proxied(uri: string, kind: MediaKind): string {
    let target: URL
    try {
      if (uri.includes('{$')) throw new Error('Unresolved HLS variable')
      target = new URL(uri, base)
    } catch {
      throw createError({ statusCode: 502, statusMessage: 'Unsupported TeraBox playlist URL' })
    }
    const mediaKind = /\.m3u8$/i.test(target.pathname) ? 'playlist' : kind
    const key = mediaKind + ':' + target.href
    const cached = localUrls.get(key)
    if (cached) return cached

    const localUrl = teraboxMediaUrl(target.href, mediaKind, { cookie: media.cookie, mediaTicket: media.mediaTicket, expiresAt: media.expiresAt })
    if (!localUrl) throw createError({ statusCode: 502, statusMessage: 'TeraBox playlist references an unsupported media host' })
    localUrls.set(key, localUrl)
    return localUrl
  }

  let variantNext = false
  return lines.map((line) => {
    const value = line.trim()
    if (!value) return line
    if (!value.startsWith('#')) {
      const localUrl = proxied(value, variantNext ? 'playlist' : 'segment')
      variantNext = false
      return localUrl
    }

    const tag = value.split(':', 1)[0]
    if (tag === '#EXT-X-STREAM-INF') variantNext = true
    if (tag === '#EXT-X-CONTENT-STEERING') return ''
    const playlists = ['#EXT-X-MEDIA', '#EXT-X-I-FRAME-STREAM-INF', '#EXT-X-RENDITION-REPORT', '#EXT-X-IMAGE-STREAM-INF']
    return value.replace(/([:,]\s*(?:[\w-]+-)?URI=)"([^"]+)"/gi, (_match, prefix, uri) =>
      prefix + '"' + proxied(uri, playlists.includes(tag) ? 'playlist' : 'segment') + '"',
    )
  }).join('\n')
}

export function teraboxContentDisposition(filename: string): string {
  const name = Buffer.from(filename.split(/[\\/]/).pop() || 'terabox-file').toString('utf8').slice(0, 180)
  const ascii = name.replace(/[^\x20-\x7E]|["\\]/g, '_').trim() || 'terabox-file'
  const encoded = encodeURIComponent(Buffer.from(name).toString('utf8')).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16))
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8' + "''" + encoded
}
