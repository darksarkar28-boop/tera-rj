export const TERABOX_SHARE_DOMAINS = [
  'terabox.com', 'terabox.app', 'terabox.fun', '1024terabox.com', '1024tera.com',
  'terasharelink.com', 'teraboxlink.com', 'freeterabox.com', 'mirrobox.com',
  'nephobox.com', '4funbox.com', 'tibibox.com', 'dubox.com',
] as const

export function matchesTeraboxDomains(rawUrl: string, domains: readonly string[], allowHttp = false): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length > 4096) return false
  try {
    const url = new URL(rawUrl)
    const supportedScheme = url.protocol === 'https:' || (allowHttp && url.protocol === 'http:')
    return supportedScheme && !url.port && !url.username && !url.password &&
      domains.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
  } catch {
    return false
  }
}

export function isTrustedTeraboxShareUrl(rawUrl: string): boolean {
  return matchesTeraboxDomains(rawUrl, TERABOX_SHARE_DOMAINS, true)
}

const SHARE_PATH = /^\/(?:s|share|filelist)\/([A-Za-z0-9_-]+)\/?$/
const QUERY_PATH = /^\/(?:wap\/)?(?:sharing\/(?:init|link)|share\/(?:init|link|filelist))\/?$/
const PASSWORD_KEYS = new Set(['pwd', 'password', 'passcode', 'share_pwd', 'access_code'])
export const TERABOX_CODE = /^[A-Za-z0-9]{1,16}$/

export function parseTeraboxShare(input: string) {
  if (!isTrustedTeraboxShareUrl(input) || input.length > 2048) return null
  const url = new URL(input)
  const queryShare = QUERY_PATH.test(url.pathname)
  const keys = url.searchParams.getAll('surl')
  const key = queryShare ? keys[0] : url.pathname.match(SHARE_PATH)?.[1]
  if (!key || !/^[A-Za-z0-9_-]{1,128}$/.test(key) || keys.length > 1) return null

  let password = ''
  for (const [name, value] of url.searchParams) {
    if (!value || !PASSWORD_KEYS.has(name.toLowerCase())) continue
    if (password || !TERABOX_CODE.test(value)) return null
    password = value
  }
  url.protocol = 'https:'
  url.hash = ''
  url.search = ''
  if (queryShare) url.searchParams.set('surl', key)
  const surl = key.length > 1 && key.startsWith('1') ? key.slice(1) : key
  return { surl, url: url.href, password }
}
