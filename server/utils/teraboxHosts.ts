import { matchesTeraboxDomains, TERABOX_SHARE_DOMAINS } from '~/utils/teraboxShare'

const MEDIA_DOMAINS = [
  ...TERABOX_SHARE_DOMAINS, 'teraboxcdn.com', 'teraboxusercontent.com', 'baidupcs.com',
]

export function isTrustedTeraboxUrl(rawUrl: string): boolean {
  return matchesTeraboxDomains(rawUrl, MEDIA_DOMAINS)
}
