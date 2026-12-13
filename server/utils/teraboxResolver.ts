import { createHash } from 'node:crypto'
import { cleanUrl } from './sanitizer'
import { serviceBase } from './serviceEndpoints'
import { parseTeraboxShare, TERABOX_CODE } from '~/utils/teraboxShare'
import { isTrustedTeraboxUrl } from './teraboxHosts'
import {
  asRecord, cookiePool, fetchProviderJson, id, isDirectory, MAX_FOLDER_DEPTH,
  MAX_SHARE_FILES, mediaDuration, PasswordRequired, publicShareFiles, requiresCode, resolveSession, text, VIDEO_EXTENSION,
  type ProviderItem,
} from '../lib/teraboxSession'
import { providerUrl, workerRequest } from '../lib/teraboxWorker'
import { getPublicVideoCopy, type PublicVideoCopy } from './teraboxPublicCopy'

type Source = 'direct-cookie' | 'cf-worker' | 'hnn-worker' | 'apisku' | 'public-page' | 'public-copy'

export type TeraboxFileCategory = 'video' | 'image' | 'audio' | 'pdf' | 'archive' | 'file'

export interface ResolvedTeraboxQuality {
  label: string
  rawM3u8Url: string
}

export interface ResolvedTeraboxFile {
  publicCopy?: PublicVideoCopy
  fileKey?: string
  duration?: number
  preview?: boolean
  filename: string
  path?: string
  category: TeraboxFileCategory
  size: number
  isVideo: boolean
  thumbnail?: string
  rawM3u8Url?: string
  qualities?: ResolvedTeraboxQuality[]
  directDownloadUrl?: string
  source: Source
  cookie?: string
  mediaTicket?: string
}

export class TeraboxResolveError extends Error {
  constructor(readonly statusCode: 400 | 401 | 502 | 503, message: string, readonly needsPassword = false) {
    super(message)
  }
}

const IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif|bmp|avif|svg)$/i
const AUDIO_EXTENSION = /\.(?:mp3|m4a|wav|ogg|flac|aac|opus)$/i
const PDF_EXTENSION = /\.pdf$/i
const ARCHIVE_EXTENSION = /\.(?:zip|rar|7z|tar|gz|bz2|xz|apk)$/i
const CACHE_TTL_MS = 5 * 60 * 1000
const MAX_CACHE_ENTRIES = 150
const cache = new Map<string, { expires: number; files: ResolvedTeraboxFile[] }>()

function detectCategory(filename: string, isVideoHint: boolean): TeraboxFileCategory {
  if (isVideoHint || VIDEO_EXTENSION.test(filename)) return 'video'
  if (IMAGE_EXTENSION.test(filename)) return 'image'
  if (AUDIO_EXTENSION.test(filename)) return 'audio'
  if (PDF_EXTENSION.test(filename)) return 'pdf'
  if (ARCHIVE_EXTENSION.test(filename)) return 'archive'
  return 'file'
}

export function extractSurl(inputUrl: string): string | null {
  return parseTeraboxShare(cleanUrl(inputUrl))?.surl ?? null
}

function mediaUrl(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && isTrustedTeraboxUrl(value))
}

function extractWorkerQualities(value: unknown): ResolvedTeraboxQuality[] | undefined {
  if (!Array.isArray(value)) return undefined
  const parsed: ResolvedTeraboxQuality[] = []
  for (const raw of value.slice(0, 12)) {
    const entry = asRecord(raw)
    const label = text(entry.label, entry.quality)
    const rawM3u8Url = mediaUrl(entry.rawM3u8Url, entry.streamUrl, entry.stream_url, entry.m3u8_url, entry.url)
    if (label && label.length <= 32 && rawM3u8Url
      && !parsed.some(q => q.label === label || q.rawM3u8Url === rawM3u8Url)) {
      parsed.push({ label, rawM3u8Url })
    }
  }
  return parsed.length ? parsed : undefined
}

