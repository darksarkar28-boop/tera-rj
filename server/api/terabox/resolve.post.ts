import { checkRateLimit } from '../../utils/security'
import { isTrustedTeraboxUrl } from '../../utils/teraboxHosts'
import { resolveTeraboxLink, TeraboxResolveError } from '../../utils/teraboxResolver'
import { teraboxMediaUrl } from '../../utils/teraboxMedia'

export default defineEventHandler(async (event) => {
  const client = getRequestIP(event) || 'unknown'
  if (!checkRateLimit('terabox:resolve:' + client, 20, 60).allowed) {
    throw createError({ statusCode: 429, statusMessage: 'Too many share resolutions. Try again shortly.' })
  }

  const body = await readBody<{ url?: string }>(event)
  if (typeof body?.url !== 'string' || !body.url.trim() || body.url.length > 2048) {
    throw createError({ statusCode: 400, statusMessage: 'Enter a valid TeraBox share URL' })
  }

  try {
    const files = await resolveTeraboxLink(body.url)
    setHeader(event, 'Cache-Control', 'no-store')
    return {
      files: files.flatMap((file) => {
        const { filename, size, isVideo, source } = file
        const cookie = source === 'direct-cookie' ? file.cookie : undefined
        const thumbnail = file.thumbnail && isTrustedTeraboxUrl(file.thumbnail) ? file.thumbnail : undefined
        const streamUrl = file.rawM3u8Url ? teraboxMediaUrl(file.rawM3u8Url, 'playlist', { cookie }) : undefined
        const downloadUrl = file.directDownloadUrl
          ? teraboxMediaUrl(file.directDownloadUrl, 'segment', { filename, cookie })
          : undefined
        const playbackUrl = isVideo && !streamUrl && file.directDownloadUrl
          ? teraboxMediaUrl(file.directDownloadUrl, 'segment', { cookie })
          : undefined
        if (!streamUrl && !downloadUrl) return []
        return [{ filename, size, isVideo, thumbnail, source, streamUrl, downloadUrl, playbackUrl }]
      }),
    }
  } catch (error) {
    if (error instanceof TeraboxResolveError) {
      throw createError({ statusCode: error.statusCode, statusMessage: error.message })
    }
    throw createError({ statusCode: 502, statusMessage: 'TeraBox share could not be resolved. Try again shortly.' })
  }
})
