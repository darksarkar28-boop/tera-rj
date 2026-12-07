import { cleanUrl } from './sanitizer'
import { serviceBase } from './serviceEndpoints'
import { isTrustedTeraboxShareUrl } from '~/utils/teraboxShare'
import { isTrustedTeraboxUrl } from './teraboxHosts'

export const TERABOX_SESSION_ORIGIN = 'https://www.1024terabox.com'

type Source = 'direct-cookie' | 'hnn-worker' | 'apisku'
type ProviderItem = Record<string, unknown>

export interface ResolvedTeraboxFile {
  filename: string
  size: number
  isVideo: boolean
  thumbnail?: string
  rawM3u8Url?: string
  directDownloadUrl?: string
  source: Source
  cookie?: string
}

export class TeraboxResolveError extends Error {
  constructor(readonly statusCode: 400 | 502, message: string) {
    super(message)
  }
}

const SHARE_KEY = /^[A-Za-z0-9_-]{1,128}$/
const SHARE_PATH = /^\/(?:s|share|filelist)\/([A-Za-z0-9_-]+)\/?$/
const SHARE_QUERY_PATH = /^\/(?:wap\/)?(?:sharing\/link|share\/(?:init|link|filelist))\/?$/
const VIDEO_EXTENSION = /\.(?:mp4|mkv|webm|mov|avi|m4v|ts|flv|wmv|3gp)$/i
const PASSWORD_PARAMS = ['pwd', 'password', 'passcode', 'share_pwd', 'access_code']
const CACHE_TTL_MS = 5 * 60 * 1000
const MAX_CACHE_ENTRIES = 150
const MAX_SHARE_FILES = 100
const MAX_PROVIDER_BYTES = 4 * 1024 * 1024
const cache = new Map<string, { expires: number; files: ResolvedTeraboxFile[] }>()

function parseShare(inputUrl: string): { surl: string; url: string } | null {
  if (!isTrustedTeraboxShareUrl(inputUrl)) return null

  const url = new URL(cleanUrl(inputUrl))
  for (const [name, value] of url.searchParams) {
    if (value && PASSWORD_PARAMS.includes(name.toLowerCase())) return null
  }

  const keys = url.searchParams.getAll('surl')
  const queryShare = SHARE_QUERY_PATH.test(url.pathname)
  const key = queryShare ? keys[0] : url.pathname.match(SHARE_PATH)?.[1]
  if (!key || !SHARE_KEY.test(key) || keys.length > 1) return null

  const surl = key.length > 1 && key.startsWith('1') ? key.slice(1) : key
  url.protocol = 'https:'
  url.hash = ''
  url.search = ''
  if (queryShare) url.searchParams.set('surl', key)
  return { surl, url: url.toString() }
}

export function extractSurl(inputUrl: string): string | null {
  return parseShare(inputUrl)?.surl ?? null
}

function getCookiePool(): string[] {
  return [...new Set((process.env.TERABOX_COOKIE ?? '').split(',')
    .map(value => value.trim())
    .filter(value => value.length > 0 && value.length <= 8192 && /^[\x20-\x7e]+$/.test(value))
    .map(value => value.includes('=') ? value : `ndus=${value}`))]
}

function asRecord(value: unknown): ProviderItem {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as ProviderItem : {}
}

function text(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
}

function id(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : text(value) ?? ''
}

function isDirectory(item: ProviderItem): boolean {
  return [item.isdir, item.is_dir].some(value => value === true || String(value) === '1')
}

function mediaUrl(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && isTrustedTeraboxUrl(value))
}

function normalizeFile(item: ProviderItem, source: Source, stream?: unknown, download?: unknown): ResolvedTeraboxFile | null {
  let directDownloadUrl = mediaUrl(download)
  let rawM3u8Url = mediaUrl(stream)
  if (directDownloadUrl && /\.m3u8$/i.test(new URL(directDownloadUrl).pathname)) {
    rawM3u8Url ??= directDownloadUrl
    directDownloadUrl = undefined
  }
  if (!rawM3u8Url && !directDownloadUrl) return null

  const filename = text(item.server_filename, item.file_name, item.filename, item.name) ?? 'TeraBox file'
  const size = Number(item.size_bytes ?? item.size ?? 0)
  const thumbs = asRecord(item.thumbs)
  return {
    filename,
    size: Number.isFinite(size) && size > 0 ? size : 0,
    isVideo: Boolean(rawM3u8Url) || String(item.category) === '1' || VIDEO_EXTENSION.test(filename),
    thumbnail: mediaUrl(item.thumbnail, thumbs.url3, thumbs.url2, thumbs.url1),
    rawM3u8Url,
    directDownloadUrl,
    source,
  }
}

function shareItems(value: unknown): ProviderItem[] {
  return (Array.isArray(value) ? value : []).slice(0, MAX_SHARE_FILES)
    .map(asRecord)
    .filter(item => !isDirectory(item))
}

function providerUrl(base: string, path: string): URL {
  const url = new URL(base)
  const localHttp = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid provider base URL')
  }
  url.pathname = url.pathname.replace(/\/$/, '') + path
  return url
}