function normalizeFile(
  item: ProviderItem,
  source: Source,
  stream?: unknown,
  download?: unknown,
  qualities?: ResolvedTeraboxQuality[],
): ResolvedTeraboxFile | null {
  let directDownloadUrl = mediaUrl(download)
  let rawM3u8Url = mediaUrl(stream)
  if (directDownloadUrl && /\.m3u8$/i.test(new URL(directDownloadUrl).pathname)) {
    rawM3u8Url ??= directDownloadUrl
    directDownloadUrl = undefined
  }
  const validQualities = (qualities ?? []).filter(q => isTrustedTeraboxUrl(q.rawM3u8Url))
  if (!rawM3u8Url && validQualities.length) {
    rawM3u8Url = validQualities.find(q => q.label === '720p')?.rawM3u8Url ?? validQualities[0].rawM3u8Url
  }
  if (!rawM3u8Url && !directDownloadUrl && source !== 'public-page') return null

  const filename = text(item.server_filename, item.file_name, item.filename, item.name) ?? 'TeraBox file'
  const size = Number(item.size_bytes ?? item.size ?? 0)
  const thumbs = asRecord(item.thumbs)
  const isVideo = Boolean(rawM3u8Url) || String(item.category) === '1' || VIDEO_EXTENSION.test(filename)
  const fileId = id(item.fs_id)
  return {
    fileKey: fileId ? createHash('sha256').update(fileId).digest('hex') : undefined,
    duration: isVideo ? mediaDuration(item) : undefined,
    preview: isVideo && [true, '1', 1].some(flag => flag === (item.is_preview ?? item.isPreview)) ? true : undefined,
    filename,
    path: text(item.path),
    category: detectCategory(filename, isVideo),
    size: Number.isFinite(size) && size > 0 ? size : 0,
    isVideo,
    thumbnail: mediaUrl(item.thumbnail, thumbs.url3, thumbs.url2, thumbs.url1),
    rawM3u8Url,
    qualities: validQualities.length ? validQualities : undefined,
    directDownloadUrl,
    source,
  }
}

function shareItems(value: unknown): ProviderItem[] {
  const files: ProviderItem[] = []
  function collect(list: unknown, depth: number) {
    if (!Array.isArray(list) || depth > MAX_FOLDER_DEPTH) return
    for (const raw of list) {
      if (files.length >= MAX_SHARE_FILES) break
      const item = asRecord(raw)
      if (isDirectory(item)) collect(item.children ?? item.list, depth + 1)
      else files.push(item)
    }
  }
  collect(value, 0)
  return files
}

function providerFile(item: ProviderItem, source: Source) {
  const file = normalizeFile(
    item, source,
    mediaUrl(item.stream_url, item.streamUrl, item.fast_stream_url, item.m3u8_url),
    mediaUrl(item.download_link, item.downloadLink, item.dlink, item.download_url, source === 'public-page' ? undefined : item.url),
    extractWorkerQualities(item.qualities),
  )
  if (file) addAlternateStream(file, mediaUrl(item.fast_stream_url))
  return file
}

function addAlternateStream(file: ResolvedTeraboxFile, url?: string) {
  if (!url || file.rawM3u8Url === url || file.qualities?.some(q => q.rawM3u8Url === url)) return
  const qualities = file.qualities ??= []
  let index = 2
  while (qualities.some(q => q.label === 'Stream ' + index)) index++
  qualities.push({ label: 'Stream ' + index, rawM3u8Url: url })
}

async function resolveWithCustomWorker(
  url: string, surl: string, password: string, deadline: AbortSignal,
): Promise<ResolvedTeraboxFile[]> {
  const request = workerRequest({ url, surl, password })
  const response = await fetchProviderJson(request.url, deadline, request.options, 31_000)
  if (requiresCode(response)) throw new PasswordRequired()
  const mediaTicket = text(response.mediaTicket)
  const items = response.files ?? response.list ?? response.data ?? [response]
  return shareItems(items).flatMap(item => {
    const file = providerFile(item, 'cf-worker')
    return file ? [{ ...file, mediaTicket }] : []
  })
}

async function resolveWithHnnWorker(
  surl: string,
  password: string,
  deadline: AbortSignal,
): Promise<ResolvedTeraboxFile[]> {
  const base = serviceBase('HNN_WORKER_API_URL', 'https://terabox.hnn.workers.dev')
  const infoUrl = providerUrl(base, '/api/get-info')
  infoUrl.search = new URLSearchParams({ shorturl: `1${surl}`, pwd: password }).toString()
  const info = await fetchProviderJson(infoUrl, deadline)
  if (requiresCode(info)) throw new PasswordRequired()
  if (info.ok !== true) return []

  const flatItems = shareItems(info.list)
  const files: ResolvedTeraboxFile[] = []
  for (let offset = 0; offset < flatItems.length && !deadline.aborted; offset += 5) {
    const entries = await Promise.all(flatItems.slice(offset, offset + 5).map(async item => {
      const existing = providerFile(item, 'hnn-worker')
      if (existing?.directDownloadUrl || !id(item.fs_id)) return existing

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
      if (existing) {
        const extra = providerFile(result, 'hnn-worker')
        if (extra) {
          existing.directDownloadUrl = extra.directDownloadUrl
          existing.duration ??= extra.duration
          addAlternateStream(existing, extra.rawM3u8Url)
        }
        return existing
      }
      return providerFile({ ...item, ...result, fs_id: item.fs_id }, 'hnn-worker')
    }))
    for (const file of entries) if (file) files.push(file)
  }
  return files
}

