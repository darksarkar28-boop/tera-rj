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
