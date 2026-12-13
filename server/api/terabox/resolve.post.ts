import { checkRateLimit } from '../../utils/security'
import { resolveTeraboxLink, TeraboxResolveError } from '../../utils/teraboxResolver'
import { teraboxCopyUrl, teraboxMediaUrl } from '../../utils/teraboxMedia'
import type { TeraboxFile } from '~/types/terabox'

const INLINE_SVG = /\.svg$/i

export default defineEventHandler(async (event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const client = getRequestIP(event) || 'unknown'
  if (!checkRateLimit('terabox:resolve:' + client, 20, 60).allowed) {
    throw createError({ statusCode: 429, statusMessage: 'Too many share resolutions. Try again shortly.' })
  }

  const body = await readBody<{ url?: string; password?: string; refresh?: boolean; officialOnly?: boolean }>(event)
  if (typeof body?.url !== 'string' || !body.url.trim() || body.url.length > 2048) {
    throw createError({ statusCode: 400, statusMessage: 'Enter a valid TeraBox share URL' })
  }

  if (body.password !== undefined && (typeof body.password !== 'string' || body.password.length > 16)) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid extraction code.' })
  }
  if (body.officialOnly !== undefined && typeof body.officialOnly !== 'boolean') {
    throw createError({ statusCode: 400, statusMessage: 'Invalid public lookup option.' })
  }

  try {
    const files = await resolveTeraboxLink(body.url, body.password, body.refresh === true, body.officialOnly === true)
    return {
      files: files.flatMap<TeraboxFile>((file) => {
        const { filename, path, category, size, isVideo, source } = file
        if (file.publicCopy) return [{
          filename, category, size, isVideo, source, fileKey: file.fileKey,
          playbackUrl: teraboxCopyUrl(file.publicCopy),
          downloadUrl: teraboxCopyUrl(file.publicCopy, filename),
        }]
        const session = { cookie: file.cookie, mediaTicket: file.mediaTicket }
        const thumbnail = file.thumbnail
          ? teraboxMediaUrl(file.thumbnail, 'segment', { ...session, preview: 'image' })
          : undefined
        const streamUrl = file.rawM3u8Url ? teraboxMediaUrl(file.rawM3u8Url, 'playlist', session) : undefined
        const qualities = file.qualities?.map(q => ({
          label: q.label,
          streamUrl: q.rawM3u8Url === file.rawM3u8Url ? streamUrl : teraboxMediaUrl(q.rawM3u8Url, 'playlist', session),
        })).filter((q): q is { label: string; streamUrl: string } => Boolean(q.streamUrl))
        const direct = file.directDownloadUrl
        const downloadUrl = direct && (!file.preview || streamUrl)
          ? teraboxMediaUrl(direct, 'segment', { ...session, filename }) : undefined
        const playbackUrl = isVideo && direct ? teraboxMediaUrl(direct, 'segment', session) : undefined
        const previewUrl = direct && (
          (category === 'image' && !INLINE_SVG.test(filename)) || category === 'audio' || category === 'pdf'
        ) ? teraboxMediaUrl(direct, 'segment', { ...session, preview: category }) : undefined
        if (!streamUrl && !downloadUrl && !playbackUrl && source !== 'public-page') return []
        return [{
          fileKey: file.fileKey,
          duration: file.duration,
          preview: file.preview,
          filename,
          path,
          category,
          size,
          isVideo,
          thumbnail,
          source,
          streamUrl,
          qualities: qualities?.length ? qualities : undefined,
          downloadUrl,
          playbackUrl,
          previewUrl,
        }]
      }),
    }
  } catch (error) {
    if (error instanceof TeraboxResolveError) {
      throw createError({
        statusCode: error.statusCode,
        statusMessage: error.message,
        data: error.needsPassword ? { needsPassword: true } : undefined,
      })
    }
    throw createError({ statusCode: 502, statusMessage: 'TeraBox share could not be resolved. Try again shortly.' })
  }
})
