export const TERABOX_SESSION_ORIGIN = 'https://www.1024terabox.com'
export const MAX_SHARE_FILES = 100
export const MAX_FOLDER_DEPTH = 3
export const VIDEO_EXTENSION = /\.(?:mp4|mkv|webm|mov|avi|m4v|ts|flv|wmv|3gp)$/i
const MAX_LIST_REQUESTS = 24
const MAX_PROVIDER_BYTES = 4 * 1024 * 1024
export type ProviderItem = Record<string, unknown>

export class PasswordRequired extends Error {}

export function asRecord(value: unknown): ProviderItem {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as ProviderItem : {}
}

export function text(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
}

export function id(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : text(value) ?? ''
}

export function mediaDuration(item: ProviderItem): number | undefined {
  const seconds = item.duration_seconds ?? item.video_duration ?? item.duration
  const value = typeof seconds === 'string' && /^(?:\d+:)?\d{1,2}:\d{2}(?:\.\d+)?$/.test(seconds)
    ? seconds.split(':').reduce((total, part) => total * 60 + Number(part), 0)
    : Number(id(seconds)) || Number(id(item.duration_ms)) / 1000
  return Number.isFinite(value) && value > 0 ? value : undefined
}

function flag(value: unknown) {
  return value === true || value === 1 || value === '1'
}

export function isDirectory(item: ProviderItem): boolean {
  return [item.isdir, item.is_dir].some(flag)
}

export function requiresCode(item: ProviderItem): boolean {
  return [item.need_pwd, item.password_required, item.needsPassword].some(flag)
    || Number(item.errno) === -9 || (flag(item.is_private) && (!Array.isArray(item.list) || !item.list.length))
}

export function cookiePool(raw = ''): string[] {
  return [...new Set(raw.split(',')
    .map(value => value.split(';').map(part => part.trim()).filter(part => part && !/^BDCLND=/i.test(part)).join('; '))
    .filter(value => value.length > 0 && value.length <= 8192 && /^[\x20-\x7e]+$/.test(value))
    .map(value => value.includes('=') ? value : 'ndus=' + value))]
}

export async function readProviderBody(response: Response, limit = MAX_PROVIDER_BYTES) {
  if (!response.body) throw new Error('Empty response')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let output = ''
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return output + decoder.decode()
      bytes += value.byteLength
      if (bytes > limit) {
        await reader.cancel()
        throw new Error('Response is too large')
      }
      output += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

async function providerRequest(url: URL, deadline: AbortSignal, options?: RequestInit, timeout = 8000) {
  const response = await fetch(url, {
    ...options, redirect: 'manual', signal: AbortSignal.any([deadline, AbortSignal.timeout(timeout)]),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('Provider request failed')
  }
  return response
}

export async function fetchProviderJson(url: URL, deadline: AbortSignal, options?: RequestInit, timeout?: number) {
  const response = await providerRequest(url, deadline, options, timeout)
  return asRecord(JSON.parse(await readProviderBody(response)))
}

async function verifySharePassword(
  surl: string, jsToken: string, password: string, cookie: string, deadline: AbortSignal,
) {
  const url = new URL('/share/verify', TERABOX_SESSION_ORIGIN)
  url.search = new URLSearchParams({ app_id: '250528', jsToken, surl, t: String(Date.now()) }).toString()
  const response = await providerRequest(url, deadline, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      Referer: TERABOX_SESSION_ORIGIN + '/sharing/init?surl=' + surl,
      'User-Agent': 'Mozilla/5.0',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ pwd: password }),
  })
  const payload = asRecord(JSON.parse(await readProviderBody(response)))
  if (requiresCode(payload) || Number(payload.errno) === -12) throw new PasswordRequired()
  if (Number(payload.errno) !== 0) throw new Error('Verification failed')

  const pair = response.headers.get('set-cookie')?.match(/(?:^|,\s*)BDCLND=([^;,\s]+)/i)?.[1]
  const key = pair || (text(payload.randsk) && encodeURIComponent(String(payload.randsk)))
  if (!key) return cookie
  const parts = cookie.split(';').map(v => v.trim()).filter(v => v && !/^BDCLND=/i.test(v))
  return [...parts, 'BDCLND=' + key].join('; ')
}