async function resolveWithApisku(originalUrl: string, deadline: AbortSignal): Promise<ResolvedTeraboxFile[]> {
  const base = serviceBase('APISKU_API_URL')
  const url = providerUrl(base, '/api/d/terabox')
  url.searchParams.set('url', originalUrl)
  const response = await fetchProviderJson(url, deadline)
  if (response.status === false) return []
  const data = asRecord(response.data)
  const items = shareItems(Array.isArray(response.data) ? response.data : data.list ?? [data])
  return items.flatMap(item => {
    const file = providerFile(item, 'apisku')
    return file ? [file] : []
  })
}

function storeCache(cacheKey: string, files: ResolvedTeraboxFile[]): ResolvedTeraboxFile[] {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(cacheKey, { expires: Date.now() + CACHE_TTL_MS, files })
  return files
}

async function fromPublicPage(surl: string, deadline: AbortSignal) {
  const entries = await publicShareFiles(surl, deadline)
  return entries.flatMap(item => {
    const file = providerFile(item, 'public-page')
    return file ? [file] : []
  })
}

export async function resolveTeraboxLink(
  inputUrl: string, passwordInput?: string, refresh = false, officialOnly = false,
): Promise<ResolvedTeraboxFile[]> {
  const share = parseTeraboxShare(cleanUrl(inputUrl))
  if (!share) throw new TeraboxResolveError(400, 'Enter a valid TeraBox share link.')
  const password = passwordInput?.trim() || share.password
  if (password && !TERABOX_CODE.test(password)) {
    throw new TeraboxResolveError(400, 'Use a 1–16 character alphanumeric extraction code.')
  }

  const deadline = AbortSignal.timeout(35_000)
  if (officialOnly) {
    if (password) throw new TeraboxResolveError(400, 'This lookup is only available for public links.')
    return fromPublicPage(share.surl, AbortSignal.timeout(12_000)).catch(() => [])
  }
  if (!password) {
    const copy = await getPublicVideoCopy(share.surl)
    if (copy) return [{
      publicCopy: copy, source: 'public-copy', filename: 'video.mp4', size: copy.size, fileKey: copy.fileKey,
      isVideo: true, category: 'video',
    }]
  }
  const providers: Array<() => Promise<ResolvedTeraboxFile[]>> = []
  for (const cookie of cookiePool(process.env.TERABOX_COOKIE)) {
    providers.push(async () => {
      const session = await resolveSession(share.surl, password, cookie, deadline)
      return session.files.flatMap(item => {
        const file = providerFile(item, 'direct-cookie')
        return file ? [{ ...file, cookie: session.cookie }] : []
      })
    })
  }
  if (process.env.TERABOX_WORKER_URL?.trim()) {
    providers.push(() => resolveWithCustomWorker(share.url, share.surl, password, deadline))
  }
  const publicProviders = process.env.TERABOX_PUBLIC_PROVIDERS !== 'false'
  const allowCode = process.env.HNN_WORKER_API_URL?.trim() && process.env.TERABOX_ALLOW_HNN_PASSWORD === 'true'
  if (publicProviders && (!password || allowCode)) {
    providers.push(() => resolveWithHnnWorker(share.surl, password, AbortSignal.any([deadline, AbortSignal.timeout(15_500)])))
  }
  if (!password) {
    const cached = cache.get(share.url)
    if (!refresh && cached && cached.expires > Date.now()) return cached.files
    cache.delete(share.url)
    if (publicProviders && serviceBase('APISKU_API_URL')) providers.push(() => resolveWithApisku(share.url, deadline))
    providers.push(() => fromPublicPage(share.surl, deadline))
  }
  if (!providers.length) {
    throw new TeraboxResolveError(503, 'Protected shares require a configured TeraBox session or private worker.')
  }

  for (const resolve of providers) {
    if (deadline.aborted) break
    try {
      const files = await resolve()
      if (!files.length) continue
      if (password || files[0].cookie || files[0].mediaTicket || files[0].source === 'public-page') return files
      return storeCache(share.url, files)
    } catch (error) {
      if (error instanceof PasswordRequired) {
        throw new TeraboxResolveError(401, password
          ? 'Incorrect extraction code. Check the code and try again.'
          : 'This TeraBox share requires an extraction code.', true)
      }
    }
  }
  throw new TeraboxResolveError(502, 'Could not resolve files from this TeraBox share.')
}
