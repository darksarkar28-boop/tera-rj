import type { TeraboxFile } from '~/types/terabox'

export const TERABOX_MEDIA_LIFETIME = 30 * 60_000
export const RENEW_AFTER_MS = TERABOX_MEDIA_LIFETIME - 2 * 60_000

export function matchingVideo(previous: TeraboxFile, files: TeraboxFile[]) {
  const matches = files.filter(file =>
    file.isVideo && file.filename === previous.filename && file.path === previous.path
    && (!previous.fileKey || file.fileKey === previous.fileKey)
    && (!previous.size || previous.size === file.size))
  return matches.length === 1 ? matches[0] : undefined
}

export function matchingPublicVideo(previous: TeraboxFile, files: TeraboxFile[]) {
  const path = (file: TeraboxFile) => file.path || '/' + file.filename
  const matches = files.filter(file => file.isVideo && file.filename === previous.filename
    && path(file) === path(previous)
    && (!previous.size || !file.size || previous.size === file.size)
    && (previous.fileKey && file.fileKey
      ? file.fileKey === previous.fileKey
      : previous.size > 0 && previous.size === file.size))
  if (matches.length !== 1 || matches[0].preview || matches[0].source !== 'public-page') return
  return matches[0]
}

export function isShorterThanSource(actual: number, expected?: number) {
  return Boolean(expected && Number.isFinite(actual) && actual > 0
    && expected - actual > Math.max(1, expected * 0.001))
}

export function qualityLabel(file: TeraboxFile, stream: string) {
  return file.qualities?.find(q => q.streamUrl === stream)?.label
}

export function renewedStream(previous: TeraboxFile, stream: string, fresh: TeraboxFile) {
  if (!stream) return fresh.playbackUrl ? '' : undefined
  const label = qualityLabel(previous, stream)
  if (label) return fresh.qualities?.find(q => q.label === label)?.streamUrl
  return stream === previous.streamUrl ? fresh.streamUrl : undefined
}

export function streamOptions(file: TeraboxFile) {
  const order = ['720p', '480p', '360p', '1080p']
  const rank = (label: string) => order.includes(label) ? order.indexOf(label) : order.length
  const streams = [...(file.qualities ?? [])].sort((a, b) => rank(a.label) - rank(b.label))
  const urls = streams.map(q => q.streamUrl)
  if (file.streamUrl && !urls.includes(file.streamUrl)) urls.unshift(file.streamUrl)
  if (file.playbackUrl) urls.push('')
  return urls
}