export async function resolveSession(
  surl: string, password: string, cookie: string, deadline: AbortSignal,
) {
  const page = new URL('/sharing/link', TERABOX_SESSION_ORIGIN)
  page.searchParams.set('surl', surl)
  const headers = { Cookie: cookie, Referer: page.origin + '/', 'User-Agent': 'Mozilla/5.0' }
  const html = await readProviderBody(await providerRequest(page, deadline, { headers }))
  const jsToken = (html.match(/fn%28%22([\w-]+)%22%29/i)
    ?? html.match(/\bjsToken["']?\s*[:=]\s*["']([\w-]+)["']/i))?.[1] ?? ''
  const files: ProviderItem[] = []
  if (!jsToken) return { files, cookie }
  if (password) headers.Cookie = await verifySharePassword(surl, jsToken, password, cookie, deadline)

  const folders = [{ dir: '', depth: 0 }]
  const seen = new Set<string>()
  let shareid = '', uk = '', sign = '', timestamp = ''
  for (const { dir, depth } of folders) {
    if (files.length >= MAX_SHARE_FILES || deadline.aborted) break
    const url = new URL('/share/list', page)
    url.search = new URLSearchParams({ app_id: '250528', jsToken, shorturl: '1' + surl, root: dir ? '0' : '1' }).toString()
    if (dir) url.searchParams.set('dir', dir)
    const list = await fetchProviderJson(url, deadline, { headers }).catch((error) => {
      if (!dir) throw error
      return {} as ProviderItem
    })
    if (requiresCode(list)) throw new PasswordRequired()
    if (Number(list.errno) !== 0 || !Array.isArray(list.list)) continue
    shareid ||= id(list.share_id ?? list.shareid)
    uk ||= id(list.uk)
    sign ||= id(list.sign)
    timestamp ||= id(list.timestamp)

    for (const entry of list.list) {
      if (files.length >= MAX_SHARE_FILES) break
      const item = asRecord(entry)
      const path = text(item.path)
      if (isDirectory(item)) {
        if (path && !seen.has(path) && depth < MAX_FOLDER_DEPTH && folders.length < MAX_LIST_REQUESTS) {
          seen.add(path)
          folders.push({ dir: path, depth: depth + 1 })
        }
        continue
      }
      const filename = text(item.server_filename, item.filename, item.name) ?? 'TeraBox file'
      const fid = id(item.fs_id)
      const video = String(item.category) === '1' || VIDEO_EXTENSION.test(filename)
      const qualities = video && shareid && uk && fid ? [1080, 720, 480, 360].map(level => {
        const stream = new URL('/share/streaming', page)
        stream.search = new URLSearchParams({
          uk, shareid, type: 'M3U8_AUTO_' + level, fid, sign, timestamp, jsToken,
          esl: '1', isplayer: '1', ehps: '1', clienttype: '0', app_id: '250528', web: '1',
        }).toString()
        return { label: level + 'p', stream_url: stream.href }
      }) : undefined
      const dlink = text(item.dlink, item.download_link, item.download_url)
      if (!qualities && !dlink) continue
      files.push({
        filename, path, category: item.category, size: item.size, thumbs: item.thumbs,
        fs_id: fid || undefined, duration: mediaDuration(item), is_preview: item.is_preview ?? item.isPreview,
        dlink, qualities, stream_url: qualities?.[1]?.stream_url,
      })
    }
  }
  return { files, cookie: headers.Cookie }
}

export async function publicShareFiles(surl: string, deadline: AbortSignal): Promise<ProviderItem[]> {
  const page = new URL('https://www.1024tera.com/sharing/link')
  page.searchParams.set('surl', surl)
  const response = await providerRequest(page, deadline, { credentials: 'omit' }, 15_000)
  const html = await readProviderBody(response)
  const script = html.match(/<script\b[^>]*>\s*window\.__INITIAL_STATE__\s*=\s*([^<]+?)\s*;?\s*<\/script>/i)
  if (!script) return []
  const state = asRecord(JSON.parse(script[1]))
  const share = asRecord(asRecord(state.pinia).share)
  const info = asRecord(share.shareInfo)
  if (requiresCode(info)) throw new PasswordRequired()
  if (Number(info.errno) !== 0 || (info.surl !== surl && info.surl !== '1' + surl)) return []
  const detail = asRecord(info.fileInfo)
  const list = Array.isArray(share.initialFiles) && share.initialFiles.length ? share.initialFiles : [detail]
  return list.slice(0, MAX_SHARE_FILES).map(asRecord).filter(file => text(file.server_filename) && !isDirectory(file))
    .map(file => {
      if (file === detail || !id(file.fs_id) || id(file.fs_id) !== id(detail.fs_id)
        || file.server_filename !== detail.server_filename || isDirectory(detail)
        || (file.path && detail.path && file.path !== detail.path)
        || (Number(file.size) > 0 && Number(detail.size) > 0 && Number(file.size) !== Number(detail.size))) return file
      return {
        ...file,
        duration: mediaDuration(file) ?? mediaDuration(detail),
        dlink: text(file.dlink, file.download_link, file.download_url, detail.dlink, detail.download_link, detail.download_url),
        stream_url: text(file.stream_url, file.streamUrl, file.m3u8_url, detail.stream_url, detail.streamUrl, detail.m3u8_url),
        fast_stream_url: text(file.fast_stream_url, detail.fast_stream_url),
        qualities: file.qualities ?? detail.qualities,
        is_preview: [file.is_preview, file.isPreview, detail.is_preview, detail.isPreview]
          .some(flag),
      }
    })
}