async function fetchProvider(url: URL, deadline: AbortSignal, options?: RequestInit): Promise<string> {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.any([deadline, AbortSignal.timeout(8000)]),
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('Provider request failed')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let output = ''
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return output + decoder.decode()
      bytes += value.byteLength
      if (bytes > MAX_PROVIDER_BYTES) {
        await reader.cancel()
        throw new Error('Provider response is too large')
      }
      output += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

async function fetchProviderJson(url: URL, deadline: AbortSignal, options?: RequestInit): Promise<ProviderItem> {
  return asRecord(JSON.parse(await fetchProvider(url, deadline, options)))
}

async function resolveWithDirectCookie(surl: string, cookie: string, deadline: AbortSignal): Promise<ResolvedTeraboxFile[]> {
  const page = new URL('/sharing/link', TERABOX_SESSION_ORIGIN)
  page.searchParams.set('surl', surl)
  const headers = { Cookie: cookie, Referer: page.origin + '/', 'User-Agent': 'Mozilla/5.0' }
  const html = await fetchProvider(page, deadline, { headers })
  const jsToken = (html.match(/fn%28%22([A-F0-9]+)%22%29/i)
    ?? html.match(/\bjsToken["']?\s*[:=]\s*["']([A-F0-9]+)["']/i))?.[1]
  if (!jsToken) return []

  const listUrl = new URL('/share/list', TERABOX_SESSION_ORIGIN)
  listUrl.search = new URLSearchParams({ app_id: '250528', jsToken, shorturl: `1${surl}`, root: '1' }).toString()
  const list = await fetchProviderJson(listUrl, deadline, { headers })
  if (String(list.errno) !== '0' || [list.need_pwd, list.is_private, list.password_required]
    .some(value => value === true || String(value) === '1')) return []

  const shareId = id(list.share_id ?? list.shareid)
  const uk = id(list.uk)
  return shareItems(list.list).flatMap(item => {
    const fileId = id(item.fs_id)
    const filename = text(item.server_filename, item.filename) ?? ''
    const video = String(item.category) === '1' || VIDEO_EXTENSION.test(filename)
    let stream: string | undefined
    if (video && shareId && uk && fileId) {
      const url = new URL('/share/streaming', TERABOX_SESSION_ORIGIN)
      url.search = new URLSearchParams({
        uk, shareid: shareId, type: 'M3U8_AUTO_480', fid: fileId, sign: id(list.sign),
        timestamp: id(list.timestamp), jsToken, esl: '1', isplayer: '1', ehps: '1',
        clienttype: '0', app_id: '250528', web: '1',
      }).toString()
      stream = url.toString()
    }

    const file = normalizeFile(item, 'direct-cookie', stream, item.dlink)
    return file ? [{ ...file, cookie }] : []
  })
}

async function resolveWithHnnWorker(surl: string, deadline: AbortSignal): Promise<ResolvedTeraboxFile[]> {
  const base = serviceBase('HNN_WORKER_API_URL', 'https://terabox.hnn.workers.dev')
  const infoUrl = providerUrl(base, '/api/get-info')
  infoUrl.search = new URLSearchParams({ shorturl: `1${surl}`, pwd: '' }).toString()
  const info = await fetchProviderJson(infoUrl, deadline)
  if (info.ok !== true) return []

  const items = shareItems(info.list)
  const files: ResolvedTeraboxFile[] = []
  for (let offset = 0; offset < items.length && !deadline.aborted; offset += 5) {
    const entries = await Promise.all(items.slice(offset, offset + 5).map(async item => {
      const existing = normalizeFile(item, 'hnn-worker', item.stream_url, mediaUrl(item.downloadLink, item.dlink))
      if (existing || !id(item.fs_id)) return existing

      const result = await fetchProviderJson(providerUrl(base, '/api/get-download'), deadline, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareid: info.shareid ?? info.share_id,
          uk: info.uk,
          sign: info.sign,
          timestamp: info.timestamp,
          fs_id: item.fs_id,
        }),
      }).catch(() => ({} as ProviderItem))
      return normalizeFile(item, 'hnn-worker', result.stream_url, mediaUrl(result.downloadLink, result.dlink))
    }))
    for (const file of entries) if (file) files.push(file)
  }
  return files
}

async function resolveWithApisku(originalUrl: string, deadline: AbortSignal): Promise<ResolvedTeraboxFile[]> {
  const base = serviceBase('APISKU_API_URL', 'https://api.siputzx.my.id')
  const url = providerUrl(base, '/api/d/terabox')
  url.searchParams.set('url', originalUrl)
  const response = await fetchProviderJson(url, deadline)
  if (response.status === false) return []
  const data = asRecord(response.data)
  const items = shareItems(Array.isArray(response.data) ? response.data : data.list ?? [data])
  return items.flatMap(item => {
    const file = normalizeFile(item, 'apisku',
      mediaUrl(item.stream_url, item.fast_stream_url),
      mediaUrl(item.download_link, item.dlink, item.url))
    return file ? [file] : []
  })
}

export async function resolveTeraboxLink(inputUrl: string): Promise<ResolvedTeraboxFile[]> {
  const share = parseShare(inputUrl)
  if (!share) throw new TeraboxResolveError(400, 'Enter a public TeraBox share link without a password.')

  const cached = cache.get(share.surl)
  if (cached && cached.expires > Date.now()) return cached.files
  cache.delete(share.surl)

  const deadline = AbortSignal.timeout(35000)
  for (const cookie of getCookiePool()) {
    if (deadline.aborted) break
    const files = await resolveWithDirectCookie(share.surl, cookie, deadline).catch(() => [])
    if (files.length) return files
  }

  const workerDeadline = AbortSignal.any([deadline, AbortSignal.timeout(15500)])
  let files = await resolveWithHnnWorker(share.surl, workerDeadline).catch(() => [])
  if (!files.length) files = await resolveWithApisku(share.url, deadline).catch(() => [])
  if (!files.length) {
    throw new TeraboxResolveError(502, 'Could not resolve files from this TeraBox share.')
  }

  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(share.surl, { expires: Date.now() + CACHE_TTL_MS, files })
  return files
}
