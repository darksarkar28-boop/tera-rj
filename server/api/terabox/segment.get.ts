import { fetchTeraboxMedia, getTeraboxMedia, teraboxContentDisposition } from '../../utils/teraboxMedia'
import { servePublicVideoCopy } from '../../utils/teraboxPublicCopy'

const SAFE_INLINE_IMAGES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
])

export default defineEventHandler(async (event) => {
  const media = getTeraboxMedia(getQuery(event).id, 'segment')
  const range = getRequestHeader(event, 'range')
  if (range && !/^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(range)) {
    throw createError({ statusCode: 416, statusMessage: 'Invalid media range' })
  }

  if (media.publicCopy) {
    if (media.filename) setHeader(event, 'Content-Disposition', teraboxContentDisposition(media.filename))
    return servePublicVideoCopy(event, media.publicCopy, range)
  }
  const { response } = await fetchTeraboxMedia(media, range)
  if (response.status === 416) {
    const contentRange = response.headers.get('content-range')
    if (contentRange) setHeader(event, 'Content-Range', contentRange)
    await response.body?.cancel()
    setResponseStatus(event, 416)
    return
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw createError({ statusCode: 502, statusMessage: 'TeraBox media is unavailable' })
  }

  setResponseStatus(event, response.status)
  setHeader(event, 'Cache-Control', 'no-store')
  setHeader(event, 'X-Content-Type-Options', 'nosniff')

  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() || ''
  const playable = /^(?:video|audio)\/[a-z0-9.+-]+$/.test(type) || type === 'text/vtt'
  const inlinePdf = media.preview === 'pdf' && type === 'application/pdf'
  const inlineImage = media.preview === 'image' && SAFE_INLINE_IMAGES.has(type)
  if (media.preview && !(inlinePdf || inlineImage || (media.preview === 'audio' && type.startsWith('audio/')))) {
    await response.body.cancel()
    throw createError({ statusCode: 415, statusMessage: 'Unsupported preview type' })
  }

  if (inlinePdf) {
    setHeader(event, 'Content-Security-Policy', "default-src 'none'; frame-ancestors 'self'")
    setHeader(event, 'Content-Disposition', 'inline')
  } else {
    setHeader(event, 'Content-Security-Policy', "default-src 'none'; sandbox")
  }

  setHeader(event, 'Content-Type', (playable || inlinePdf || inlineImage) ? type : 'application/octet-stream')
  if (media.filename) setHeader(event, 'Content-Disposition', teraboxContentDisposition(media.filename))

  const encoding = response.headers.get('content-encoding')
  for (const name of ['accept-ranges', 'content-range', 'content-length']) {
    if (name === 'content-length' && encoding && encoding !== 'identity') continue
    const value = response.headers.get(name)
    if (value) setHeader(event, name, value)
  }
  return sendStream(event, response.body)
})
